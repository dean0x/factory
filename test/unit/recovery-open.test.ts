import { describe, expect, it } from 'vitest';
import { schemaIds, type HookEvent, type HookStartSource } from '../../src/names.js';
import { unknownCounts } from '../../src/workers/background.js';
import type { LastSeen } from '../../src/workers/last-seen.js';
import { openSessionsNow } from '../../src/workers/recovery-now.js';
import { openSessionsOf, openSessionWarnings, type OpenSession, type RunState, type SessionNow } from '../../src/workers/recovery-open.js';
import { planRecovery } from '../../src/workers/recovery-plan.js';
import type { RecoveryRecord, RecoveryRow } from '../../src/workers/recovery-record.js';
import { writeStopMark } from '../../src/workers/stop-mark.js';
import { workerPathsOf } from '../../src/state/layout.js';
import { createFakeDeps } from '../helpers/fake-deps.js';

const SESSION = '00000000-0000-4000-8000-000000000001';
const STARTED = Date.parse('2030-01-02T12:00:00.000Z');
const at = (seconds: number): string => new Date(STARTED + seconds * 1000).toISOString();
const LAUNCHED = at(1);
const BEFORE_THE_RUN = at(-3600);
const REMEDY = 'Remove the session. Then start it again.';

const NOTHING = { command: 0, monitor: 0, agent: 0, wakeup: 0, other: 0 };
const row = (change: Partial<RecoveryRow> = {}): RecoveryRow => ({
  role: 'worker', id: 'beta', session_id: SESSION, unused_id: null, before: 'busy', event_at: BEFORE_THE_RUN, finished_at: null,
  lost: NOTHING, line: 'none', launched_at: LAUNCHED, result: 'not-back', ...change,
});
const coordinator = (change: Partial<RecoveryRow> = {}): RecoveryRow => row({ role: 'coordinator', id: 'node', ...change });
const idOnly: Partial<RecoveryRow> = { result: 'back', before: 'id-only', event_at: null };
const unproven: Partial<RecoveryRow> = { result: 'back', line: 'sent' };
const newConversation: Partial<RecoveryRow> = { result: 'new', session_id: null };
const noId: Partial<RecoveryRow> = { result: 'no-id', session_id: null };
const pending: Partial<RecoveryRow> = { result: 'pending' };
const waits: Partial<RecoveryRow> = { result: 'waits' };

const recordOf = (rows: readonly RecoveryRow[], command: RecoveryRecord['command'] = 'start'): RecoveryRecord => ({
  schema: schemaIds.recoveryRun, command, started_at_ms: STARTED, state: 'done', runner: { pid: 1, start_ms: 1 }, rows,
});

const lineOf = (event: HookEvent, eventAt: string, rest: Partial<LastSeen> = {}): LastSeen => ({
  schema: schemaIds.lastSeen, session_id: SESSION, event, event_at: eventAt, context_pct: null, pct_at: null, ...rest,
});

interface Case {
  readonly row?: Partial<RecoveryRow>;
  readonly pane?: string;
  /** The last event and its time in seconds from the start of the run. */
  readonly event?: readonly [HookEvent, number];
  /** The source of a `SessionStart`, and the time of the last finished turn. */
  readonly source?: HookStartSource;
  readonly finished?: number;
  readonly run?: RunState;
  readonly sessionRuns?: boolean;
  readonly command?: RecoveryRecord['command'];
}

const nowOf = ({ pane, event, source, finished }: Case): SessionNow => ({
  paneId: pane ?? null,
  line: event === undefined ? null : lineOf(event[0], at(event[1]), {
    ...(source === undefined ? {} : { start_source: source }),
    ...(finished === undefined ? {} : { finished_at: at(finished) }),
  }),
});

/** The open sessions of a record with one worker row. */
const openOf = (given: Case): readonly OpenSession[] => {
  const now = { coordinator: null, workers: new Map([['beta', nowOf(given)]]), sessionRuns: given.sessionRuns ?? true };
  return openSessionsOf(recordOf([row(given.row)], given.command), now, given.run ?? 'ended');
};

