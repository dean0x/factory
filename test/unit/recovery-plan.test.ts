import { describe, expect, it } from 'vitest';
import { ok } from '../../src/core/result.js';
import { recoveryText, schemaIds, type HookEvent, type HookStartSource } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { readBackground, type BackgroundCounts, type BackgroundRead } from '../../src/workers/background.js';
import type { HoldRead } from '../../src/workers/hold.js';
import type { LastSeen } from '../../src/workers/last-seen.js';
import { planRecovery, type ConversationFacts, type SessionFacts } from '../../src/workers/recovery-plan.js';
import { claimRecoveryRun, type RecoveryRow } from '../../src/workers/recovery-record.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';

const HOME = '/h/node';
const SESSION = '0b9f3c1e-5d2a-4e7b-9c10-a1b2c3d4e5f6';
const OTHER = 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd';

/** The times of the cases, in their order. */
const LAUNCHED = '2030-01-01T09:00:00.000Z';
const FINISHED = '2030-01-01T10:00:00.000Z';
const WRITTEN = '2030-01-01T10:00:01.000Z';
const EVENT = '2030-01-01T10:05:00.000Z';
const NEXT = '2030-01-01T10:09:00.000Z';
const NEXT_WRITTEN = '2030-01-01T10:09:01.000Z';

const UNKNOWN: BackgroundCounts = { command: null, monitor: null, agent: null, wakeup: null, other: null };
const NONE: BackgroundCounts = { command: 0, monitor: 0, agent: 0, wakeup: 0, other: 0 };
const SOME: BackgroundCounts = { command: 2, monitor: 1, agent: 0, wakeup: 0, other: 0 };
const ONE_MONITOR: BackgroundCounts = { ...NONE, monitor: 1 };

interface LineChange {
  readonly event?: HookEvent | null;
  readonly at?: string | null;
  readonly finished?: string | null;
  readonly source?: HookStartSource | undefined;
  readonly sessionId?: string;
}

/** A line of a session that works on a prompt, after a turn that finished. */
const lineOf = ({ event = 'UserPromptSubmit', at = EVENT, finished = FINISHED, source, sessionId = SESSION }: LineChange = {}): LastSeen => ({
  schema: schemaIds.lastSeen,
  session_id: sessionId,
  event,
  event_at: event === null ? null : at,
  ...(source === undefined ? {} : { start_source: source }),
  ...(finished === null ? {} : { finished_at: finished }),
  context_pct: null,
  pct_at: null,
});

/** A turn that ended: the session waits for a prompt. */
const stoppedTurn: LineChange = { event: 'Stop', at: FINISHED };

const counted = (counts: BackgroundCounts, writtenAt: string | null = WRITTEN): BackgroundRead => ({ counts, writtenAt });
const NO_FILE: BackgroundRead = { counts: UNKNOWN, writtenAt: null };

interface FactsChange {
  readonly line?: LineChange;
  readonly conversation?: ConversationFacts;
  readonly hold?: HoldRead;
  readonly counts?: BackgroundRead;
}

const factsOf = ({ line = {}, conversation, hold, counts = counted(SOME) }: FactsChange = {}): SessionFacts => {
  const seen = lineOf(line);
  return {
    role: 'worker',
    id: 'alpha',
    stopped: false,
    conversation: conversation ?? { kind: 'line', sessionId: seen.session_id, line: seen },
    hold: hold ?? { kind: 'hold', hold: 'none' },
    counts,
  };
};

const STOPPED: SessionFacts = { role: 'worker', id: 'alpha', stopped: true };

/** The row of a session that gets nothing and of which nothing is known. */
const BLANK: RecoveryRow = {
  role: 'worker', id: 'alpha', session_id: null, unused_id: null, before: 'unknown', event_at: null, finished_at: null,
  lost: UNKNOWN, line: 'none', launched_at: null, result: 'pending',
};

/** The row of a session that works on a prompt, with the counts of its last turn. */
const BUSY: RecoveryRow = { ...BLANK, session_id: SESSION, before: 'busy', event_at: EVENT, finished_at: FINISHED, lost: SOME, line: 'owed' };

const row = (change: Partial<RecoveryRow> = {}): RecoveryRow => ({ ...BUSY, ...change });

const plan = (facts: SessionFacts, earlier?: RecoveryRow, noContinue = false) => planRecovery(facts, earlier, { noContinue });

interface Case {
  readonly name: string;
  readonly facts: SessionFacts;
  readonly row: RecoveryRow;
  readonly reason: string;
  readonly warnings?: readonly string[];
}

