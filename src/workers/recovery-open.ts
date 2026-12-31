import { commands, commandText, inUseStartSources, lastSeen, openSessionText, roles } from '../names.js';
import { resumeCommand } from './folder.js';
import { eventAfter, type LastSeen } from './last-seen.js';
import type { RecoveryOwner, RecoveryRecord, RecoveryRow } from './recovery-record.js';

/**
 * Which sessions of the last recovery are still open (design 4.11), and the warnings about them. Each read decides a row of the
 * record again from the row, the live pane of the session and its last event, and for an answered question one look at the pane,
 * which the caller does (`atInputBox`). An event or a finished turn counts only when it is new for the row (`newAfter`). This
 * module reads and writes nothing. A warning holds only fixed words, ids from the registry and pane ids from tmux.
 */

/** What shows now of one session. */
export interface SessionNow {
  /** The live pane that runs the session, or null. */
  readonly paneId: string | null;
  /** The own last-seen line of the session, or null for none. */
  readonly line: LastSeen | null;
}

export interface SessionsNow {
  /** Null when the coordinator is not checked. */
  readonly coordinator: SessionNow | null;
  /** The workers that have a valid record now, by id. */
  readonly workers: ReadonlyMap<string, SessionNow>;
  /** True when the tmux session of this factory runs. */
  readonly sessionRuns: boolean;
}

/** Whether the run of the record still works. `unchecked`: nothing shows it. */
export type RunState = 'live' | 'ended' | 'unchecked';

/** What keeps a session with no live pane open. `ended-early`: it was back, and its pane ended before the session worked. */
type NoPaneKind = 'not-started' | 'not-back' | 'ended-early' | 'no-id';

/** What keeps a session with a live pane open. */
type PaneKind = 'starting' | 'unconfirmed' | 'waits' | 'id-only' | 'unproven';

/** An open session with a live pane. */
export type PaneSession = RecoveryOwner & {
  readonly kind: PaneKind;
  readonly paneId: string;
  /**
   * Only on a `waits` session whose last event is a new `SessionStart`. An answered question can leave only that event,
   * so one look at the pane decides: what the session is when the pane shows the input box, or null for closed.
   */
  readonly atInputBox?: 'unproven' | 'id-only' | null;
};

/** A session that is not back, or one that a person must look at. */
export type OpenSession = (RecoveryOwner & { readonly kind: NoPaneKind }) | PaneSession;

/** True when the run of the record launched the session, not an earlier run whose time the row carries over. */
const launchedByRun = ({ launched_at: launchedAt }: RecoveryRow, record: RecoveryRecord): boolean =>
  launchedAt !== null && Date.parse(launchedAt) >= record.started_at_ms;

/**
 * The time after which an event or a finished turn is new for the row: the later of its launch and of the event that the row was
 * decided from. A row with neither takes the start of the run. A later run can copy a row into its record, so the start of a run
 * is no limit for a row that has a time of its own.
 */
const newAfter = ({ launched_at: launchedAt, event_at: eventAt }: RecoveryRow, record: RecoveryRecord): number => {
  const times = [launchedAt, eventAt].flatMap((time) => (time === null ? [] : [Date.parse(time)]));
  return times.length === 0 ? record.started_at_ms : Math.max(...times);
};

/** What the last-seen line shows that is new for the row. */
interface Since {
  /** The last event is new. */
  readonly event: boolean;
  /** The session did more than start: a new event that is not the start of a launch, or a new finished turn. */
  readonly worked: boolean;
  /** The last event is a new `SessionStart`. */
  readonly started: boolean;
  /** The last event is a new `Notification`: a dialog waits now. */
  readonly dialog: boolean;
}