/** The warnings about one worker row, without the first warning. */
const linesOf = (given: Case): readonly string[] => {
  const { run = 'ended', command = 'start', sessionRuns = true } = given;
  return openSessionWarnings(openOf(given), { command, run, sessionRuns, coordinatorRemedy: REMEDY }).slice(1);
};

/** The result for one worker row: `closed`, the kind, or the kind and what one look at the input box makes of it. */
const outcomeOf = (given: Case): string => {
  const [session] = openOf(given);
  if (session === undefined) return 'closed';
  if (!('atInputBox' in session) || session.atInputBox === undefined) return session.kind;
  return `${session.kind}, or ${session.atInputBox ?? 'closed'} at the input box`;
};

/** The same for the row of the coordinator. */
const coordinatorLines = (given: Case): readonly string[] => {
  const run = given.run ?? 'ended';
  const sessionRuns = given.sessionRuns ?? true;
  const now = { coordinator: nowOf(given), workers: new Map(), sessionRuns };
  const open = openSessionsOf(recordOf([coordinator(given.row)]), now, run);
  return openSessionWarnings(open, { command: 'start', run, sessionRuns, coordinatorRemedy: REMEDY }).slice(1);
};

describe('an open row and its line', () => {
  it.each<readonly [string, Case, string]>([
    ['no pane', {}, 'beta: not back. Run "factory start" to try again.'],
    ['no pane and no session', { sessionRuns: false }, 'beta: not back. Run "factory start" to try again.'],
    ['a pending row that the live run did not launch', { row: { result: 'pending', launched_at: BEFORE_THE_RUN }, run: 'live' }, 'beta: not started yet.'],
    ['a failed launch in a live run', { run: 'live' }, 'beta: not back.'],
    ['a run that cannot be checked, with a session', { row: { result: 'pending' }, run: 'unchecked' }, 'beta: not back. Start it with "factory worker resume beta".'],
    ['a run that cannot be checked, with no session', { run: 'unchecked', sessionRuns: false }, 'beta: not back. Run "factory start" to try again.'],
    ['a launch of the live run with a pane', { row: { result: 'pending' }, pane: '%8', run: 'live' }, 'beta: started in %8, not confirmed yet.'],
    ['a failed launch with a pane', { pane: '%8' }, 'beta: not confirmed, but its pane %8 runs. Look at it there.'],
    ['a question', { row: { result: 'waits' }, pane: '%8' }, 'beta: waits at a question in %8. Answer it there.'],
    ['no usable id', { row: { result: 'no-id', session_id: null, launched_at: null } }, 'beta: has no usable conversation id. Start it with "factory worker resume beta".'],
    [
      'no usable id and no session', { row: { result: 'no-id', session_id: null }, sessionRuns: false },
      'beta: has no usable conversation id. Run "factory start", then run "factory worker resume beta".',
    ],
    ['no usable id in a live run with no session', { row: { result: 'no-id', session_id: null }, sessionRuns: false, run: 'live' }, 'beta: has no usable conversation id.'],
    ['a session that was resumed from its id alone', { row: idOnly, pane: '%8' }, 'beta: resumed from its id, and what it did before is not known. Look at %8.'],
    ['a line with no proof', { row: unproven, pane: '%8' }, 'beta: no event shows that the line to continue arrived. Look at %8.'],
    ['a session that was back, lost its pane and never worked', { row: { result: 'back' } }, 'beta: not back. Start it with "factory worker resume beta".'],
    ['a launch of the live run that was back and lost its pane', { row: { result: 'back' }, run: 'live' }, 'beta: not back.'],
  ])('%s', (_name, given, line) => {
    expect(linesOf(given)).toEqual([line]);
  });

  it.each<readonly [string, Case, string]>([
    ['a coordinator that has ended', {}, `The coordinator: has ended. ${REMEDY}`],
    ['a coordinator with no session', { sessionRuns: false }, 'The coordinator: not back. Run "factory start" to try again.'],
    ['a coordinator that ended in a live run', { run: 'live' }, 'The coordinator: not back.'],
    ['a coordinator that the live run did not start', { row: { result: 'pending', launched_at: null }, run: 'live' }, 'The coordinator: not started yet.'],
    ['a coordinator that waits', { row: { result: 'waits' }, pane: '%1' }, 'The coordinator: waits at a question in %1. Answer it there.'],
    ['a coordinator with a line with no proof', { row: unproven, pane: '%1' }, 'The coordinator: no event shows that the line to continue arrived. Look at %1.'],
    ['a coordinator that was back and ended before it worked', { row: { result: 'back' } }, `The coordinator: has ended. ${REMEDY}`],
  ])('%s', (_name, given, line) => {
    expect(coordinatorLines(given)).toEqual([line]);
  });
});

