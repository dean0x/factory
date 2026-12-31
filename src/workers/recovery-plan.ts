import { asSentence } from '../cli/errors.js';
import { backgroundCounts, capitalize, compactStartSource, lastSeen, roles, workerHold, type HookEvent } from '../names.js';
import { unknownCounts, type BackgroundCounts, type BackgroundRead } from './background.js';
import { ownerName } from './conversation.js';
import type { HoldRead } from './hold.js';
import { isLaunchStart, lastFinishOf, promptStateOf, type LastSeen } from './last-seen.js';
import type { RecoveryOwner, RecoveryRow } from './recovery-record.js';

/**
 * What a recovery does for one session (design 4.11): the row of the new record, from the facts of the session and its row of the
 * earlier record. It reads and writes nothing. `start` and `reboot` share it, for a worker and for the coordinator.
 *
 * A session gets a line when it was in the middle of work, or when its restart ends background work. The first of these decides:
 * a stop mark, a conversation that has no line, a dialog, a hold word, and a state that is not known each give no line. A line
 * that was sent, or held back by a person, is kept in the row, so one event of a session never gives two lines. That also holds
 * for a row with no conversation: its `unused_id` and `event_at` name the event whose line is settled.
 *
 * A session with no event after a sent line, or with only a start after it, gives no proof that the line arrived. Its row then
 * keeps the facts of the run that sent the line, so no later run takes the session as idle.
 */

/** What the run knows of the conversation of a session. */
export type ConversationFacts =
  /** The last-seen line of the session gives the conversation to resume. */
  | { readonly kind: 'line'; readonly sessionId: string; readonly line: LastSeen }
  /** The line is lost, and the pointer alone gives the conversation. */
  | { readonly kind: 'id-only'; readonly sessionId: string }
  /** A new conversation starts (`new`), or nothing starts (`no-id`). `unusedId` is the id of the pointer that is not used. */
  | { readonly kind: 'new' | 'no-id'; readonly unusedId: string | null };

/** The facts of one session. A session that a stop mark holds has no other fact, because nothing else of it is read. */
export type SessionFacts = RecoveryOwner &
  (
    | { readonly stopped: true }
    | {
        readonly stopped: false;
        readonly conversation: ConversationFacts;
        readonly hold: HoldRead;
        readonly counts: BackgroundRead;
      }
  );

/** Why a session gets a line (`busy`, `lost`) or none. */
export type RecoveryReason =
  | 'stopped' | 'no-id' | 'new' | 'id-only' | 'waits' | 'held' | 'hold-fault' | 'in-compact' | 'unknown' | 'busy' | 'lost' | 'nothing-lost';

export interface RecoveryPlan {
  readonly row: RecoveryRow;
  readonly reason: RecoveryReason;
  /** The lines that the run prints about the decision. */
  readonly warnings: readonly string[];
}

const keys = lastSeen.keys;
const { command, monitor, agent, wakeup, other } = backgroundCounts.kinds;
const NOTHING_LOST: BackgroundCounts = { [command]: 0, [monitor]: 0, [agent]: 0, [wakeup]: 0, [other]: 0 };

const startEvent: HookEvent = 'SessionStart';
const compactEvent: HookEvent = 'PreCompact';

/** What an earlier run settled about a conversation: the event whose line no later run sends again. */
interface Settled {
  readonly eventAt: string;
  readonly finishedAt: string | null;
  readonly word: 'sent' | 'off';
}

/** A null id is a conversation that is not known: the settled line of the earlier row is then kept, whatever its id. */
const settledOf = (earlier: RecoveryRow | undefined, sessionId: string | null): Settled | null => {
  if (earlier === undefined || earlier.event_at === null) return null;
  const { event_at: eventAt, finished_at: finishedAt, line } = earlier;
  if (earlier.session_id !== null) {
    const sameConversation = sessionId === null || earlier.session_id === sessionId;
    return sameConversation && (line === 'sent' || line === 'off') ? { eventAt, finishedAt, word: line } : null;
  }
  // A row with no conversation has an event time only for a line that was settled before it, and nothing shows if it was sent.
  return sessionId === null || earlier.unused_id === sessionId ? { eventAt, finishedAt, word: 'off' } : null;
};

