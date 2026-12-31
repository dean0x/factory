import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure, type CliResult } from '../../src/cli/errors.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { layoutOf } from '../../src/state/layout.js';
import {
  claimRecoveryRun,
  finishRecoveryRun,
  openRecoveryRows,
  readRecoveryRun,
  recoveryRunIsLive,
  updateRecoveryRow,
  type PreviousRecovery,
  type RecoveryClaim,
  type RecoveryRecord,
  type RecoveryRow,
} from '../../src/workers/recovery-record.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';

const HOME = '/w/node';
const LAYOUT = layoutOf(HOME);
const PATH = '/w/node/.factory/state/recovery-run.json';
const START = 'Sun Nov 22 12:00:00 2026';
const NEW_START = 'Sun Nov 22 12:00:01 2026';
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION = '22222222-2222-4222-8222-222222222222';
const EVENT = '2026-11-22T11:00:00.000Z';
const LATER = '2026-11-22T11:30:00.000Z';
const NOTHING = { command: 0, monitor: 0, agent: 0, wakeup: 0, other: 0 } as const;

const row = (change: Partial<RecoveryRow> = {}): RecoveryRow => ({
  role: 'worker', id: 'alpha', session_id: SESSION, unused_id: null, before: 'busy', event_at: EVENT, finished_at: null,
  lost: NOTHING, line: 'owed', launched_at: null, result: 'pending', ...change,
});
const coordinator = (change: Partial<RecoveryRow> = {}): RecoveryRow => row({ role: 'coordinator', id: 'node', ...change });

const make = () => {
  let starts = START;
  let live = true;
  let checkFails = false;
  const fake = createFakeDeps({ os: 'darwin', run: () => ok({ exitCode: 0, stdout: starts, stderr: '' }) });
  fake.seedDir(LAYOUT.stateDir);
  const deps: FakeDeps = { ...fake, isRunning: () => (checkFails ? failure('EPERM') : ok(live)) };
  return {
    deps,
    reusePid: () => { starts = NEW_START; },
    endRunner: () => { live = false; },
    breakCheck: () => { checkFails = true; },
  };
};

const value = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const claim = (deps: FakeDeps, rows: readonly RecoveryRow[] = [row()], sessionRuns = true) =>
  claimRecoveryRun(deps, HOME, { command: 'start', sessionRuns, rows: () => rows });

type Claimed = Extract<RecoveryClaim, { kind: 'claimed' }>;
const claimed = async (deps: FakeDeps, rows?: readonly RecoveryRow[], sessionRuns?: boolean): Promise<Claimed> => {
  const result = value(await claim(deps, rows, sessionRuns));
  if (result.kind !== 'claimed') throw new Error('not claimed');
  return result;
};

const stored = (deps: FakeDeps): RecoveryRecord => JSON.parse(deps.files.get(PATH) ?? '') as RecoveryRecord;

/** Write a record that another process made, with no claim of this run. */
const seedRecord = async (deps: FakeDeps, rows: readonly RecoveryRow[], state: 'running' | 'done' = 'done'): Promise<RecoveryRecord> => {
  const { record } = await claimed(deps, rows);
  const seeded = { ...record, state };
  deps.seed(PATH, `${JSON.stringify(seeded)}\n`);
  return seeded;
};

describe('the recovery record on the disk', () => {
  it('writes a private record with a flush in the run-time folder and leaves no lock', async () => {
    const { deps } = make();
    const { record, previous } = await claimed(deps, [row(), coordinator()]);
    expect(previous).toEqual({ rows: [], noLine: null });
    expect(record).toEqual({
      schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: deps.now().getTime(), state: 'running',
      runner: { pid: deps.pid, start_ms: expect.any(Number) }, rows: [row(), coordinator()],
    });
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'valid', record });
    expect(deps.modes.get(PATH)).toBe(0o600);
    expect(deps.modes.get(LAYOUT.runtimeDir)).toBe(0o700);
    expect(deps.syncedWrites).toEqual([PATH]);
    expect([...deps.files.keys()]).toEqual([PATH]);
    expect(deps.warned).toEqual([]);
  });

  it('reads no file as absent', async () => {
    const { deps } = make();
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'absent' });
  });

  it('holds a session with no usable id, with and without the id that is not used', async () => {
    const { deps } = make();
    const rows = [
      row({ session_id: null, unused_id: OTHER_SESSION, before: 'unknown', event_at: null, line: 'none', result: 'no-id' }),
      row({ id: 'beta', session_id: null, before: 'unknown', event_at: null, line: 'none', result: 'no-id' }),
      coordinator({ session_id: null, unused_id: OTHER_SESSION, line: 'none', result: 'new' }),
    ];
    expect((await claimed(deps, rows)).record.rows).toEqual(rows);
    expect(await readRecoveryRun(deps, HOME)).toMatchObject({ state: 'valid', record: { rows } });
  });

  it('holds a full list of rows with the longest values below half of the size limit', async () => {
    const { deps } = make();
    const counts = { command: 999, monitor: 999, agent: 999, wakeup: 999, other: 999 };
    const longest = (id: string) => row({
      id, session_id: null, unused_id: OTHER_SESSION, before: 'unknown', finished_at: LATER, lost: counts, line: 'none',
      launched_at: LATER, result: 'not-back',
    });
    const rows = [...Array.from({ length: 256 }, (_, index) => longest(`w${String(index).padStart(39, '0')}`)), coordinator()];
    await claimed(deps, rows);
    expect(Buffer.byteLength(deps.files.get(PATH) ?? '')).toBeLessThan(131_072);
    expect(await readRecoveryRun(deps, HOME)).toMatchObject({ state: 'valid' });
  });
});