/** One entry for each rule about an open session: each given session and its result. */
describe('the one rule for an open session', () => {
  const pane = '%8';

  it.each<readonly [string, ReadonlyArray<readonly [Case, string]>]>([
    ['stopped: closed', [
      [{ row: { result: 'stopped' } }, 'closed'],
      [{ row: { result: 'stopped' }, pane }, 'closed'],
    ]],
    ['pending, not launched by this run, live run, no pane: not-started', [
      [{ row: { ...pending, launched_at: null }, run: 'live' }, 'not-started'],
      [{ row: { ...pending, launched_at: BEFORE_THE_RUN }, run: 'live', event: ['Stop', 60] }, 'not-started'],
      [{ row: { ...pending, launched_at: BEFORE_THE_RUN }, run: 'live', command: 'reboot' }, 'not-started'],
    ]],
    ['pending, launched by this run, live run, no pane: not-back', [
      [{ row: pending, run: 'live' }, 'not-back'],
      [{ row: pending, run: 'live', event: ['Stop', 60] }, 'not-back'],
    ]],
    ['pending of an ended reboot that did not launch it, no pane: not-back, also after work', [
      [{ command: 'reboot', row: { ...pending, launched_at: null }, event: ['Stop', 60], finished: 60 }, 'not-back'],
      [{ command: 'reboot', row: { ...pending, launched_at: BEFORE_THE_RUN }, event: ['UserPromptSubmit', -60] }, 'not-back'],
    ]],
    ['other pending, ended run, no pane, no work: not-back', [
      [{ row: pending }, 'not-back'],
      [{ row: { ...pending, launched_at: null } }, 'not-back'],
      [{ row: pending, event: ['SessionStart', 60] }, 'not-back'],
    ]],
    ['other pending, ended run, no pane, work: closed', [
      [{ row: pending, event: ['Stop', 60] }, 'closed'],
      [{ row: { ...pending, launched_at: BEFORE_THE_RUN }, event: ['UserPromptSubmit', -60] }, 'closed'],
      [{ row: { ...pending, launched_at: null }, event: ['UserPromptSubmit', -60] }, 'closed'],
    ]],
    ['not-back and waits, no pane, no work: not-back', [
      [{}, 'not-back'],
      [{ row: waits }, 'not-back'],
      [{ event: ['SessionStart', 60] }, 'not-back'],
      [{ event: ['Stop', -60] }, 'not-back'],
      [{ row: waits, event: ['SessionStart', 60], source: 'resume', finished: -60 }, 'not-back'],
    ]],
    ['not-back and waits, no pane, work: closed', [
      [{ event: ['Stop', 60] }, 'closed'],
      [{ row: waits, event: ['UserPromptSubmit', 60] }, 'closed'],
      [{ event: ['SessionStart', 90], source: 'resume', finished: 60 }, 'closed'],
    ]],
    ['no-id, no pane: no-id with no work, closed after work', [
      [{ row: noId }, 'no-id'],
      [{ row: noId, event: ['SessionStart', 60] }, 'no-id'],
      [{ row: noId, event: ['UserPromptSubmit', 60] }, 'closed'],
    ]],
    ['back and new, no pane, no work, the session of the factory runs: ended-early', [
      [{ row: { result: 'back' } }, 'ended-early'],
      [{ row: newConversation }, 'ended-early'],
      [{ row: unproven, event: ['SessionStart', 60] }, 'ended-early'],
      [{ row: { result: 'back' }, run: 'live' }, 'ended-early'],
    ]],
    ['back and new, no pane, work or no session of the factory: closed', [
      [{ row: idOnly, event: ['Stop', 60], finished: 60 }, 'closed'],
      [{ row: unproven, event: ['UserPromptSubmit', 60] }, 'closed'],
      [{ row: { result: 'back' }, event: ['SessionStart', 90], source: 'resume', finished: 60 }, 'closed'],
      [{ row: newConversation, event: ['UserPromptSubmit', 60] }, 'closed'],
      [{ row: { result: 'back' }, sessionRuns: false }, 'closed'],
      [{ row: unproven, sessionRuns: false }, 'closed'],
      [{ row: newConversation, sessionRuns: false }, 'closed'],
    ]],
    ['pending with a pane from before the run: closed', [
      [{ pane, row: { ...pending, launched_at: null } }, 'closed'],
      [{ pane, row: { ...pending, launched_at: BEFORE_THE_RUN }, command: 'reboot' }, 'closed'],
      [{ pane, row: { ...pending, launched_at: BEFORE_THE_RUN }, command: 'reboot', run: 'live' }, 'closed'],
    ]],
    ['other pending, pane, no new event: starting while the run is live, else unconfirmed', [
      [{ pane, row: pending, run: 'live' }, 'starting'],
      [{ pane, row: pending }, 'unconfirmed'],
      [{ pane, row: { ...pending, line: 'sent' } }, 'unconfirmed'],
      [{ pane, row: { ...pending, launched_at: BEFORE_THE_RUN } }, 'unconfirmed'],
      [{ pane, row: pending, event: ['Stop', 0] }, 'unconfirmed'],
    ]],
    ['other pending, pane, only SessionStart: the doubt, starting while the run is live, else closed', [
      [{ pane, row: { ...pending, line: 'sent' }, event: ['SessionStart', 60] }, 'unproven'],
      [{ pane, row: { ...pending, before: 'id-only' }, event: ['SessionStart', 60] }, 'id-only'],
      [{ pane, row: { ...pending, line: 'sent' }, event: ['SessionStart', 60], run: 'live' }, 'starting'],
      [{ pane, row: pending, event: ['SessionStart', 60] }, 'closed'],
      [{ pane, row: pending, event: ['SessionStart', 60], run: 'live' }, 'closed'],
    ]],
    ['not-back, pane: unconfirmed with no new event, then the doubt or closed', [
      [{ pane }, 'unconfirmed'],
      [{ pane, event: ['Stop', -60] }, 'unconfirmed'],
      [{ pane, row: { line: 'sent' }, event: ['UserPromptSubmit', 0] }, 'unconfirmed'],
      [{ pane, row: { line: 'sent' }, event: ['SessionStart', 60] }, 'unproven'],
      [{ pane, row: { line: 'sent' }, event: ['SessionStart', 60], run: 'live' }, 'unproven'],
      [{ pane, row: { before: 'id-only' }, event: ['SessionStart', 60] }, 'id-only'],
      [{ pane, event: ['SessionStart', 60] }, 'closed'],
    ]],
    ['no-id and new, pane: unconfirmed with no new event, then closed', [
      [{ pane, row: noId }, 'unconfirmed'],
      [{ pane, row: newConversation }, 'unconfirmed'],
      [{ pane, row: newConversation, event: ['Stop', -60] }, 'unconfirmed'],
      [{ pane, row: newConversation, event: ['SessionStart', 60] }, 'closed'],
      [{ pane, row: { ...noId, launched_at: null }, event: ['SessionStart', 60] }, 'closed'],
    ]],
    ['waits, pane, no work or a dialog: waits, and one look after SessionStart', [
      [{ pane, row: waits }, 'waits'],
      [{ pane, row: waits, event: ['Notification', 60] }, 'waits'],
      [{ pane, row: waits, event: ['SessionStart', 60] }, 'waits, or closed at the input box'],
      [{ pane, row: { ...waits, line: 'sent' }, event: ['SessionStart', 60] }, 'waits, or unproven at the input box'],
      [{ pane, row: { ...waits, before: 'id-only' }, event: ['SessionStart', 60] }, 'waits, or id-only at the input box'],
      [{ pane, row: { ...waits, session_id: null, before: 'unknown', event_at: null }, event: ['SessionStart', 60] }, 'waits, or closed at the input box'],
    ]],
    ['back, pane, no work: the doubt, else closed', [
      [{ pane, row: { result: 'back' } }, 'closed'],
      [{ pane, row: { result: 'back', before: 'unknown' } }, 'closed'],
      [{ pane, row: idOnly }, 'id-only'],
      [{ pane, row: { result: 'back', before: 'unknown', event_at: null } }, 'id-only'],
      [{ pane, row: unproven }, 'unproven'],
      [{ pane, row: { ...unproven, session_id: null } }, 'closed'],
      [{ pane, row: idOnly, event: ['SessionStart', 60] }, 'id-only'],
      [{ pane, row: unproven, event: ['SessionStart', 60] }, 'unproven'],
      [{ pane, row: unproven, event: ['UserPromptSubmit', 0] }, 'unproven'],
      [{ pane, row: unproven, event: ['SessionStart', 60], source: 'resume', finished: -60 }, 'unproven'],
    ]],
    ['pending, not-back, waits and back, pane, work: closed', [
      [{ pane, row: pending, event: ['UserPromptSubmit', 60] }, 'closed'],
      [{ pane, event: ['Stop', 60] }, 'closed'],
      [{ pane, row: waits, event: ['UserPromptSubmit', 60] }, 'closed'],
      [{ pane, row: idOnly, event: ['Stop', 60] }, 'closed'],
      [{ pane, row: unproven, event: ['UserPromptSubmit', 60] }, 'closed'],
      [{ pane, row: unproven, event: ['SessionStart', 60], source: 'compact' }, 'closed'],
      [{ pane, row: idOnly, event: ['SessionStart', 60], source: 'clear' }, 'closed'],
      [{ pane, row: unproven, event: ['SessionStart', 90], source: 'compact', finished: 60 }, 'closed'],
      [{ pane, row: waits, event: ['SessionStart', 90], source: 'resume', finished: 60 }, 'closed'],
    ]],
    ['a run that cannot be checked: the kinds of a run that ended', [
      [{ row: { ...pending, launched_at: null }, run: 'unchecked' }, 'not-back'],
      [{ row: pending, event: ['Stop', 60], run: 'unchecked' }, 'closed'],
      [{ row: { ...pending, launched_at: null }, command: 'reboot', event: ['Stop', 60], run: 'unchecked' }, 'not-back'],
      [{ pane, row: pending, run: 'unchecked' }, 'unconfirmed'],
      [{ pane, row: { ...pending, line: 'sent' }, event: ['SessionStart', 60], run: 'unchecked' }, 'unproven'],
    ]],
  ])('%s', (_rule, cases) => {
    expect(cases.map(([given]) => outcomeOf(given))).toEqual(cases.map(([, outcome]) => outcome));
  });

  it('any result with a stop mark, also a damaged one: closed', async () => {
    const home = '/home/me/factory';
    const deps = createFakeDeps();
    const rows = [row({ id: 'beta' }), row({ id: 'delta', ...waits })];
    const workers = new Map<string, SessionNow>([['beta', { paneId: null, line: null }], ['delta', { paneId: pane, line: null }]]);
    const open = async (): Promise<readonly string[]> =>
      (await openSessionsNow(deps, home, recordOf(rows), { coordinator: null, workers, sessionRuns: true }, 'ended')).map(({ id }) => id);
    expect(await open()).toEqual(['beta', 'delta']);

    deps.seedDir(workerPathsOf(home, 'beta').dir);
    expect((await writeStopMark(deps, home, 'beta')).ok).toBe(true);
    deps.seed(workerPathsOf(home, 'delta').stoppedFile, 'not a mark');

    expect(await open()).toEqual([]);
  });
});