const COMPACT = 'The worker alpha was in a compact when it stopped, so it gets no line. Look at its session.';

const CASES: readonly Case[] = [
  { name: 'a busy session', facts: factsOf(), row: row(), reason: 'busy' },
  {
    name: 'a busy session with counts that are not known',
    facts: factsOf({ counts: NO_FILE }),
    row: row({ lost: UNKNOWN }),
    reason: 'busy',
  },
  {
    name: 'a session that ran a tool',
    facts: factsOf({ line: { event: 'PreToolUse' } }),
    row: row(),
    reason: 'busy',
  },
  {
    name: 'a session that started a compact',
    facts: factsOf({ line: { event: 'PreCompact' } }),
    row: row({ before: 'unknown', line: 'none' }),
    reason: 'in-compact',
    warnings: [COMPACT],
  },
  {
    name: 'a session that started again from a compact',
    facts: factsOf({ line: { event: 'SessionStart', source: 'compact' } }),
    row: row({ before: 'unknown', line: 'none' }),
    reason: 'in-compact',
    warnings: [COMPACT],
  },
  {
    name: 'a session that waits at a dialog',
    facts: factsOf({ line: { event: 'Notification' } }),
    row: row({ before: 'waits', line: 'none' }),
    reason: 'waits',
  },
  {
    name: 'an idle session with nothing lost',
    facts: factsOf({ line: stoppedTurn, counts: counted(NONE) }),
    row: row({ before: 'prompt', event_at: FINISHED, lost: NONE, line: 'none' }),
    reason: 'nothing-lost',
  },
  {
    name: 'an idle session with lost work',
    facts: factsOf({ line: stoppedTurn, counts: counted(ONE_MONITOR) }),
    row: row({ before: 'prompt', event_at: FINISHED, lost: ONE_MONITOR }),
    reason: 'lost',
  },
  {
    name: 'an idle session with counts that are not known',
    facts: factsOf({ line: stoppedTurn, counts: NO_FILE }),
    row: row({ before: 'prompt', event_at: FINISHED, lost: UNKNOWN, line: 'none' }),
    reason: 'nothing-lost',
  },
  {
    name: 'counts that are older than the last finished turn',
    facts: factsOf({ line: stoppedTurn, counts: counted(SOME, '2030-01-01T09:59:59.999Z') }),
    row: row({ before: 'prompt', event_at: FINISHED, lost: UNKNOWN, line: 'none' }),
    reason: 'nothing-lost',
  },
  {
    name: 'counts that were written at the time of the finish',
    facts: factsOf({ line: stoppedTurn, counts: counted(SOME, FINISHED) }),
    row: row({ before: 'prompt', event_at: FINISHED }),
    reason: 'lost',
  },
  {
    name: 'counts of a session that never finished a turn',
    facts: factsOf({ line: { finished: null } }),
    row: row({ finished_at: null, lost: UNKNOWN }),
    reason: 'busy',
  },
  {
    name: 'a session that started again after its work ended',
    facts: factsOf({ line: { event: 'SessionStart', source: 'resume' } }),
    row: row({ before: 'prompt', lost: NONE, line: 'none' }),
    reason: 'nothing-lost',
  },
  {
    name: 'a session start with no source, which proves no end of the work',
    facts: factsOf({ line: { event: 'SessionStart' } }),
    row: row({ before: 'prompt' }),
    reason: 'lost',
  },
  {
    name: 'a line with no event',
    facts: factsOf({ line: { event: null, finished: null } }),
    row: row({ before: 'unknown', event_at: null, finished_at: null, lost: UNKNOWN, line: 'none' }),
    reason: 'unknown',
  },
  {
    name: 'a parked worker that is busy',
    facts: factsOf({ hold: { kind: 'hold', hold: 'parked' } }),
    row: row({ line: 'none' }),
    reason: 'held',
  },
  {
    name: 'a worker on hold that lost work',
    facts: factsOf({ line: stoppedTurn, hold: { kind: 'hold', hold: 'on-hold' } }),
    row: row({ before: 'prompt', event_at: FINISHED, line: 'none' }),
    reason: 'held',
  },
  {
    name: 'a worker whose hold file can not be used',
    facts: factsOf({ hold: { kind: 'fault', reason: 'the hold file holds no hold word' } }),
    row: row({ line: 'none' }),
    reason: 'hold-fault',
    warnings: ['The worker alpha gets no line, because its hold word is not known: the hold file holds no hold word.'],
  },
  {
    name: 'a parked worker that waits at a dialog',
    facts: factsOf({ line: { event: 'Notification' }, hold: { kind: 'hold', hold: 'parked' } }),
    row: row({ before: 'waits', line: 'none' }),
    reason: 'waits',
  },
  {
    name: 'a parked worker that was in a compact',
    facts: factsOf({ line: { event: 'PreCompact' }, hold: { kind: 'hold', hold: 'parked' } }),
    row: row({ before: 'unknown', line: 'none' }),
    reason: 'held',
  },
  { name: 'a stopped worker', facts: STOPPED, row: { ...BLANK, result: 'stopped' }, reason: 'stopped' },
  {
    name: 'a session that resumes by its id only',
    facts: factsOf({ conversation: { kind: 'id-only', sessionId: SESSION }, hold: { kind: 'hold', hold: 'parked' } }),
    row: { ...BLANK, session_id: SESSION, before: 'id-only' },
    reason: 'id-only',
  },
  {
    name: 'a session that gets a new conversation',
    facts: factsOf({ conversation: { kind: 'new', unusedId: null } }),
    row: BLANK,
    reason: 'new',
  },
  {
    name: 'a new conversation that leaves an id unused',
    facts: factsOf({ conversation: { kind: 'new', unusedId: OTHER } }),
    row: { ...BLANK, unused_id: OTHER },
    reason: 'new',
  },
  {
    name: 'a worker with no usable id',
    facts: factsOf({ conversation: { kind: 'no-id', unusedId: OTHER } }),
    row: { ...BLANK, unused_id: OTHER, result: 'no-id' },
    reason: 'no-id',
  },
];