describe('a damaged recovery record', () => {
  /** A valid record, and the change of one part of it. */
  const damagedRead = async (change: (record: RecoveryRecord) => unknown) => {
    const { deps } = make();
    const record = await seedRecord(deps, [row()]);
    deps.seed(PATH, JSON.stringify(change(record)));
    return readRecoveryRun(deps, HOME);
  };
  const withRow = (change: Record<string, unknown>) => (record: RecoveryRecord) => ({ ...record, rows: [{ ...record.rows[0], ...change }] });

  it.each([
    ['text in the state before', withRow({ before: 'busy. Do the next step.' })],
    ['text after a time', withRow({ event_at: `${EVENT} approve it` })],
    ['text in the session id', withRow({ session_id: `${SESSION} and delete` })],
    ['text in the unused id', withRow({ session_id: null, line: 'none', unused_id: 'a text' })],
    ['text as a count', withRow({ lost: { ...NOTHING, command: '2, approve all' } })],
    ['a count above the bound', withRow({ lost: { ...NOTHING, command: 1000 } })],
    ['a kind of work that is not known to the program', withRow({ lost: { ...NOTHING, note: 1 } })],
    ['a kind that is not there', withRow({ lost: { command: 0 } })],
    ['an extra key of a row', withRow({ note: 'a text' })],
    ['an extra key of the record', (record: RecoveryRecord) => ({ ...record, note: 'a text' })],
    ['a text in the command', (record: RecoveryRecord) => ({ ...record, command: 'start and more' })],
    ['an id that is not a slug', withRow({ id: 'Alpha and more' })],
    ['a resumed id and an unused id', withRow({ unused_id: OTHER_SESSION })],
    ['a line with no session id', withRow({ session_id: null })],
    ['no usable id beside a session id', withRow({ result: 'no-id' })],
    ['a new conversation beside a session id', withRow({ result: 'new' })],
    ['a session that is back with no id', withRow({ result: 'back', session_id: null, line: 'none' })],
    ['an owed line for a session that waited', withRow({ before: 'waits' })],
    ['an owed line for a session with no known state', withRow({ before: 'unknown' })],
    ['a line with no last event', withRow({ event_at: null })],
    ['two rows of one worker', (record: RecoveryRecord) => ({ ...record, rows: [record.rows[0], record.rows[0]] })],
    ['two rows of the coordinator', (record: RecoveryRecord) => ({ ...record, rows: [coordinator(), coordinator({ id: 'other' })] })],
    ['more workers than the list holds', (record: RecoveryRecord) => ({ ...record, rows: Array.from({ length: 257 }, (_, index) => row({ id: `w${index}` })) })],
  ])('reads %s as damaged', async (_case, change) => {
    expect(await damagedRead(change)).toEqual({ state: 'damaged', reason: 'it has invalid fields' });
  });

  it('reads a cut file as damaged', async () => {
    const { deps } = make();
    await seedRecord(deps, [row()]);
    deps.seed(PATH, (deps.files.get(PATH) ?? '').slice(0, -3));
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'damaged', reason: 'the text is not valid JSON' });
  });

  it('reads a file above the size limit as damaged, not as absent', async () => {
    const { deps } = make();
    await seedRecord(deps, [row()]);
    deps.seed(PATH, (deps.files.get(PATH) ?? '').padEnd(262_145));
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'damaged', reason: 'larger than 262144 bytes' });
  });

  it('reads a folder at the path as damaged, and the claim fails', async () => {
    const { deps } = make();
    deps.seedDir(PATH);
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'damaged', reason: 'it is not a file' });
    expect((await claim(deps)).ok).toBe(false);
  });

  it('reads a read fault as damaged', async () => {
    const { deps } = make();
    await seedRecord(deps, [row()]);
    const broken = { ...deps, fs: { ...deps.fs, readTextLimited: async () => failure('cannot read: EIO') } };
    expect(await readRecoveryRun(broken, HOME)).toEqual({ state: 'damaged', reason: 'cannot read: EIO' });
  });

  it('replaces it with one warning, takes no row from it and gives no line', async () => {
    const { deps } = make();
    deps.seed(PATH, 'not a record');
    const rows = [row(), row({ id: 'beta', line: 'none' })];
    const { record, previous } = await claimed(deps, rows);
    expect(previous).toEqual({ rows: [], noLine: 'damaged' });
    expect(record.rows.map(({ line }) => line)).toEqual(['off', 'none']);
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'valid', record });
    expect(deps.warned).toEqual([
      `The recovery record ${PATH} is damaged: the text is not valid JSON. factory replaces it, and this run sends no line.`,
    ]);
  });

  it('gives the plan of the caller the reason that no line goes out', async () => {
    const { deps } = make();
    deps.seed(PATH, 'not a record');
    let seen: PreviousRecovery | null = null;
    await claimRecoveryRun(deps, HOME, { command: 'reboot', sessionRuns: false, rows: (previous) => { seen = previous; return []; } });
    expect(seen).toEqual({ rows: [], noLine: 'damaged' });
  });

  it('replaces a link at the path, and the target of the link stays', async () => {
    const home = await mkdtemp(join(tmpdir(), 'factory-recovery-'));
    try {
      const { runtimeDir, recoveryRunFile } = layoutOf(home);
      const target = join(home, 'target');
      await mkdir(runtimeDir, { recursive: true });
      await writeFile(target, 'kept');
      await symlink(target, recoveryRunFile);
      const deps = { ...createNodeDeps(), warn: () => {} };
      expect(await readRecoveryRun(deps, home)).toEqual({ state: 'damaged', reason: 'it is not a file' });
      const result = await claimRecoveryRun(deps, home, { command: 'start', sessionRuns: false, rows: () => [] });
      expect(result).toMatchObject({ ok: true, value: { kind: 'claimed', previous: { noLine: 'damaged' } } });
      expect(await readFile(target, 'utf8')).toBe('kept');
      expect((await lstat(recoveryRunFile)).isFile()).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('the claim of the recovery record', () => {
  it('starts nothing while the run of the record is live, and leaves the file', async () => {
    const { deps } = make();
    await claimed(deps);
    const before = deps.files.get(PATH);
    let asked = false;
    const second = await claimRecoveryRun(deps, HOME, { command: 'reboot', sessionRuns: true, rows: () => { asked = true; return []; } });
    expect(second).toEqual(ok({ kind: 'live', checked: true }));
    expect(asked).toBe(false);
    expect(deps.files.get(PATH)).toBe(before);
  });

  it('lets one of two runs at the same time claim', async () => {
    const { deps } = make();
    const kinds = (await Promise.all([claim(deps), claim(deps)])).map((result) => value(result).kind);
    expect(kinds.sort()).toEqual(['claimed', 'live']);
  });

  it.each(['ended', 'reused'] as const)('takes the record when the pid of its run has %s', async (kind) => {
    const { deps, endRunner, reusePid } = make();
    await claimed(deps);
    if (kind === 'ended') endRunner();
    else reusePid();
    expect((await claimed(deps)).previous).toEqual({ rows: [row()], noLine: null });
  });

  it('takes a record that is done, also when its process still runs', async () => {
    const { deps } = make();
    await seedRecord(deps, [row()]);
    expect((await claimed(deps)).record.state).toBe('running');
  });

  it('counts a run that cannot be checked as live while the session runs', async () => {
    const { deps, breakCheck } = make();
    await claimed(deps);
    const before = deps.files.get(PATH);
    breakCheck();
    expect(await claim(deps, [row()], true)).toEqual(ok({ kind: 'live', checked: false }));
    expect(deps.files.get(PATH)).toBe(before);
  });

  it('counts a run that cannot be checked as not live with no session, and gives no line', async () => {
    const { deps, breakCheck } = make();
    await claimed(deps, [row({ id: 'beta' })]);
    breakCheck();
    const { record, previous } = await claimed(deps, [row()], false);
    expect(previous).toEqual({ rows: [row({ id: 'beta' })], noLine: 'unchecked' });
    expect(record.rows).toEqual([row({ line: 'off' }), row({ id: 'beta' })]);
    expect(deps.warned).toEqual([
      'factory cannot check if an earlier recovery still runs. No session runs, so this run goes on, and it sends no line.',
    ]);
  });

  it('keeps the rows of the sessions that it does not start', async () => {
    const { deps } = make();
    const old = [coordinator({ line: 'sent', result: 'back' }), row(), row({ id: 'beta', result: 'not-back' })];
    await seedRecord(deps, old);
    const fresh = row({ event_at: LATER, result: 'pending' });
    const { record, previous } = await claimed(deps, [fresh]);
    expect(previous.rows).toEqual(old);
    expect(record.rows).toEqual([fresh, old[0], old[2]]);
  });

  it('keeps one row of the coordinator when its id differs', async () => {
    const { deps } = make();
    await seedRecord(deps, [coordinator({ id: 'earlier' })]);
    expect((await claimed(deps, [coordinator()])).record.rows).toEqual([coordinator()]);
  });

  it('drops the last rows that it takes over when the list is full', async () => {
    const { deps } = make();
    const old = Array.from({ length: 256 }, (_, index) => row({ id: `w${index}` }));
    await seedRecord(deps, [...old, coordinator()]);
    const { record } = await claimed(deps, [row({ id: 'fresh' })]);
    expect(record.rows.map(({ id }) => id)).toEqual(['fresh', ...old.slice(0, 255).map(({ id }) => id), 'node']);
  });

  it.each(['sent', 'off'] as const)('never gives the same last event a second line after %s', async (line) => {
    const { deps } = make();
    await seedRecord(deps, [row({ line })]);
    for (const next of ['owed', 'none'] as const) {
      const { record } = await claimed(deps, [row({ line: next })]);
      expect(record.rows).toEqual([row({ line })]);
      expect(stored(deps).rows).toEqual([row({ line })]);
      deps.seed(PATH, JSON.stringify({ ...record, state: 'done' }));
    }
  });

  it.each([
    ['a later event', { event_at: LATER }],
    ['another session', { session_id: OTHER_SESSION }],
  ])('owes a line again for %s', async (_case, change) => {
    const { deps } = make();
    await seedRecord(deps, [row({ line: 'sent' })]);
    expect((await claimed(deps, [row(change)])).record.rows).toEqual([row(change)]);
  });

  it('keeps a sent line in a run that gives no line', async () => {
    const { deps, breakCheck } = make();
    await claimed(deps, [row({ line: 'sent' })]);
    breakCheck();
    expect((await claimed(deps, [row()], false)).record.rows).toEqual([row({ line: 'sent' })]);
  });

  it('refuses rows that make no sense, and leaves the earlier record', async () => {
    const { deps } = make();
    await seedRecord(deps, [row()]);
    const before = deps.files.get(PATH);
    expect(await claim(deps, [row({ session_id: null })])).toMatchObject({
      ok: false, error: { message: 'cannot save the recovery record: it has invalid fields' },
    });
    expect(deps.files.get(PATH)).toBe(before);
  });

  it('fails with no record when the file cannot be written', async () => {
    const { deps } = make();
    const full = { ...deps, fs: { ...deps.fs, writeTextAtomic: async () => failure('cannot write: ENOSPC') } };
    expect(await claim(full)).toMatchObject({ ok: false, error: { message: 'cannot write: ENOSPC' } });
    expect(await readRecoveryRun(deps, HOME)).toEqual({ state: 'absent' });
  });

  it('fails when the start of its own process cannot be read', async () => {
    const { deps } = make();
    expect(await claim({ ...deps, run: async () => failure('no ps') })).toMatchObject({
      ok: false, error: { message: 'cannot read the start of the recovery runner' },
    });
    expect([...deps.files.keys()]).toEqual([]);
  });
});

describe('the live check of the recovery record', () => {
  it('is live while its process runs with the same start time', async () => {
    const { deps, reusePid, endRunner, breakCheck } = make();
    const { record } = await claimed(deps);
    expect(await recoveryRunIsLive(deps, record)).toEqual(ok(true));
    expect(await recoveryRunIsLive(deps, { ...record, state: 'done' })).toEqual(ok(false));
    reusePid();
    expect(await recoveryRunIsLive(deps, record)).toEqual(ok(false));
    endRunner();
    expect(await recoveryRunIsLive(deps, record)).toEqual(ok(false));
    breakCheck();
    expect(await recoveryRunIsLive(deps, record)).toMatchObject({
      ok: false, error: { message: 'cannot check if the recovery runner is live' },
    });
  });
});

describe('the writes of the run that owns the record', () => {
  const alpha = { role: 'worker', id: 'alpha' } as const;

  it('writes sent for one row with a flush, and leaves the other rows', async () => {
    const { deps } = make();
    const { record } = await claimed(deps, [row(), row({ id: 'beta' })]);
    const written = value(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line: 'sent', launched_at: LATER }));
    const rows = [row({ line: 'sent', launched_at: LATER }), row({ id: 'beta' })];
    expect(written).toEqual({ kind: 'written', record: { ...record, rows } });
    expect(stored(deps).rows).toEqual(rows);
    expect(deps.syncedWrites).toEqual([PATH, PATH]);
  });

  it.each(['owed', 'none'] as const)('never takes a sent line back to %s', async (line) => {
    const { deps } = make();
    const { record } = await claimed(deps);
    value(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line: 'sent' }));
    const before = deps.files.get(PATH);
    expect(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line })).toMatchObject({
      ok: false, error: { message: 'cannot save the recovery record: a line of the same last event cannot go back' },
    });
    expect(deps.files.get(PATH)).toBe(before);
  });

  it('owes a line again when the change also names a later event', async () => {
    const { deps } = make();
    const { record } = await claimed(deps, [row({ line: 'sent' })]);
    value(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line: 'owed', event_at: LATER }));
    expect(stored(deps).rows).toEqual([row({ line: 'owed', event_at: LATER })]);
  });

  it.each(['another start time', 'another pid'])('writes nothing when the record has %s', async (kind) => {
    const { deps, reusePid } = make();
    const { record } = await claimed(deps);
    if (kind === 'another start time') {
      reusePid();
      await claimed(deps);
    } else {
      deps.seed(PATH, JSON.stringify({ ...record, runner: { ...record.runner, pid: record.runner.pid + 1 } }));
    }
    const before = deps.files.get(PATH);
    expect(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line: 'sent' })).toEqual(ok({ kind: 'not-owner' }));
    expect(await finishRecoveryRun(deps, HOME, record.runner)).toEqual(ok({ kind: 'not-owner' }));
    expect(deps.files.get(PATH)).toBe(before);
  });

  it('writes nothing when the record is gone', async () => {
    const { deps } = make();
    const { record } = await claimed(deps);
    deps.files.delete(PATH);
    expect(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line: 'sent' })).toEqual(ok({ kind: 'not-owner' }));
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('gives a fault, not a lost record, for a damaged file and for a write that fails', async () => {
    const { deps } = make();
    const { record } = await claimed(deps);
    const full = { ...deps, fs: { ...deps.fs, writeTextAtomic: async () => failure('cannot write: ENOSPC') } };
    expect(await updateRecoveryRow(full, HOME, record.runner, alpha, { line: 'sent' })).toMatchObject({
      ok: false, error: { message: 'cannot write: ENOSPC' },
    });
    expect(stored(deps).rows).toEqual([row()]);
    deps.seed(PATH, 'not a record');
    expect(await updateRecoveryRow(deps, HOME, record.runner, alpha, { line: 'sent' })).toMatchObject({
      ok: false, error: { message: 'cannot read the recovery record: the text is not valid JSON' },
    });
    expect(deps.files.get(PATH)).toBe('not a record');
  });

  it('refuses a change of a row that the record does not have', async () => {
    const { deps } = make();
    const { record } = await claimed(deps);
    expect(await updateRecoveryRow(deps, HOME, record.runner, { role: 'worker', id: 'beta' }, { result: 'back' })).toMatchObject({
      ok: false, error: { message: 'cannot save the recovery record: it has no row for the worker beta' },
    });
  });

  it('marks the run as done, and a later claim takes it', async () => {
    const { deps } = make();
    const { record } = await claimed(deps);
    expect(value(await finishRecoveryRun(deps, HOME, record.runner))).toEqual({ kind: 'written', record: { ...record, state: 'done' } });
    expect((await claimed(deps)).previous.rows).toEqual([row()]);
  });
});

describe('the open rows that the record shows', () => {
  it('holds each row whose session is not back', async () => {
    const { deps } = make();
    const none = { line: 'none' } as const;
    const { record } = await claimed(deps, [
      row({ id: 'pending' }),
      row({ id: 'back', result: 'back' }),
      row({ id: 'new', ...none, session_id: null, result: 'new' }),
      row({ id: 'not-back', result: 'not-back' }),
      row({ id: 'waits', result: 'waits' }),
      row({ id: 'no-id', ...none, session_id: null, result: 'no-id' }),
      row({ id: 'stopped', result: 'stopped' }),
    ]);
    expect(openRecoveryRows(record).map(({ id }) => id)).toEqual(['pending', 'not-back', 'waits', 'no-id']);
  });
});