describe('what counts as new', () => {
  const DAY = 86_400;

  it('keeps a row open when the session worked before the event that the row was decided from', () => {
    // The session worked yesterday. The launch of today failed before the pane, so the row has the launch time of yesterday.
    const given: Case = {
      row: { result: 'not-back', line: 'owed', launched_at: at(-DAY), event_at: at(-DAY + 600) },
      event: ['Stop', -DAY + 600], finished: -DAY + 600,
    };
    expect(outcomeOf(given)).toBe('not-back');
  });

  it.each<readonly [string, Case]>([
    ['with work after its launch', { row: { launched_at: at(-7200), event_at: at(-10800) }, event: ['Stop', -3600], finished: -3600 }],
    ['of a pending row that a later run copied', { row: { ...pending, launched_at: at(-7200), event_at: at(-10800) }, event: ['UserPromptSubmit', -3600] }],
  ])('keeps a row closed that a later run copied into its record %s', (_name, given) => {
    expect(outcomeOf(given)).toBe('closed');
  });

  it.each<readonly [string, number, string]>([
    ['an event after the start of the run', 60, 'closed'],
    ['an event before the start of the run', -60, 'no-id'],
  ])('takes the start of the run for a row with no launch and no event time: %s', (_name, seconds, outcome) => {
    expect(outcomeOf({ row: { ...noId, launched_at: null, event_at: null }, event: ['UserPromptSubmit', seconds] })).toBe(outcome);
  });
});