/** A row that holds no fact of the session. It keeps the time of the newest launch that the record knows. */
const blankRow = ({ role, id }: RecoveryOwner, earlier: RecoveryRow | undefined): RecoveryRow => ({
  role, id, session_id: null, unused_id: null, before: 'unknown', event_at: null, finished_at: null, lost: unknownCounts,
  line: 'none', launched_at: earlier?.launched_at ?? null, result: 'pending',
});

/** A stopped session gets no line. The rest of its row stays, so a sent line is not forgotten. */
const stoppedRow = (owner: RecoveryOwner, earlier: RecoveryRow | undefined): RecoveryRow =>
  earlier === undefined
    ? { ...blankRow(owner, earlier), result: 'stopped' }
    : { ...earlier, ...owner, line: earlier.line === 'owed' ? 'none' : earlier.line, result: 'stopped' };

const noConversationRow = (
  owner: RecoveryOwner,
  { kind, unusedId }: Extract<ConversationFacts, { kind: 'new' | 'no-id' }>,
  earlier: RecoveryRow | undefined,
): RecoveryRow => {
  const kept = settledOf(earlier, unusedId);
  return {
    ...blankRow(owner, earlier),
    unused_id: unusedId ?? (kept === null ? null : earlier?.unused_id ?? earlier?.session_id ?? null),
    ...(kept === null ? {} : { event_at: kept.eventAt, finished_at: kept.finishedAt }),
    result: kind === 'no-id' ? 'no-id' : 'pending',
  };
};

const idOnlyRow = (owner: RecoveryOwner, sessionId: string, earlier: RecoveryRow | undefined): RecoveryRow => {
  const kept = settledOf(earlier, sessionId);
  return {
    ...blankRow(owner, earlier),
    session_id: sessionId,
    before: 'id-only',
    ...(kept === null ? {} : { event_at: kept.eventAt, finished_at: kept.finishedAt, line: kept.word }),
  };
};

/** A session in a compact: nothing shows if it was idle before the compact. */
const inCompact = (line: LastSeen): boolean =>
  line[keys.event] === compactEvent || (line[keys.event] === startEvent && line[keys.startSource] === compactStartSource);

/**
 * The background work that this restart ends. A session that started again, not from a compact, ended its work before that start.
 * Else the counts hold only when they were written at or after the last finished turn, and after the newest launch of the record:
 * older counts are of an earlier run of the session.
 */
const lostOf = (line: LastSeen, { counts, writtenAt }: BackgroundRead, launchedAt: string | null): BackgroundCounts => {
  const source = line[keys.startSource];
  if (line[keys.event] === startEvent && source !== undefined && source !== compactStartSource) return NOTHING_LOST;
  const finishedAt = lastFinishOf(line);
  const current = writtenAt !== null && finishedAt !== null && Date.parse(writtenAt) >= Date.parse(finishedAt) &&
    (launchedAt === null || Date.parse(writtenAt) > Date.parse(launchedAt));
  return current ? counts : unknownCounts;
};

const reasonOf = (row: Pick<RecoveryRow, 'before' | 'lost'>, compact: boolean, hold: HoldRead): RecoveryReason => {
  if (row.before === 'waits') return 'waits';
  if (hold.kind === 'fault') return 'hold-fault';
  if (hold.hold !== workerHold.none) return 'held';
  if (compact) return 'in-compact';
  if (row.before === 'unknown') return 'unknown';
  if (row.before === 'busy') return 'busy';
  return Object.values(row.lost).some((count) => (count ?? 0) > 0) ? 'lost' : 'nothing-lost';
};

/**
 * The reason for a session with no proof of a sent line: what the earlier row says that it did, but a hold of now wins.
 * When that row names no busy session and no lost work, the state is not known.
 */
const sentReasonOf = ({ before, lost }: RecoveryRow, hold: HoldRead): RecoveryReason => {
  const reason = reasonOf({ before: before === 'busy' || before === 'prompt' ? before : 'unknown', lost }, false, hold);
  return reason === 'nothing-lost' ? 'unknown' : reason;
};