/** The record refuses a row that breaks its rules, so a claim of the rows proves that each one holds them. */
const claimOf = async (planned: RecoveryRow, deps: FakeDeps = recordDeps()) => {
  const claim = await claimRecoveryRun(deps, HOME, { command: 'start', sessionRuns: false, rows: () => [planned] });
  if (!claim.ok || claim.value.kind !== 'claimed') throw new Error(claim.ok ? 'not claimed' : claim.error.message);
  return claim.value.record.rows;
};

/** A node whose process has a start time, so it can claim the record. */
const recordDeps = (): FakeDeps => {
  const deps = createFakeDeps({ os: 'darwin', run: () => ok({ exitCode: 0, stdout: 'Sun Nov 22 12:00:00 2026', stderr: '' }) });
  deps.seedDir(layoutOf(HOME).stateDir);
  return deps;
};

describe('what a recovery does for one session', () => {
  it.each(CASES)('decides for $name', ({ facts, row: expected, reason, warnings = [] }) => {
    expect(plan(facts)).toEqual({ row: expected, reason, warnings });
  });

  it.each(CASES)('gives a row that the record takes for $name', async ({ facts }) => {
    const planned = plan(facts).row;
    expect(await claimOf(planned)).toEqual([planned]);
  });

  it.each([
    ['a busy session', factsOf(), 'off', 'busy'],
    ['an idle session with lost work', factsOf({ line: stoppedTurn }), 'off', 'lost'],
    ['an idle session with nothing lost', factsOf({ line: stoppedTurn, counts: counted(NONE) }), 'none', 'nothing-lost'],
    ['a parked worker', factsOf({ hold: { kind: 'hold', hold: 'parked' } }), 'none', 'held'],
  ])('sends no line with the flag for %s', (_name, facts, line, reason) => {
    const planned = plan(facts, undefined, true);
    expect([planned.row.line, planned.reason]).toEqual([line, reason]);
  });
});