describe('rows that are not open', () => {
  it('names a session resumed from its id that keeps a line that a person held back', () => {
    const facts = {
      role: 'worker' as const, id: 'beta', stopped: false as const, conversation: { kind: 'id-only' as const, sessionId: SESSION },
      hold: { kind: 'hold' as const, hold: 'none' as const }, counts: { counts: unknownCounts, writtenAt: null },
    };
    const planned = planRecovery(facts, row({ result: 'back', line: 'off' }), { noContinue: false }).row;
    expect(planned.line).toBe('off');
    expect(linesOf({ pane: '%8', row: { ...planned, result: 'back', launched_at: LAUNCHED } })).toEqual([
      'beta: resumed from its id, and what it did before is not known. Look at %8.',
    ]);
  });

  it('a row of a worker with no record now', () => {
    expect(openSessionsOf(recordOf([row(), coordinator()]), { coordinator: null, workers: new Map(), sessionRuns: true }, 'ended')).toEqual([]);
  });
});

describe('the first warning', () => {
  const gone: SessionNow = { paneId: null, line: null };
  const warningsFor = (ids: readonly string[], run: RunState, command: RecoveryRecord['command']): readonly string[] => {
    const workers = new Map(ids.map((id) => [id, gone]));
    const open = openSessionsOf(recordOf(ids.map((id) => row({ id })), command), { coordinator: null, workers, sessionRuns: true }, run);
    return openSessionWarnings(open, { command, run, sessionRuns: true, coordinatorRemedy: REMEDY });
  };

  it.each<readonly [string, readonly string[], RunState, RecoveryRecord['command'], string]>([
    ['one open session', ['beta'], 'ended', 'start', 'The last start has 1 open session.'],
    ['two after a reboot', ['beta', 'delta'], 'ended', 'reboot', 'The last reboot has 2 open sessions.'],
    ['a live run', ['beta', 'delta'], 'live', 'start', 'The last start is still at work. It has 2 open sessions.'],
    ['a run that cannot be checked', ['beta'], 'unchecked', 'start', 'The last start has 1 open session. factory cannot check if that recovery still runs.'],
  ])('%s', (_name, ids, run, command, first) => {
    expect(warningsFor(ids, run, command)[0]).toBe(first);
  });

  it('adds nothing with no open row', () => {
    expect(warningsFor([], 'live', 'start')).toEqual([]);
  });

  it('names the coordinator first, then the workers in the order of their ids', () => {
    const workers = new Map([['delta', gone], ['beta', gone]]);
    const open = openSessionsOf(recordOf([row({ id: 'delta' }), row(), coordinator()]), { coordinator: gone, workers, sessionRuns: true }, 'ended');
    expect(open.map(({ id }) => id)).toEqual(['node', 'beta', 'delta']);
  });
});
