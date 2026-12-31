import { join } from 'node:path';
import { z } from 'zod';
import { asSentence, failure, type CliResult } from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import { slug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { readPrivateText, userFileLock } from '../core/private-file.js';
import { processStartOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { withFolderLock, type FolderTarget } from '../core/safe-write.js';
import {
  commandText, commands, files, flags, flagText, maxFileBytes, places, privateFile, processStart,
  refreshOutcomeKey, refreshRunPath, refreshWait, roles, schemaIds, tmuxNames, workerRecord,
} from '../names.js';
import { layoutOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { resumeLine } from './launch.js';

const CLAIM_MS = refreshWait.claimChecks * refreshWait.claimIntervalMs;
const RUN_ID_BYTES = 8;
const FAULT_TEXT_LIMIT = 1024;
const NOTICE_TEXT_LIMIT = 240;
export const refreshNoticeLimit = 3;

export const cleanRefreshText = (text: string, token: string, width = FAULT_TEXT_LIMIT): string =>
  displayLine(displayLine(text, text.length).replaceAll(token, '[private]'), width);

const hexOf = (bytes: number) => z.string().length(bytes * 2).regex(/^[0-9a-f]+$/);
const time = z.int().nonnegative();
const roleSchema = z.enum([roles.worker, roles.coordinator]);
const faultFields = { warning: z.string().min(1).max(FAULT_TEXT_LIMIT), remedy: z.string().min(1).max(FAULT_TEXT_LIMIT) };
const faultSchema = z.strictObject(faultFields).readonly();
const noticeFields = { notices: z.array(z.string().min(1).max(NOTICE_TEXT_LIMIT)).max(refreshNoticeLimit).readonly().optional() };
const outcomeFields = { role: roleSchema, id: slug, ...noticeFields };
const outcomeSchema = z.discriminatedUnion(refreshOutcomeKey, [
  z.strictObject({ ...outcomeFields, [refreshOutcomeKey]: z.enum(['resumed', 'started']) }),
  z.strictObject({ ...outcomeFields, [refreshOutcomeKey]: z.enum(['fault', 'trust-wait']), ...faultFields }),
  z.strictObject({ ...outcomeFields, [refreshOutcomeKey]: z.literal('skipped'), ...faultFields }),
]).readonly();

const recordSchema = z.strictObject({
  schema: z.literal(schemaIds.refreshRun),
  runId: hexOf(RUN_ID_BYTES),
  token: hexOf(refreshWait.tokenBytes),
  startedAtMs: time,
  caller: z.enum(['terminal', 'pane']),
  coordinatorPane: z.boolean(),
  state: z.enum(['scheduled', 'waiting', 'acting-coordinator', 'done', 'failed', 'cancelled']),
  runner: z.strictObject({ pid: z.int().positive(), startMs: time }).readonly().nullable(),
  deadlines: z.strictObject({ claimMs: time, workerMs: time.nullable(), coordinatorMs: time.nullable() }).readonly(),
  acting: slug.nullable(),
  actingRole: roleSchema.nullable(),
  workerIds: z.array(slug).max(workerRecord.maxEntries).readonly(),
  outcomes: z.array(outcomeSchema).max(workerRecord.maxEntries + 1).readonly(),
  fault: faultSchema.nullable(),
}).refine((record) => {
  const { acting, actingRole, caller, coordinatorPane, deadlines, runner, startedAtMs, state } = record;
  if (coordinatorPane && caller !== 'pane') return false;
  if ((acting === null) !== (actingRole === null)) return false;
  if (deadlines.claimMs !== startedAtMs + CLAIM_MS) return false;
  if ((runner === null) !== (deadlines.workerMs === null)) return false;
  if (deadlines.coordinatorMs !== null && deadlines.workerMs === null) return false;
  const planned = new Set(record.workerIds);
  if (planned.size !== record.workerIds.length) return false;
  const completed = new Set<string>();
  for (const { role, id, status } of record.outcomes) {
    const key = `${role}:${id}`;
    if (completed.has(key)) return false;
    completed.add(key);
    if (status !== 'skipped' || role !== roles.worker) continue;
    if (runner === null && planned.has(id)) return false;
    planned.add(id);
  }
  if (planned.size > workerRecord.maxEntries) return false;
  if (state === 'scheduled') return runner === null && acting === null;
  if (state === 'waiting') return runner !== null && actingRole !== roles.coordinator;
  if (state === 'acting-coordinator') return runner !== null && deadlines.coordinatorMs !== null && actingRole !== roles.worker;
  return true;
}).readonly();

export type RefreshRunRecord = z.infer<typeof recordSchema>;
export type RefreshRole = z.infer<typeof roleSchema>;
export type RefreshOutcome = z.infer<typeof outcomeSchema>;
export type RefreshFault = z.infer<typeof faultSchema>;

export interface RefreshCaller {
  readonly caller: RefreshRunRecord['caller'];
  readonly coordinatorPane: boolean;
}

export interface RefreshWorkerPlan {
  readonly workerIds: readonly string[];
  readonly skipped: readonly Extract<RefreshOutcome, { status: 'skipped' }>[];
}

export type RefreshRunChange =
  | { readonly kind: 'wait-coordinator' }
  | { readonly kind: 'acting'; readonly role: RefreshRole; readonly id: string }
  | { readonly kind: 'clear-acting' }
  | { readonly kind: 'outcome'; readonly outcome: RefreshOutcome }
  | { readonly kind: 'done' }
  | { readonly kind: 'failed'; readonly fault: RefreshFault };

export const refreshResultCommand = commandText(`${commands.refresh} ${flagText(flags.result)}`);

export const skippedRefresh = (role: RefreshRole, id: string, error: { readonly message: string; readonly hint?: string }): Extract<RefreshOutcome, { status: 'skipped' }> => ({
  role, id, status: 'skipped',
  warning: displayLine(`The ${role} ${id} is not restarted: ${asSentence(error.message)}`, FAULT_TEXT_LIMIT),
  remedy: displayLine(error.hint ?? `Check its pane. Run "${commandText(commands.refresh)}" again.`, FAULT_TEXT_LIMIT),
});
const CANCEL_COMMAND = commandText(`${commands.refresh} ${flagText(flags.cancel)}`);
const RECORD_REMEDY = `Check ${files.refreshRun}. Replace or remove it only when no refresh runner is active. Then run "${refreshResultCommand}".`;
const RESULT_REMEDY = `Run "${refreshResultCommand}" to see the last refresh run.`;

export const refreshCoordinatorRemedy =
  `Check the ${roles.coordinator} pane in the ${tmuxNames.windowView} window. If it still runs, leave the session open. ` +
  `If the ${roles.coordinator} pane is dead, save work and make the ${roles.worker}s safe first. Session removal ends the ${roles.worker}s too. ` +
  `Use a terminal outside this session. Go to the ${places.folder}. ` +
  `If the pane is dead and the ${roles.worker}s are safe, run "${commandText(commands.shutdown)}". ` +
  `When the session ends, run "${commandText(commands.start)}".`;

/** The same remedy applies to the result and status if an action has no outcome yet. */
export const refreshActingRemedy = ({ acting, actingRole }: RefreshRunRecord): string => {
  if (acting === null) return RESULT_REMEDY;
  if (actingRole === roles.coordinator) return refreshCoordinatorRemedy;
  return `If the session stopped, run "${commandText(resumeLine(acting))}".`;
};

const RUN_LOCK = {
  ...userFileLock,
  // A check of a runner can use the full process-start timeout under this lock.
  staleMs: userFileLock.staleMs + processStart.timeoutMs,
} as const;

const recordTarget = (home: string): FolderTarget => {
  return { folder: layoutOf(home).runtimeDir, name: files.refreshRun, mode: privateFile.fileMode, folderMode: privateFile.folderMode };
};

/** Read the node's private record. A file that exists but cannot be read is never treated as absent. */
export const readRefreshRun = async (deps: Deps, home: string): Promise<CliResult<RefreshRunRecord | null>> => {
  const read = await readPrivateText(deps, join(home, refreshRunPath), maxFileBytes);
  if (!read.ok) return failure(`cannot read the refresh run record: ${read.error}`, RECORD_REMEDY);
  if (read.value === null) return ok(null);
  const parsed = parseJsonText(read.value);
  if (!parsed.ok) return failure(`cannot read the refresh run record: ${parsed.error}`, RECORD_REMEDY);
  const record = recordSchema.safeParse(parsed.value);
  return record.success ? ok(record.data) : failure('the refresh run record has invalid fields', RECORD_REMEDY);
};

/** How the module of a record makes a fault from its message, so it adds its own remedy line. */
export type RunFault = (message: string) => CliResult<never>;

const refreshFault: RunFault = (message) => failure(message, RESULT_REMEDY);

/** The process that a run record names: its pid and the time that it started. */
export interface RunProcess {
  readonly pid: number;
  readonly startMs: number;
}

/** True when the process of a run record still runs: its pid runs, and it started at the recorded time. `what` names it in a fault. */
export const runProcessIsLive = async (
  deps: Deps, { pid, startMs }: RunProcess, what: string, fail: RunFault = failure,
): Promise<CliResult<boolean>> => {
  const running = deps.isRunning(pid);
  if (!running.ok) return fail(`cannot check if ${what} is live`);
  if (!running.value) return ok(false);
  const observed = await processStartOf(deps, pid);
  return observed.ok ? ok(observed.value === startMs) : fail(`cannot check the start of ${what}`);
};

/** The claim deadline applies only before a runner claims the record. A live runner keeps its record even at an idle cap. */
export const refreshRunIsLive = async (deps: Deps, record: RefreshRunRecord): Promise<CliResult<boolean>> => {
  if (record.state === 'scheduled') return ok(deps.now().getTime() < record.deadlines.claimMs);
  if (record.runner === null || record.state === 'failed' || record.state === 'done') return ok(false);
  // A cancelled worker can finish the act already in progress, but can never start a new act.
  if (record.state === 'cancelled' && record.acting === null) return ok(false);
  return runProcessIsLive(deps, record.runner, 'the refresh runner', refreshFault);
};

/** A private JSON record of a run: where it is, what a reader accepts, and what a fault says. */
export interface RunRecordFile<T> {
  readonly target: FolderTarget;
  readonly schema: z.ZodType<T>;
  readonly maxBytes: number;
  readonly what: string;
  readonly fail: RunFault;
}

/** Check the fields and the size of a record, then replace the file. Call it under the lock of the record only. */
export type SaveRunRecord<T> = (next: T) => Promise<CliResult<T>>;

/**
 * Run `work` under the lock of a run record. `work` reads the record, checks it, and writes it with `save`. The lock is free again
 * when `work` ends.
 */
export const withRunRecordLock = async <T, R>(
  deps: Deps, { target, schema, maxBytes, what, fail }: RunRecordFile<T>, work: (save: SaveRunRecord<T>) => Promise<CliResult<R>>,
): Promise<CliResult<R>> => withFolderLock(deps, target, RUN_LOCK, async () => work(async (next) => {
  const record = schema.safeParse(next);
  if (!record.success) return fail(`cannot save ${what}: it has invalid fields`);
  const text = `${JSON.stringify(record.data)}\n`;
  if (Buffer.byteLength(text) > maxBytes) return fail(`cannot save ${what}: it is too large`);
  const written = await deps.fs.writeTextAtomic(join(target.folder, target.name), text, target.mode, target.sync);
  return written.ok ? ok(record.data) : written;
}));

type Change = (current: RefreshRunRecord | null) => Promise<CliResult<RefreshRunRecord>>;

/** Each mutation holds only the record lock. It releases that lock before the runner polls or acts. */
const changeRecord = async (deps: Deps, home: string, change: Change): Promise<CliResult<RefreshRunRecord>> => {
  const file = { target: recordTarget(home), schema: recordSchema, maxBytes: maxFileBytes, what: 'the refresh run record', fail: refreshFault };
  return withRunRecordLock(deps, file, async (save) => {
    const read = await readRefreshRun(deps, home);
    if (!read.ok) return read;
    const next = await change(read.value);
    return !next.ok || next.value === read.value ? next : save(next.value);
  });
};

export const scheduleRefreshRun = async (
  deps: Deps, home: string, caller: RefreshCaller, workers: RefreshWorkerPlan = { workerIds: [], skipped: [] },
): Promise<CliResult<RefreshRunRecord>> =>
  changeRecord(deps, home, async (current) => {
    if (current !== null) {
      const live = await refreshRunIsLive(deps, current);
      if (!live.ok) return live;
      if (live.value) {
        return failure('a refresh run is already live', `Run "${refreshResultCommand}" to see it, or "${CANCEL_COMMAND}" to cancel it.`);
      }
    }
    const runId = deps.randomHex(RUN_ID_BYTES);
    if (!runId.ok) return runId;
    const token = deps.randomHex(refreshWait.tokenBytes);
    if (!token.ok) return token;
    const startedAtMs = deps.now().getTime();
    return ok({
      schema: schemaIds.refreshRun, runId: runId.value, token: token.value, startedAtMs, ...caller, state: 'scheduled', runner: null,
      deadlines: { claimMs: startedAtMs + CLAIM_MS, workerMs: null, coordinatorMs: null },
      acting: null, actingRole: null, workerIds: workers.workerIds, outcomes: workers.skipped, fault: null,
    });
  });

const refuseToken = (): CliResult<never> => failure('the refresh runner does not own a live token', RESULT_REMEDY);

export const claimRefreshRun = async (deps: Deps, home: string, token: string): Promise<CliResult<RefreshRunRecord>> =>
  changeRecord(deps, home, async (current) => {
    if (current?.state !== 'scheduled' || current.token !== token) return refuseToken();
    const start = await processStartOf(deps, deps.pid);
    const now = deps.now().getTime();
    if (now >= current.deadlines.claimMs) return refuseToken();
    if (!start.ok) return failure('cannot read the start of the refresh runner', RESULT_REMEDY);
    return ok({
      ...current, state: 'waiting', runner: { pid: deps.pid, startMs: start.value },
      deadlines: { ...current.deadlines, workerMs: now + refreshWait.idleCapMs },
    });
  });

export const failUnclaimedRefreshRun = async (
  deps: Deps, home: string, token: string, fault: RefreshFault,
): Promise<CliResult<RefreshRunRecord>> => changeRecord(deps, home, async (current) => {
  if (current?.token !== token) return failure('the scheduled refresh run changed', RESULT_REMEDY);
  if (current.state !== 'scheduled') return ok(current);
  return ok({ ...current, state: 'failed', fault });
});

const runnerOwns = async (deps: Deps, record: RefreshRunRecord, token: string): Promise<boolean> => {
  if (record.token !== token || record.runner?.pid !== deps.pid) return false;
  const start = await processStartOf(deps, deps.pid);
  return start.ok && start.value === record.runner.startMs;
};

const isActive = ({ state }: RefreshRunRecord): boolean => state === 'waiting' || state === 'acting-coordinator';

/** Check the claimed token and process identity. Call before each act as well as in the locked write of its marker. */
export const readOwnRefreshRun = async (deps: Deps, home: string, token: string): Promise<CliResult<RefreshRunRecord>> => {
  const read = await readRefreshRun(deps, home);
  if (!read.ok) return read;
  const record = read.value;
  return record !== null && isActive(record) && await runnerOwns(deps, record, token) ? ok(record) : refuseToken();
};

const invalidChange = (): CliResult<never> => failure('the refresh record cannot make that change in its current state', RESULT_REMEDY);
const clearAction = (current: RefreshRunRecord): RefreshRunRecord => ({ ...current, acting: null, actingRole: null });

const addOutcome = (current: RefreshRunRecord, outcome: RefreshOutcome): CliResult<RefreshRunRecord> => {
  const same = (entry: RefreshOutcome) => entry.role === outcome.role && entry.id === outcome.id;
  if (current.acting !== null && (current.acting !== outcome.id || current.actingRole !== outcome.role)) return invalidChange();
  if (current.outcomes.some(same)) return invalidChange();
  const notices = outcome.notices?.slice(0, refreshNoticeLimit)
    .map((notice) => cleanRefreshText(notice, current.token, NOTICE_TEXT_LIMIT).trim())
    .filter((notice) => notice !== '');
  const cleaned = notices === undefined ? outcome : { ...outcome, notices };
  return ok({ ...clearAction(current), outcomes: [...current.outcomes, cleaned] });
};

const applyChange = (current: RefreshRunRecord, change: RefreshRunChange, now: number): CliResult<RefreshRunRecord> => {
  switch (change.kind) {
    case 'wait-coordinator':
      if (current.state !== 'waiting' || current.acting !== null) return invalidChange();
      if (current.deadlines.coordinatorMs !== null) return ok(current);
      return ok({ ...current, deadlines: { ...current.deadlines, coordinatorMs: now + refreshWait.idleCapMs } });
    case 'acting': {
      if (current.state !== 'waiting' || current.acting !== null) return invalidChange();
      const phase = current.deadlines.coordinatorMs === null ? roles.worker : roles.coordinator;
      if (change.role !== phase || current.outcomes.some(({ id, role }) => id === change.id && role === change.role)) return invalidChange();
      return ok({ ...current, acting: change.id, actingRole: change.role, state: phase === roles.worker ? 'waiting' : 'acting-coordinator' });
    }
    case 'clear-acting':
      if (current.acting === null) return ok(current);
      return ok({ ...clearAction(current), state: current.state === 'acting-coordinator' ? 'waiting' : current.state });
    case 'outcome':
      return addOutcome(current, change.outcome);
    case 'done':
      return current.acting === null ? ok({ ...current, state: 'done' }) : invalidChange();
    case 'failed':
      return ok({ ...current, state: 'failed', fault: change.fault });
  }
};

export const updateRefreshRun = async (
  deps: Deps, home: string, token: string, change: RefreshRunChange,
): Promise<CliResult<RefreshRunRecord>> => changeRecord(deps, home, async (current) => {
  if (current === null) return refuseToken();
  const settlesCancelledAct = current.state === 'cancelled' && current.acting !== null
    && (change.kind === 'clear-acting' || change.kind === 'outcome');
  if ((!isActive(current) && !settlesCancelledAct) || !await runnerOwns(deps, current, token)) return refuseToken();
  return applyChange(current, change, deps.now().getTime());
});

export const cancelRefreshRun = async (deps: Deps, home: string): Promise<CliResult<RefreshRunRecord>> =>
  changeRecord(deps, home, async (current) => {
    if (current?.state === 'scheduled' || current?.state === 'waiting') return ok({ ...current, state: 'cancelled' });
    if (current?.state === 'acting-coordinator') return failure(`cannot cancel refresh after the ${roles.coordinator} act has started`, RESULT_REMEDY);
    return failure('there is no unfinished refresh run to cancel', RESULT_REMEDY);
  });