const warningsOf = ({ role, id }: RecoveryOwner, reason: RecoveryReason, hold: HoldRead): readonly string[] => {
  const who = capitalize(ownerName(role === roles.coordinator ? null : id));
  if (reason === 'in-compact') return [`${who} was in a compact when it stopped, so it gets no line. Look at its session.`];
  if (reason !== 'hold-fault' || hold.kind !== 'fault') return [];
  return [asSentence(`${who} gets no line, because its hold word is not known: ${hold.reason}`)];
};

/** The row of a session whose line is known. */
const lineRow = (
  facts: Extract<SessionFacts, { stopped: false }>,
  { sessionId, line }: Extract<ConversationFacts, { kind: 'line' }>,
  earlier: RecoveryRow | undefined,
  noContinue: boolean,
): RecoveryPlan => {
  const compact = inCompact(line);
  const blank = blankRow(facts, earlier);
  const seen: RecoveryRow = {
    ...blank,
    session_id: sessionId,
    before: compact ? 'unknown' : promptStateOf(line) ?? 'unknown',
    event_at: line[keys.eventAt],
    finished_at: lastFinishOf(line),
    lost: lostOf(line, facts.counts, blank.launched_at),
  };
  const reason = reasonOf(seen, compact, facts.hold);
  const warnings = warningsOf(facts, reason, facts.hold);
  const owedWord = noContinue ? 'off' : 'owed';

  // An owed line of the same event stays owed with the counts that it had: the counts of a session can not be read again.
  const owed = earlier?.line === 'owed' && earlier.session_id === sessionId && earlier.event_at === seen.event_at;
  if (owed && (reason === 'busy' || reason === 'lost' || reason === 'nothing-lost')) {
    return { row: { ...seen, lost: earlier.lost, line: owedWord }, reason: seen.before === 'busy' ? 'busy' : 'lost', warnings };
  }

  const kept = settledOf(earlier, sessionId);
  // A line with no finish time shows no turn that finished after the sent line.
  const onlyStarted = isLaunchStart(line) && (seen.finished_at === null || seen.finished_at === kept?.finishedAt);
  if (earlier !== undefined && kept?.word === 'sent' && (onlyStarted || kept.eventAt === seen.event_at)) {
    const { before, event_at: eventAt, finished_at: finishedAt, lost } = earlier;
    const why = sentReasonOf(earlier, facts.hold);
    const row: RecoveryRow = { ...seen, before, event_at: eventAt, finished_at: finishedAt, lost, line: kept.word };
    return { row, reason: why, warnings: warningsOf(facts, why, facts.hold) };
  }
  // The same last event never gives a second line. Lost work also needs a turn that finished after the settled line.
  if (kept !== null && (kept.eventAt === seen.event_at || (reason === 'lost' && kept.finishedAt === seen.finished_at))) {
    return { row: { ...seen, line: kept.word }, reason, warnings };
  }
  return { row: { ...seen, line: reason === 'busy' || reason === 'lost' ? owedWord : 'none' }, reason, warnings };
};

/**
 * The row and the reason for one session. `earlier` is the row of this owner in the earlier record, when there is one. With
 * `noContinue`, each line that would be owed is `off`.
 */
export const planRecovery = (
  facts: SessionFacts,
  earlier: RecoveryRow | undefined,
  { noContinue }: { readonly noContinue: boolean },
): RecoveryPlan => {
  const owner = { role: facts.role, id: facts.id };
  if (facts.stopped) return { row: stoppedRow(owner, earlier), reason: 'stopped', warnings: [] };
  const { conversation } = facts;
  switch (conversation.kind) {
    case 'line':
      return lineRow(facts, conversation, earlier, noContinue);
    case 'id-only':
      return { row: idOnlyRow(owner, conversation.sessionId, earlier), reason: 'id-only', warnings: [] };
    case 'new':
    case 'no-id':
      return { row: noConversationRow(owner, conversation, earlier), reason: conversation.kind, warnings: [] };
    default: {
      const unreachable: never = conversation;
      return unreachable;
    }
  }
};