const sinceRow = (row: RecoveryRow, record: RecoveryRecord, line: LastSeen | null): Since => {
  const since = newAfter(row, record);
  if (line === null) return { event: false, worked: false, started: false, dialog: false };
  const event = eventAfter(line, since);
  const name = line[lastSeen.keys.event];
  const source = line[lastSeen.keys.startSource];
  const launchStart = name === 'SessionStart' && (source === undefined || !inUseStartSources.includes(source));
  const finished = Date.parse(line[lastSeen.keys.finishedAt] ?? '') > since;
  const worked = finished || (event && !launchStart);
  return { event, worked, started: event && name === 'SessionStart', dialog: event && name === 'Notification' };
};

/** Why a person must look at a session that is back, or null. A new conversation has nothing more to prove. */
const doubtOf = ({ session_id: sessionId, line, before, event_at: eventAt }: RecoveryRow): 'unproven' | 'id-only' | null => {
  if (sessionId === null) return null;
  if (line === 'sent') return 'unproven';
  // A line with no event also shows nothing of what the session did before.
  return before === 'id-only' || (before === 'unknown' && eventAt === null) ? 'id-only' : null;
};

/**
 * The kind of a row whose session has a live pane, or null for a row that is closed. A pane of a `pending` row can be from before
 * the run: with no launch in the record, or after a `reboot` that did not launch the session. That session did not stop. A
 * `SessionStart` alone ends no doubt (`doubtOf`), so such a session stays open. While the run is live, such a `pending` one
 * shows as `starting`.
 */
const withPane = (row: RecoveryRow, record: RecoveryRecord, line: LastSeen | null, run: RunState): PaneKind | null => {
  const { event, worked, dialog } = sinceRow(row, record, line);
  switch (row.result) {
    case 'pending': {
      const older = !launchedByRun(row, record) && (row.launched_at === null || record.command === commands.reboot);
      if (older || worked) return null;
      if (!event) return run === 'live' ? 'starting' : 'unconfirmed';
      const doubt = doubtOf(row);
      return doubt !== null && run === 'live' ? 'starting' : doubt;
    }
    case 'not-back':
      if (worked) return null;
      return event ? doubtOf(row) : 'unconfirmed';
    case 'no-id':
    case 'new':
      return event ? null : 'unconfirmed';
    case 'waits':
      return dialog || !worked ? 'waits' : null;
    case 'back':
      return worked ? null : doubtOf(row);
    case 'stopped':
      return null;
    default: {
      const unreachable: never = row.result;
      return unreachable;
    }
  }
};

/**
 * The kind of a row whose session has no live pane, or null. A session that worked is stopped now, as the table of `status` shows
 * it, so its row is closed. A `pending` row stays open while the run is live, and after a `reboot` that did not launch the
 * session: the work can be from before its stop. A session that was back and did not work yet stays open while the session of the
 * factory runs. With no session, the table shows each worker as stopped, and the next `start` brings the session back.
 */
const withoutPane = (
  row: RecoveryRow, record: RecoveryRecord, line: LastSeen | null, run: RunState, sessionRuns: boolean,
): NoPaneKind | null => {
  const { worked } = sinceRow(row, record, line);
  switch (row.result) {
    case 'pending': {
      const byRun = launchedByRun(row, record);
      if (run === 'live') return byRun ? 'not-back' : 'not-started';
      return worked && (byRun || record.command !== commands.reboot) ? null : 'not-back';
    }
    case 'not-back':
    case 'waits':
      return worked ? null : 'not-back';
    case 'no-id':
      return worked ? null : 'no-id';
    case 'back':
    case 'new':
      return !sessionRuns || worked ? null : 'ended-early';
    case 'stopped':
      return null;
    default: {
      const unreachable: never = row.result;
      return unreachable;
    }
  }
};

const openSessionOf = (
  row: RecoveryRow, record: RecoveryRecord, { paneId, line }: SessionNow, run: RunState, sessionRuns: boolean,
): OpenSession | null => {
  const owner = { role: row.role, id: row.id };
  if (paneId === null) {
    const kind = withoutPane(row, record, line, run, sessionRuns);
    return kind === null ? null : { ...owner, kind };
  }
  const kind = withPane(row, record, line, run);
  if (kind === null) return null;
  const session = { ...owner, kind, paneId };
  if (kind !== 'waits' || !sinceRow(row, record, line).started) return session;
  return { ...session, atInputBox: doubtOf(row) };
};