describe('the row of the earlier record', () => {
  const owed = row({ lost: ONE_MONITOR });
  const sent = row({ line: 'sent', launched_at: LAUNCHED });
  const off = row({ line: 'off', launched_at: LAUNCHED });

  it('keeps a line owed, with its old counts, while the session and its last event are the same', () => {
    const earlier = row({ before: 'prompt', event_at: FINISHED, lost: ONE_MONITOR, launched_at: WRITTEN });
    const planned = plan(factsOf({ line: stoppedTurn, counts: NO_FILE }), earlier);
    expect([planned.row, planned.reason]).toEqual([earlier, 'lost']);
  });

  it('keeps no line owed for a worker that is parked now, or with the flag', () => {
    expect(plan(factsOf({ hold: { kind: 'hold', hold: 'parked' } }), owed).row.line).toBe('none');
    expect(plan(factsOf(), owed, true).row.line).toBe('off');
  });

  it.each([
    ['a new event', factsOf({ line: { event: 'Stop', at: NEXT, finished: NEXT }, counts: counted(NONE, NEXT_WRITTEN) }), 'none'],
    ['a new session', factsOf({ line: { sessionId: OTHER, finished: null }, counts: NO_FILE }), 'owed'],
  ])('decides an owed line again for %s', (_name, facts, line) => {
    const planned = plan(facts, owed).row;
    expect(planned.line).toBe(line);
    expect(planned.lost).not.toEqual(ONE_MONITOR);
  });

  it.each([['sent', sent], ['off', off]])('keeps the word %s while the last event is the same, so one event never gives two lines', (word, earlier) => {
    expect(plan(factsOf(), earlier).row).toMatchObject({ line: word, launched_at: LAUNCHED });
  });

  it.each([['sent', sent], ['off', off]])('gives a busy session a new line after %s when its last event changed', (_word, earlier) => {
    expect(plan(factsOf({ line: { at: NEXT } }), earlier).row.line).toBe('owed');
  });

  it.each([['sent', FINISHED], ['off', NEXT]] as const)('keeps the word %s for lost work of a turn that is settled', (word, eventAt) => {
    const facts = factsOf({ line: { event: 'SessionStart', at: NEXT } });
    const planned = plan(facts, row({ line: word, before: 'prompt', event_at: FINISHED }));
    expect(planned.row).toMatchObject({ line: word, event_at: eventAt, finished_at: FINISHED });
  });

  it('gives lost work a new line after a sent line when a later turn finished', () => {
    const facts = factsOf({ line: { event: 'Stop', at: NEXT, finished: NEXT }, counts: counted(ONE_MONITOR, NEXT_WRITTEN) });
    expect(plan(facts, sent).row).toMatchObject({ line: 'owed', lost: ONE_MONITOR, finished_at: NEXT });
  });

  it.each([
    ['before', '2030-01-01T10:00:02.000Z'],
    ['at the time of', WRITTEN],
  ])('takes counts that were written %s the launch of the earlier row as not known', (_name, launched) => {
    const facts = factsOf({ line: stoppedTurn });
    expect(plan(facts, row({ line: 'none', launched_at: launched })).row).toMatchObject({ lost: UNKNOWN, line: 'none' });
  });

  it('takes counts that were written after the launch of the earlier row', () => {
    const facts = factsOf({ line: stoppedTurn });
    expect(plan(facts, row({ line: 'none', launched_at: LAUNCHED })).row).toMatchObject({ lost: SOME, line: 'owed' });
  });

  it('keeps the sent line of a worker that is stopped now', () => {
    expect(plan(STOPPED, sent).row).toEqual({ ...sent, result: 'stopped' });
  });

  it('drops the owed line of a worker that is stopped now', () => {
    expect(plan(STOPPED, owed).row).toEqual({ ...owed, line: 'none', result: 'stopped' });
  });

  it.each([
    ['no usable id', { kind: 'no-id', unusedId: SESSION } as const],
    ['a pointer that can not be read', { kind: 'no-id', unusedId: null } as const],
    ['a new conversation', { kind: 'new', unusedId: SESSION } as const],
  ])('sends no second line for an event after a run with %s', async (_name, conversation) => {
    const between = plan(factsOf({ conversation }), sent).row;
    expect(between).toMatchObject({ session_id: null, unused_id: SESSION, event_at: EVENT, finished_at: FINISHED, line: 'none' });
    expect(await claimOf(between)).toEqual([between]);
    expect(plan(factsOf(), between).row.line).toBe('off');
    expect(plan(factsOf({ line: { at: NEXT } }), between).row.line).toBe('owed');
  });

  it('keeps nothing of a sent line for the conversation of another id', () => {
    const between = plan(factsOf({ conversation: { kind: 'no-id', unusedId: OTHER } }), sent).row;
    expect(between).toMatchObject({ unused_id: OTHER, event_at: null, finished_at: null });
  });

  it('keeps the launch time of the earlier row, so later counts are still checked against it', () => {
    expect(plan(factsOf(), sent).row.launched_at).toBe(LAUNCHED);
  });
});

