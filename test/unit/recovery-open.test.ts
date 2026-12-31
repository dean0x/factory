import { describe, expect, it } from 'vitest';
import { schemaIds, type HookEvent, type HookStartSource } from '../../src/names.js';
import { unknownCounts } from '../../src/workers/background.js';
import type { LastSeen } from '../../src/workers/last-seen.js';
import { openSessionsOf, openSessionWarnings, type RunState, type SessionNow } from '../../src/workers/recovery-open.js';
import { planRecovery } from '../../src/workers/recovery-plan.js';
import type { RecoveryRecord, RecoveryRow } from '../../src/workers/recovery-record.js';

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

/** The warnings about one worker row, without the first warning. */
const linesOf = (given: Case): readonly string[] => {
  const run = given.run ?? 'ended';
  const command = given.command ?? 'start';
  const sessionRuns = given.sessionRuns ?? true;
  const now = { coordinator: null, workers: new Map([['beta', nowOf(given)]]), sessionRuns };
  const open = openSessionsOf(recordOf([row(given.row)], command), now, run);
  return openSessionWarnings(open, { command, run, sessionRuns, coordinatorRemedy: REMEDY }).slice(1);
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
    ['a row that waited and lost its pane', { row: { result: 'waits' } }, 'beta: not back. Run "factory start" to try again.'],
    ['a pending row of a run that ended', { row: { result: 'pending', launched_at: null } }, 'beta: not back. Run "factory start" to try again.'],
    ['a pending row that the live run did not launch', { row: { result: 'pending', launched_at: BEFORE_THE_RUN }, run: 'live' }, 'beta: not started yet.'],
    ['a pending row with no launch yet', { row: { result: 'pending', launched_at: null }, run: 'live' }, 'beta: not started yet.'],
    ['a launch of the live run that lost its pane', { row: { result: 'pending' }, run: 'live' }, 'beta: not back.'],
    ['a failed launch in a live run', { run: 'live' }, 'beta: not back.'],
    ['a run that cannot be checked, with a session', { row: { result: 'pending' }, run: 'unchecked' }, 'beta: not back. Start it with "factory worker resume beta".'],
    ['a run that cannot be checked, with no session', { run: 'unchecked', sessionRuns: false }, 'beta: not back. Run "factory start" to try again.'],
    ['a launch of the live run with a pane', { row: { result: 'pending' }, pane: '%8', run: 'live' }, 'beta: started in %8, not confirmed yet.'],
    ['a pending row of a run that ended, with a pane', { row: { result: 'pending' }, pane: '%8' }, 'beta: not confirmed, but its pane %8 runs. Look at it there.'],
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
    ['a session that only started and lost its pane', { row: unproven, event: ['SessionStart', 60] }, 'beta: not back. Start it with "factory worker resume beta".'],
    ['a new conversation that lost its pane before it worked', { row: newConversation }, 'beta: not back. Start it with "factory worker resume beta".'],
    ['a launch of the live run that was back and lost its pane', { row: { result: 'back' }, run: 'live' }, 'beta: not back.'],
    [
      'a launch that was back and lost its pane, in a run that cannot be checked', { row: { result: 'back' }, run: 'unchecked' },
      'beta: not back. Start it with "factory worker resume beta".',
    ],
    ['a new conversation with a pane and no event', { row: newConversation, pane: '%8' }, 'beta: not confirmed, but its pane %8 runs. Look at it there.'],
    [
      'a new conversation with an event from before its launch', { row: newConversation, pane: '%8', event: ['Stop', -60] },
      'beta: not confirmed, but its pane %8 runs. Look at it there.',
    ],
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

describe('what closes a row with a live pane', () => {
  const pane = '%8';

  it.each<readonly [string, Case]>([
    ['the SessionStart of a slow session', { event: ['SessionStart', 60] }],
    ['the SessionStart of a new conversation', { row: newConversation, event: ['SessionStart', 60] }],
    ['a later prompt of a pending row', { row: { result: 'pending' }, event: ['UserPromptSubmit', 60] }],
    ['a later prompt after a question', { row: { result: 'waits' }, event: ['UserPromptSubmit', 60] }],
    ['a later turn end of a session resumed from its id', { row: idOnly, event: ['Stop', 60] }],
    ['a later prompt after a line with no proof', { row: unproven, event: ['UserPromptSubmit', 60] }],
    ['an event after a launch by hand of a row with no launch', { row: { result: 'no-id', session_id: null, launched_at: null }, event: ['SessionStart', 60] }],
    ['a turn that finished, then a compact', { row: unproven, event: ['SessionStart', 90], source: 'compact', finished: 60 }],
    ['a turn that finished after a question, then a restart of the program', { row: { result: 'waits' }, event: ['SessionStart', 90], source: 'resume', finished: 60 }],
    ['the SessionStart of a compact', { row: unproven, event: ['SessionStart', 60], source: 'compact' }],
    ['the SessionStart of a clear', { row: idOnly, event: ['SessionStart', 60], source: 'clear' }],
  ])('closes with %s', (_name, given) => {
    expect(linesOf({ pane, ...given })).toEqual([]);
  });

  it.each<readonly [string, Case]>([
    ['the SessionStart after a question', { row: { result: 'waits' }, event: ['SessionStart', 60] }],
    ['a Notification, which says that a dialog waits', { row: { result: 'waits' }, event: ['Notification', 60] }],
    ['the SessionStart of a session resumed from its id', { row: idOnly, event: ['SessionStart', 60] }],
    ['the SessionStart after a line with no proof', { row: unproven, event: ['SessionStart', 60] }],
    ['an event before the launch of a failed row', { event: ['Stop', -60] }],
    ['an event before the launch of a pending row', { row: { result: 'pending' }, event: ['Stop', 0] }],
    ['an event before the launch of a row with a line', { row: unproven, event: ['UserPromptSubmit', 0] }],
    ['the SessionStart of a resume', { row: unproven, event: ['SessionStart', 60], source: 'resume' }],
    ['a turn that finished before the launch', { row: unproven, event: ['SessionStart', 60], source: 'resume', finished: -60 }],
  ])('stays open with %s', (_name, given) => {
    expect(linesOf({ pane, ...given })).toHaveLength(1);
  });

  it.each<readonly [string, Case]>([
    ['with no launch in the record', { row: { result: 'pending', launched_at: null } }],
    ['of a reboot that did not stop it', { row: { result: 'pending', launched_at: BEFORE_THE_RUN }, command: 'reboot' }],
    ['of a live reboot before its stops', { row: { result: 'pending', launched_at: BEFORE_THE_RUN }, command: 'reboot', run: 'live' }],
  ])('a pending row is not open for a pane from before the run %s', (_name, given) => {
    expect(linesOf({ pane, ...given })).toEqual([]);
  });

  it('a pending row that a later start took over stays open while no event follows its launch', () => {
    expect(linesOf({ pane, row: { result: 'pending', launched_at: BEFORE_THE_RUN } })).toEqual([
      'beta: not confirmed, but its pane %8 runs. Look at it there.',
    ]);
  });
});

describe('rows that are not open', () => {
  it.each<readonly [string, Case]>([
    ['back with no line', { row: { result: 'back' }, pane: '%8' }],
    ['back after a compact', { row: { result: 'back', before: 'unknown' }, pane: '%8' }],
    ['stopped', { row: { result: 'stopped' }, pane: '%8' }],
    ['back, worked and then lost its pane', { row: idOnly, event: ['Stop', 60], finished: 60 }],
    ['back, got a later prompt and then lost its pane', { row: unproven, event: ['UserPromptSubmit', 60] }],
    ['back, worked, started again and then lost its pane', { row: { result: 'back' }, event: ['SessionStart', 90], source: 'resume', finished: 60 }],
    ['new, got a prompt and then lost its pane', { row: newConversation, event: ['UserPromptSubmit', 60] }],
    ['stopped with no pane', { row: { result: 'stopped' } }],
    ['back and lost its pane with the session', { row: { result: 'back' }, sessionRuns: false }],
    ['back with a line with no proof, and lost its pane with the session', { row: unproven, sessionRuns: false }],
    ['new and lost its pane with the session', { row: newConversation, sessionRuns: false }],
  ])('%s', (_name, given) => {
    expect(linesOf(given)).toEqual([]);
  });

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