/** The coordinator first, then the workers in the order of their ids. */
const order = (left: OpenSession, right: OpenSession): number =>
  Number(left.role === roles.worker) - Number(right.role === roles.worker) || Number(left.id > right.id) - Number(left.id < right.id);

/** The open sessions of the record. A worker with no entry in `now` has no record any more. A stop mark is for the caller to check. */
export const openSessionsOf = (record: RecoveryRecord, now: SessionsNow, run: RunState): readonly OpenSession[] =>
  record.rows
    .flatMap((row) => {
      const session = row.role === roles.coordinator ? now.coordinator : now.workers.get(row.id) ?? null;
      return session === null ? [] : openSessionOf(row, record, session, run, now.sessionRuns) ?? [];
    })
    .sort(order);

/** What the words about an open session need. */
export interface OpenContext {
  readonly command: RecoveryRecord['command'];
  readonly run: RunState;
  /** True when the tmux session of this factory runs. */
  readonly sessionRuns: boolean;
  /** What a person does about a coordinator that has ended in a session that runs. */
  readonly coordinatorRemedy: string;
}

/**
 * The step for a session that is not back and has no live pane. While the run works, there is none. `start` launches it, but not
 * a coordinator of a session that runs. In a session that runs, `start` also launches no worker that was back (`wasBack`), and
 * none while an earlier run can not be checked.
 */
const notBackStep = ({ role, id }: RecoveryOwner, { run, sessionRuns, coordinatorRemedy }: OpenContext, wasBack: boolean): string => {
  if (run === 'live') return openSessionText.notBack;
  if (sessionRuns && role === roles.coordinator) return openSessionText.ended(coordinatorRemedy);
  if (sessionRuns && (wasBack || run === 'unchecked')) return openSessionText.startByHand(resumeCommand(id));
  return openSessionText.startAgain(commandText(commands.start));
};

/** `worker resume` needs the session, so with no session `start` comes first. */
const noIdStep = ({ id }: RecoveryOwner, { run, sessionRuns }: OpenContext): string => {
  const resume = resumeCommand(id);
  if (sessionRuns) return openSessionText.noIdResume(resume);
  return run === 'live' ? openSessionText.noId : openSessionText.noIdStartFirst(commandText(commands.start), resume);
};

const paneDetailOf = (session: PaneSession): string => {
  switch (session.kind) {
    case 'starting':
      return openSessionText.starting(session.paneId);
    case 'unconfirmed':
      return openSessionText.unconfirmed(session.paneId);
    case 'waits':
      return openSessionText.waits(session.paneId);
    case 'id-only':
      return openSessionText.idOnly(session.paneId);
    case 'unproven':
      return openSessionText.unproven(session.paneId);
    default: {
      const unreachable: never = session.kind;
      return unreachable;
    }
  }
};

const detailOf = (session: OpenSession, context: OpenContext): string => {
  switch (session.kind) {
    case 'not-started':
      return openSessionText.notStarted;
    case 'not-back':
    case 'ended-early':
      return notBackStep(session, context, session.kind === 'ended-early');
    case 'no-id':
      return noIdStep(session, context);
    default:
      return paneDetailOf(session);
  }
};

const lineFor = ({ role, id }: RecoveryOwner, detail: string): string =>
  `${role === roles.coordinator ? openSessionText.coordinator : id}: ${detail}`;

/** The line about one open session with a live pane. It needs no word about the run or the session. */
export const paneSessionLine = (session: PaneSession): string => lineFor(session, paneDetailOf(session));

/** One warning with the count, then one for each open session. With none, no warning. */
export const openSessionWarnings = (open: readonly OpenSession[], context: OpenContext): readonly string[] => {
  if (open.length === 0) return [];
  const head = openSessionText.head[context.run](context.command, open.length);
  return [head, ...open.map((session) => lineFor(session, detailOf(session, context)))];
};
