import { z } from 'zod';
import { asSentence, failure, type CliResult } from '../cli/errors.js';
import { slug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { processStartOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { capitalize, commands, files, lastSeen, privateFile, program, recoveryRecord, roles, schemaIds, workerRecord } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { backgroundCountsSchema } from './background.js';
import { runProcessIsLive, withRunRecordLock, type RunRecordFile } from './refresh-record.js';
import { readCheckedFile } from './registry.js';

/**
 * The record of a recovery (design 4.11): the file `recovery-run.json` in the run-time folder, one for each node. `start` and
 * `reboot` share it. It has one row for each session, so a session gets its line at most one time. It holds ids, times, numbers
 * and fixed words, and no free text. The run that claimed it is the only one that can change it. This module is its only writer
 * and its only reader.
 */

const sessionId = z.string().regex(lastSeen.sessionIdPattern);
const time = z.iso.datetime();

const resultSchema = z.enum(['pending', 'back', 'new', 'not-back', 'waits', 'no-id', 'stopped']);
const runnerSchema = z.strictObject({ pid: z.int().positive(), start_ms: z.int().nonnegative() }).readonly();

const rowSchema = z.strictObject({
  role: z.enum([roles.worker, roles.coordinator]),
  id: slug,
  /** The conversation that the run resumes. Null when it resumes none. */
  session_id: sessionId.nullable(),
  /** The id that the pointer of this owner holds and that the run does not use. */
  unused_id: sessionId.nullable(),
  /** What the session did before the run. `id-only`: its line is lost, and its pointer alone gives the conversation. */
  before: z.enum(['prompt', 'busy', 'waits', 'unknown', 'id-only']),
  event_at: time.nullable(),
  finished_at: time.nullable(),
  lost: backgroundCountsSchema.readonly(),
  line: z.enum(['none', 'owed', 'sent', 'off']),
  launched_at: time.nullable(),
  result: resultSchema,
}).refine((row) => {
  const { session_id: resumed, unused_id: unused, before, event_at: eventAt, line, result } = row;
  // A line goes only to a conversation that is resumed, and only a resumed conversation can be back.
  if (resumed === null && (line !== 'none' || result === 'back')) return false;
  if (resumed !== null && (unused !== null || result === 'no-id' || result === 'new')) return false;
  // The last event is what stops a second line, so a line needs it.
  if (line !== 'none' && eventAt === null) return false;
  return line !== 'owed' || before === 'prompt' || before === 'busy';
}).readonly();

export type RecoveryRow = z.infer<typeof rowSchema>;

/** Whose row. */
export interface RecoveryOwner {
  readonly role: typeof roles.worker | typeof roles.coordinator;
  readonly id: string;
}

/** One key for each owner. A node has one coordinator, so its id is not a part of the key. */
const ownerKey = ({ role, id }: RecoveryOwner): string => (role === roles.coordinator ? role : `${role}:${id}`);

const isWorker = (row: RecoveryRow): boolean => row.role === roles.worker;

/** The row of an owner, or undefined. */
export const recoveryRowOf = (rows: readonly RecoveryRow[], owner: RecoveryOwner): RecoveryRow | undefined =>
  rows.find((row) => ownerKey(row) === ownerKey(owner));

const recordSchema = z.strictObject({
  schema: z.literal(schemaIds.recoveryRun),
  command: z.enum([commands.start, commands.reboot]),
  started_at_ms: z.int().nonnegative(),
  state: z.enum(['running', 'done']),
  runner: runnerSchema,
  rows: z.array(rowSchema).max(workerRecord.maxEntries + 1).readonly(),
}).refine(({ rows }) => new Set(rows.map(ownerKey)).size === rows.length && rows.filter(isWorker).length <= workerRecord.maxEntries)
  .readonly();

export type RecoveryRecord = z.infer<typeof recordSchema>;

/** The process of the run that claimed the record. */
export type RecoveryRunner = z.infer<typeof runnerSchema>;

export type RecoveryRecordRead =
  | { readonly state: 'absent' }
  | { readonly state: 'damaged'; readonly reason: string }
  | { readonly state: 'valid'; readonly record: RecoveryRecord };

/** What the earlier record gives a new run. `noLine` says why the run sends no line, or is null. */
export interface PreviousRecovery {
  readonly rows: readonly RecoveryRow[];
  /** `damaged`: the record can not be used. `unchecked`: nothing shows if its run still works. */
  readonly noLine: 'damaged' | 'unchecked' | null;
}

export interface RecoveryClaimRequest {
  readonly command: RecoveryRecord['command'];
  /** True when the session of the node runs. A run that can not be checked counts as live then. */
  readonly sessionRuns: boolean;
  /** The rows of the sessions that this run has a part in. It is called one time, under the lock of the record. */
  readonly rows: (previous: PreviousRecovery) => readonly RecoveryRow[];
}

export type RecoveryClaim =
  | { readonly kind: 'claimed'; readonly record: RecoveryRecord; readonly previous: PreviousRecovery }
  /** Another run holds the record. `checked` is false when nothing shows if it still works. */
  | { readonly kind: 'live'; readonly checked: boolean };

/** The result of a write. `not-owner`: another run holds the record, or it is gone, so this run launches nothing more. */
export type RecoveryWrite =
  | { readonly kind: 'written'; readonly record: RecoveryRecord }
  | { readonly kind: 'not-owner' };

const NOT_OWNER = { kind: 'not-owner' } as const;

const recordFile = (home: string): RunRecordFile<RecoveryRecord> => ({
  target: {
    folder: layoutOf(home).runtimeDir, name: files.recoveryRun, mode: privateFile.fileMode, folderMode: privateFile.folderMode, sync: true,
  },
  schema: recordSchema,
  maxBytes: recoveryRecord.maxBytes,
  what: 'the recovery record',
  fail: failure,
});

/**
 * Read the record. It never fails: a link, a folder, a file above the size limit, a file that is not valid and a fault of the file
 * system are `damaged`, never absent. The reason never holds a part of the file.
 */
export const readRecoveryRun = async (deps: Deps, home: string): Promise<RecoveryRecordRead> => {
  const { runtimeDir, recoveryRunFile } = layoutOf(home);
  const damaged = (reason: string): RecoveryRecordRead => ({ state: 'damaged', reason });
  // The link check comes first: the other reads follow a link, and a link with no target would read as no record.
  const kind = await deps.fs.lstat(recoveryRunFile);
  if (!kind.ok) return damaged(kind.error.message);
  if (kind.value === null) return { state: 'absent' };
  if (kind.value !== 'file') return damaged('it is not a file');
  const found = await readCheckedFile(
    deps,
    [{ path: runtimeDir, what: 'the run-time folder' }],
    { path: recoveryRunFile, what: 'it' },
    recoveryRecord.maxBytes,
  );
  if (!found.ok) return damaged(found.error.message);
  if (found.value.state === 'absent') return { state: 'absent' };
  if (found.value.state === 'invalid') return damaged(found.value.reason);
  const json = parseJsonText(found.value.text);
  if (!json.ok) return damaged(json.error);
  const record = recordSchema.safeParse(json.value);
  return record.success ? { state: 'valid', record: record.data } : damaged('it has invalid fields');
};

/** True while the run of the record still works. The failure says that this can not be checked. */
export const recoveryRunIsLive = async (deps: Deps, { state, runner }: RecoveryRecord): Promise<CliResult<boolean>> =>
  state === 'done' ? ok(false) : runProcessIsLive(deps, { pid: runner.pid, startMs: runner.start_ms }, 'the recovery runner');

/**
 * The line of `next`. A `sent` or `off` line keeps its word while the session and its last event are the same, so the same last
 * event never gives two lines.
 */
export const settledLine = (earlier: RecoveryRow | undefined, next: RecoveryRow): RecoveryRow['line'] =>
  earlier !== undefined && (earlier.line === 'sent' || earlier.line === 'off') &&
    earlier.session_id === next.session_id && earlier.event_at === next.event_at
    ? earlier.line
    : next.line;

/**
 * The rows of a new record: the rows of the run, then each earlier row of an owner with no part in this run. The list has a bound,
 * and the rows of dismissed workers would fill it over time. So the last worker rows that are taken over go first.
 */
const mergedRows = (planned: readonly RecoveryRow[], previous: PreviousRecovery): readonly RecoveryRow[] => {
  const earlier = new Map(previous.rows.map((row) => [ownerKey(row), row]));
  const own = planned.map((row) => {
    const line = settledLine(earlier.get(ownerKey(row)), row);
    return { ...row, line: previous.noLine !== null && line === 'owed' ? 'off' as const : line };
  });
  const owners = new Set(own.map(ownerKey));
  const others = previous.rows.filter((row) => !owners.has(ownerKey(row)));
  const room = Math.max(workerRecord.maxEntries - own.filter(isWorker).length, 0);
  const dropped = new Set(others.filter(isWorker).slice(room));
  return [...own, ...others.filter((row) => !dropped.has(row))];
};

type Standing = Extract<RecoveryClaim, { kind: 'live' }> | { readonly kind: 'free'; readonly noLine: PreviousRecovery['noLine'] };

/** Whether the run of the earlier record stops this one, and else why this run sends no line. */
const standingOf = async (deps: Deps, read: RecoveryRecordRead, sessionRuns: boolean): Promise<Standing> => {
  if (read.state !== 'valid') return { kind: 'free', noLine: read.state === 'damaged' ? 'damaged' : null };
  const live = await recoveryRunIsLive(deps, read.record);
  if (live.ok) return live.value ? { kind: 'live', checked: true } : { kind: 'free', noLine: null };
  return sessionRuns ? { kind: 'live', checked: false } : { kind: 'free', noLine: 'unchecked' };
};

/**
 * Take the record for this run, before the first launch. A run that still works keeps it, and nothing is written. A damaged record
 * is replaced, with one warning. The failure is a fault: there is no record then, and the run sends no line.
 */
export const claimRecoveryRun = async (
  deps: Deps, home: string, { command, sessionRuns, rows }: RecoveryClaimRequest,
): Promise<CliResult<RecoveryClaim>> =>
  withRunRecordLock(deps, recordFile(home), async (save): Promise<CliResult<RecoveryClaim>> => {
    const start = await processStartOf(deps, deps.pid);
    if (!start.ok) return failure('cannot read the start of the recovery runner');
    const read = await readRecoveryRun(deps, home);
    const standing = await standingOf(deps, read, sessionRuns);
    if (standing.kind === 'live') return ok(standing);
    const previous = { rows: read.state === 'valid' ? read.record.rows : [], noLine: standing.noLine };
    const { recoveryRunFile } = layoutOf(home);
    if (read.state === 'damaged') {
      // The atomic write follows a link, so the link goes first.
      const kind = await deps.fs.lstat(recoveryRunFile);
      if (!kind.ok) return kind;
      if (kind.value === 'link') {
        const removed = await deps.fs.removeFile(recoveryRunFile);
        if (!removed.ok) return removed;
      }
    }
    const saved = await save({
      schema: schemaIds.recoveryRun, command, started_at_ms: deps.now().getTime(), state: 'running',
      runner: { pid: deps.pid, start_ms: start.value }, rows: mergedRows(rows(previous), previous),
    });
    if (!saved.ok) return saved;
    if (read.state === 'damaged') {
      const damaged = asSentence(`The recovery record ${recoveryRunFile} is damaged: ${read.reason}`);
      deps.warn(`${damaged} ${capitalize(program)} replaces it, and this run sends no line.`);
    }
    if (standing.noLine === 'unchecked') {
      deps.warn(`${program} cannot check if an earlier recovery still runs. No session runs, so this run goes on, and it sends no line.`);
    }
    return ok({ kind: 'claimed', record: saved.value, previous });
  });

/** Check under the lock that the run of `runner` still holds the record, then write the change. */
const writeOwnRecord = async (
  deps: Deps, home: string, runner: RecoveryRunner, change: (record: RecoveryRecord) => CliResult<RecoveryRecord>,
): Promise<CliResult<RecoveryWrite>> =>
  withRunRecordLock(deps, recordFile(home), async (save): Promise<CliResult<RecoveryWrite>> => {
    const read = await readRecoveryRun(deps, home);
    if (read.state === 'absent') return ok(NOT_OWNER);
    if (read.state === 'damaged') return failure(`cannot read the recovery record: ${read.reason}`);
    const holder = read.record.runner;
    if (holder.pid !== runner.pid || holder.start_ms !== runner.start_ms) return ok(NOT_OWNER);
    const next = change(read.record);
    if (!next.ok) return next;
    const saved = await save(next.value);
    return saved.ok ? ok({ kind: 'written', record: saved.value }) : saved;
  });

/** Change one row, with a flush. A `sent` or `off` line can not change while the session and its last event are the same. */
export const updateRecoveryRow = async (
  deps: Deps, home: string, runner: RecoveryRunner, { role, id }: RecoveryOwner, change: Partial<Omit<RecoveryRow, keyof RecoveryOwner>>,
): Promise<CliResult<RecoveryWrite>> =>
  writeOwnRecord(deps, home, runner, (record) => {
    const current = record.rows.find((row) => row.role === role && row.id === id);
    if (current === undefined) return failure(`cannot save the recovery record: it has no row for the ${role} ${id}`);
    const next = { ...current, ...change };
    if (settledLine(current, next) !== next.line) {
      return failure('cannot save the recovery record: a line of the same last event cannot go back');
    }
    return ok({ ...record, rows: record.rows.map((row) => (row === current ? next : row)) });
  });

/** Mark the run as done, so the record is free for the next one. */
export const finishRecoveryRun = async (deps: Deps, home: string, runner: RecoveryRunner): Promise<CliResult<RecoveryWrite>> =>
  writeOwnRecord(deps, home, runner, (record) => ok({ ...record, state: 'done' }));

const OPEN_RESULTS: ReadonlySet<z.infer<typeof resultSchema>> = new Set(['pending', 'not-back', 'waits', 'no-id']);

/** The rows whose session is not back, as far as the record alone shows it. It does not read the panes or the last events. */
export const openRecoveryRows = ({ rows }: RecoveryRecord): readonly RecoveryRow[] =>
  rows.filter(({ result }) => OPEN_RESULTS.has(result));