describe('a sent line and then only a start of the session', () => {
  const HELD: HoldRead = { kind: 'hold', hold: 'parked' };
  const BROKEN: HoldRead = { kind: 'fault', reason: 'the file can not be read' };
  const sent = (change: Partial<RecoveryRow> = {}): RecoveryRow => row({ line: 'sent', launched_at: LAUNCHED, ...change });
  const busy = sent();
  const lost = sent({ before: 'prompt', event_at: FINISHED });
  const idOnly = sent({ before: 'id-only', lost: UNKNOWN });
  const started = (change: LineChange = {}, hold?: HoldRead): SessionFacts =>
    factsOf({ line: { event: 'SessionStart', source: 'resume', at: NEXT, ...change }, ...(hold === undefined ? {} : { hold }) });

  it.each([
    ['a busy session', busy, started(), 'busy'],
    ['a session with lost work', lost, started(), 'lost'],
    ['a session of which only the id was known', idOnly, started(), 'unknown'],
    ['a session with lost work and no known count', sent({ before: 'prompt', lost: UNKNOWN }), started(), 'unknown'],
    ['a session with a hold word', busy, started({}, HELD), 'held'],
    ['a session with a hold that can not be read', busy, started({}, BROKEN), 'hold-fault'],
    ['a start with no source', busy, started({ source: undefined }), 'busy'],
    ['a start of the program', busy, started({ source: 'startup' }), 'busy'],
    ['a line that has no finish time', busy, started({ finished: null }), 'busy'],
  ])('keeps the facts of the sent line for %s', (_name, earlier, facts, reason) => {
    const planned = plan(facts, earlier);
    expect([planned.row, planned.reason]).toEqual([earlier, reason]);
  });

  it.each([['busy', busy], ['lost work', lost]])('keeps the facts of a sent line for %s over two restarts', async (_name, earlier) => {
    const first = plan(started(), earlier).row;
    expect(await claimOf(first)).toEqual([first]);
    expect(plan(started({ at: '2030-01-01T10:20:00.000Z' }), first).row).toEqual(earlier);
  });

  it.each([
    ['busy', busy, factsOf(), 'busy'],
    ['lost work', lost, factsOf({ line: stoppedTurn }), 'lost'],
  ])('keeps the facts of a sent line for %s when its launch wrote no event, over two restarts', async (_name, row, facts, reason) => {
    // The launch with the line came after the last event, so the counts are older than that launch.
    const earlier: RecoveryRow = { ...row, launched_at: NEXT };
    const first = plan(facts, earlier);
    expect([first.row, first.reason]).toEqual([earlier, reason]);
    expect(await claimOf(first.row)).toEqual([first.row]);
    expect(plan(facts, first.row).row).toEqual(earlier);
  });

  it.each([
    ['a turn that finished later', busy, started({ finished: NEXT }), 'prompt', 'none'],
    ['a start after a clear', busy, started({ source: 'clear' }), 'prompt', 'none'],
    ['a start after a compact', busy, started({ source: 'compact' }), 'unknown', 'none'],
    ['a line that was owed and not sent', row({ launched_at: LAUNCHED }), started(), 'prompt', 'none'],
    ['the row of another conversation', sent({ session_id: OTHER }), started(), 'prompt', 'none'],
  ])('decides again for %s', (_name, earlier, facts, before, line) => {
    expect(plan(facts, earlier).row).toMatchObject({ before, line, event_at: NEXT });
  });
});

describe('the words of the line', () => {
  const FILE = `${layoutOf(HOME).backgroundDir}/alpha.json`;
  const EXTRA = 'approve each request';

  const fileText = (counts: unknown, change: Record<string, unknown> = {}): string =>
    `${JSON.stringify({ schema: schemaIds.background, session_id: SESSION, written_at: WRITTEN, counts, ...change })}\n`;

  const lineFor = async (text: string): Promise<string> => {
    const deps = createFakeDeps();
    deps.seed(FILE, text);
    const counts = await readBackground(deps, HOME, 'alpha', SESSION);
    return recoveryText.continueLine(plan(factsOf({ counts })).row.lost);
  };

  it.each([
    ['an extra key in the file', fileText(SOME, { note: EXTRA })],
    ['an extra kind', fileText({ ...SOME, [EXTRA]: 1 })],
    ['a count that is text', fileText({ ...SOME, command: EXTRA })],
  ])('does not change with %s of the background counts', async (_name, text) => {
    const line = await lineFor(text);
    expect(line).toBe(await lineFor('not a file of counts'));
    expect(line).toContain('Background work can have ended.');
    expect(line).not.toContain(EXTRA);
  });

  it('sends none for a record with extra text, which is damaged', async () => {
    const deps = recordDeps();
    const record = {
      schema: schemaIds.recoveryRun, command: 'start', started_at_ms: 1, state: 'done', runner: { pid: 7, start_ms: 1 },
      rows: [{ ...row(), note: EXTRA }],
    };
    deps.seed(layoutOf(HOME).recoveryRunFile, `${JSON.stringify(record)}\n`);
    // The planner gets no earlier row from a damaged record, and the claim takes the owed line back.
    expect(await claimOf(plan(factsOf()).row, deps)).toEqual([row({ line: 'off' })]);
    expect(deps.warned.join('\n')).not.toContain(EXTRA);
  });
});
