import {
  asSentence, dialogWait, failure, hasCode, stopMarkHolds, trustQuestionWait, type CliError, type CliResult,
} from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import {
  commands, commandText, homeTrustWords, lastSeen, places, recoveryLook, recoveryText, roles, workerHold,
} from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { readBackground, unknownCounts } from './background.js';
import { lookAtLaunch, paneFailure, unconfirmedLaunch, type LaunchLook } from './confirm.js';
import { chooseConversation, ownerName, pointerIdOf, recoverableSessionOf } from './conversation.js';
import { readHold } from './hold.js';
import { readOwnCoordinatorSession, readOwnLastSeen, type LastSeen } from './last-seen.js';
import { requireWorkerFolder, resumeLine, resumeWorker, type LaunchedPane, type PaneGo, type ProxyAnswers } from './launch.js';
import { listPanes } from './panes.js';
import { listWorkerRecords, type InvalidWorker, type WorkerRecord } from './registry.js';
import { planRecovery, type ConversationFacts, type RecoveryReason, type SessionFacts } from './recovery-plan.js';
import {
  claimRecoveryRun, recoveryRowOf, settledLine, updateRecoveryRow,
  type RecoveryClaimRequest, type RecoveryOwner, type RecoveryRecord, type RecoveryRow,
} from './recovery-record.js';
import { readStopMark } from './stop-mark.js';

/**
 * The recovery after the tmux server was killed (design 4.11, "After a machine restart"): `start` makes the session again, and
 * then the coordinator and each recorded worker run again with the session id that they had. The id comes from the pointer and the
 * last-seen line. When the line is lost, the pointer alone can give the id (`recoverableSessionOf`).
 * A coordinator or a worker with no usable id never gets a guess: the coordinator starts a new conversation, and a worker is
 * skipped with a warning that names the command to start it by hand. A worker that a stop mark holds stays stopped.
 *
 * A recovery runs in three steps. `readSessionFacts` reads what the files show of one session. `claimRecovery` decides each row
 * (`planRecovery`) and takes the record. `recoverWorkers` launches the workers by the rows that the record holds. With no record,
 * no session gets a line, nothing is stored and no background count is read. `reboot` claims before it stops the sessions, so after the stops it decides each
 * row again (`decideAgain`).
 */

/** The sentence about an id that the pointer holds and that the run does not use. Empty when the pointer gives no id. */
const unusedText = (pointerId: string | null): string =>
  pointerId === null ? '' : ` It holds the conversation ${pointerId}, which is not used.`;

export interface CoordinatorChoice {
  /** The session id to resume, or null for a new conversation. */
  readonly resumeId: string | null;
  readonly warning: string | null;
  /** The id of the pointer that a new conversation replaces. */
  readonly unusedId?: string;
}

/** What a read of the saved conversation of a session finds, and the line about it. */
interface SavedRead {
  readonly conversation: ConversationFacts;
  readonly warning: string | null;
}

interface CoordinatorRead extends SavedRead {
  /** The id of the pointer that a new coordinator replaces because it can not be used, or null. */
  readonly replacedId: string | null;
}

const resumedIdOf = (conversation: ConversationFacts): string | null =>
  conversation.kind === 'line' || conversation.kind === 'id-only' ? conversation.sessionId : null;

/** The conversation of a session with a line. A session that never got a prompt gets a new one (`chooseConversation`). */
const lineRead = async (deps: Deps, home: string, workerId: string | null, line: LastSeen): Promise<SavedRead> => {
  const { resumeId, warning } = await chooseConversation(deps, { home, workerId, line });
  const conversation: ConversationFacts = resumeId === null
    ? { kind: 'new', unusedId: line[lastSeen.keys.sessionId] }
    : { kind: 'line', sessionId: resumeId, line };
  return { conversation, warning };
};

const newCoordinator = (home: string, reason: string, pointerId: string | null): CoordinatorRead => ({
  conversation: { kind: 'new', unusedId: pointerId },
  warning:
    `The earlier conversation of the ${roles.coordinator} is NOT resumed: ${reason} (${layoutOf(home).coordinatorLastSessionFile}).` +
    `${unusedText(pointerId)} A new conversation starts.`,
  replacedId: pointerId,
});

const readCoordinatorSaved = async (deps: Deps, home: string): Promise<CoordinatorRead> => {
  const read = await readOwnCoordinatorSession(deps, home);
  if (!read.ok) {
    return newCoordinator(home, `the pointer can not be read: ${read.error.message}`, await pointerIdOf(deps, home, null));
  }
  switch (read.value.state) {
    case 'valid':
      return { ...(await lineRead(deps, home, null, read.value.line)), replacedId: null };
    case 'absent':
      return { conversation: { kind: 'new', unusedId: null }, warning: null, replacedId: null };
    case 'invalid': {
      const saved = await recoverableSessionOf(deps, { home, workerId: null });
      if (saved.state !== 'recoverable') return newCoordinator(home, read.value.reason, saved.pointerId);
      const { resumeId, warning } = saved.choice;
      return { conversation: { kind: 'id-only', sessionId: resumeId }, warning, replacedId: null };
    }
    default: {
      const unreachable: never = read.value;
      return unreachable;
    }
  }
};

/**
 * The session that the coordinator resumes (`readOwnCoordinatorSession`). No pointer gives a new conversation with no warning.
 * When the line is lost, the id of the pointer alone can give the session (`recoverableSessionOf`). Else a pointer or a line that
 * is not valid, and a pointer that can not be read, each give a new conversation and one warning that holds the unused id. So does
 * a session that never got a prompt (`chooseConversation`). This call never fails: a coordinator that can not resume still starts.
 */
export const coordinatorResumeOf = async (deps: Deps, home: string): Promise<CoordinatorChoice> => {
  const { conversation, warning, replacedId } = await readCoordinatorSaved(deps, home);
  return { resumeId: resumedIdOf(conversation), warning, ...(replacedId === null ? {} : { unusedId: replacedId }) };
};

/** True when the stop mark of the worker holds it. A damaged mark holds it too, and one warning names the mark. */
export const heldByStopMark = async (deps: Deps, home: string, id: string): Promise<boolean> => {
  const { held, warnings } = await stopMarkOf(deps, home, id);
  for (const warning of warnings) deps.warn(warning);
  return held;
};

const stopMarkOf = async (deps: Deps, home: string, id: string) => {
  const mark = await readStopMark(deps, home, id);
  const warnings = mark.kind === 'damaged'
    ? [asSentence(`The ${roles.worker} ${id} counts as stopped because of ${mark.reason}`)]
    : [];
  return { held: mark.kind !== 'none', warnings };
};

/** The line about a worker that a stop mark holds, with the command that starts it. */
export const stoppedText = (id: string): string =>
  recoveryText.stopped(`The ${roles.worker} ${id}`, commandText(resumeLine(id)));

const skipWarning = (home: string, id: string, reason: string, pointerId: string | null): string =>
  `The ${roles.worker} ${id} is NOT resumed: ${reason}. ` +
  `Its pointer file is ${workerPathsOf(home, id).lastSessionFile}.${unusedText(pointerId)} Run "${commandText(resumeLine(id))}" to start it again.`;

/** The conversation of a worker. With no usable id, the warning names the pointer file and the command that starts the worker. */
const readWorkerSaved = async (
  deps: Deps, home: string, id: string, formerCoordinatorId: string | undefined,
): Promise<SavedRead> => {
  const unusable = (reason: string, pointerId: string | null): SavedRead => ({
    conversation: { kind: 'no-id', unusedId: pointerId },
    warning: skipWarning(home, id, reason, pointerId),
  });
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return unusable(`the last-seen line can not be read: ${seen.error.message}`, await pointerIdOf(deps, home, id));
  if (seen.value.state === 'valid') return lineRead(deps, home, id, seen.value.line);
  const saved = await recoverableSessionOf(deps, {
    home,
    workerId: id,
    ...(formerCoordinatorId === undefined ? {} : { formerCoordinatorId }),
  });
  if (saved.state !== 'recoverable') return unusable(seen.value.reason, saved.pointerId);
  return { conversation: { kind: 'id-only', sessionId: saved.choice.resumeId }, warning: saved.choice.warning };
};

export interface SessionRequest extends RecoveryOwner {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  /** The id that the pointer of the coordinator held before this run started a new conversation: no worker resumes it. */
  readonly formerCoordinatorId?: string;
  /** True: the background counts are not read, so each count is not known. */
  readonly noCounts?: true;
}

/** The facts of one session, and the lines about the read that the run prints at the turn of the session. */
export interface SessionRead {
  readonly facts: SessionFacts;
  readonly warnings: readonly string[];
}

/**
 * Reads what the files show of one session, a worker or the coordinator (the id of the coordinator is the id of the node). A
 * stopped worker gets no other read, so a lost id of it is no problem of the run. It prints nothing and it never fails.
 */
export const readSessionFacts = async (
  deps: Deps, { home, role, id, formerCoordinatorId, noCounts }: SessionRequest,
): Promise<SessionRead> => {
  const worker = role === roles.worker;
  if (worker) {
    const mark = await stopMarkOf(deps, home, id);
    if (mark.held) return { facts: { role, id, stopped: true }, warnings: mark.warnings };
  }
  const { conversation, warning } = worker
    ? await readWorkerSaved(deps, home, id, formerCoordinatorId)
    : await readCoordinatorSaved(deps, home);
  const counts = conversation.kind === 'line' && noCounts !== true
    ? await readBackground(deps, home, id, conversation.sessionId)
    : { counts: unknownCounts, writtenAt: null };
  const hold = worker ? await readHold(deps, home, id) : { kind: 'hold' as const, hold: workerHold.none };
  return { facts: { role, id, stopped: false, conversation, hold, counts }, warnings: warning === null ? [] : [warning] };
};

/** One session that a run planned: its read, why it gets a line or none, and the lines about that decision. */
export interface PlannedSession {
  readonly read: SessionRead;
  readonly reason: RecoveryReason;
  readonly warnings: readonly string[];
}

/** A run that holds the record. */
export interface ClaimedRun {
  /** The record as the claim wrote it. Each decision of the run comes from its rows. */
  readonly record: RecoveryRecord;
  /** The rows of the earlier record, for a session that is decided again. */
  readonly previous: readonly RecoveryRow[];
  /** True: this run owes no line, because of the flag or an earlier record that can not be used. */
  readonly noLine: boolean;
  /** The sessions that this run planned. */
  readonly sessions: readonly PlannedSession[];
}

export type RunClaim =
  | { readonly kind: 'claimed'; readonly run: ClaimedRun }
  /** Another run holds the record. `checked` is false when nothing shows if it still works. */
  | { readonly kind: 'live'; readonly checked: boolean };

export interface RunRequest extends Pick<RecoveryClaimRequest, 'command' | 'sessionRuns'> {
  /** True with `--no-continue`: each line that would be owed is `off`. */
  readonly noContinue: boolean;
  /** The reads of the sessions that this run has a part in. */
  readonly reads: readonly SessionRead[];
}

/** Decides the row of each session that was read and takes the record with those rows (`claimRecoveryRun`). */
export const claimRecovery = async (
  deps: Deps, home: string, { command, sessionRuns, noContinue, reads }: RunRequest,
): Promise<CliResult<RunClaim>> => {
  const plansFor = (earlier: readonly RecoveryRow[]) =>
    reads.map((read) => planRecovery(read.facts, recoveryRowOf(earlier, read.facts), { noContinue }));
  const claim = await claimRecoveryRun(deps, home, {
    command, sessionRuns, rows: (previous) => plansFor(previous.rows).map((plan) => plan.row),
  });
  if (!claim.ok) return claim;
  if (claim.value.kind === 'live') return ok(claim.value);
  const { record, previous } = claim.value;
  const plans = plansFor(previous.rows);
  const sessions = reads.flatMap((read, at) => {
    const plan = plans[at];
    return plan === undefined ? [] : [{ read, reason: plan.reason, warnings: plan.warnings }];
  });
  return ok({
    kind: 'claimed',
    run: { record, previous: previous.rows, noLine: noContinue || previous.noLine !== null, sessions },
  });
};

/**
 * Decides each session of the run again from what its files show now, and writes its row. A turn can end, and a person can set a
 * stop mark or a hold word, between the claim and the stop of a session. A line of the same last event keeps its word. A row that
 * can not be written gets one warning, and its session gets no line. The failure: this run does not hold the record any more.
 */
export const decideAgain = async (
  deps: Deps, home: string, run: ClaimedRun, former: Pick<SessionRequest, 'formerCoordinatorId'>,
): Promise<CliResult<ClaimedRun>> => {
  let { record } = run;
  const sessions: PlannedSession[] = [];
  const unwritten: RecoveryRow[] = [];
  for (const { read: { facts: { role, id } } } of run.sessions) {
    const owner = { role, id };
    const read = await readSessionFacts(deps, { home, ...owner, ...former });
    const { row, reason, warnings } = planRecovery(read.facts, recoveryRowOf(run.previous, owner), { noContinue: run.noLine });
    sessions.push({ read, reason, warnings });
    const claimed = recoveryRowOf(record.rows, owner);
    const next = { ...row, line: settledLine(claimed, row) };
    const written = await updateRecoveryRow(deps, home, run.record.runner, owner, next);
    if (!written.ok) {
      const owed = claimed?.line === 'owed' || next.line === 'owed';
      const who = ownerName(role === roles.coordinator ? null : id);
      deps.warn(
        `The recovery record is not up to date for ${who}: ${asSentence(written.error.message)}${owed ? ' It gets no line.' : ''}`,
      );
      unwritten.push({ ...next, line: next.line === 'owed' ? 'none' : next.line });
      continue;
    }
    if (written.value.kind === 'not-owner') {
      return failure(
        `another recovery of this ${places.folder} holds the record now, so this ${commands.reboot} starts nothing until that one ends`,
      );
    }
    record = written.value.record;
  }
  const rows = record.rows.map((row) => recoveryRowOf(unwritten, row) ?? row);
  return ok({ ...run, record: { ...record, rows }, sessions });
};

/** The part of a recovery request that the turn of a session reads (`sessionTurn`). */
export interface RecoveryScope {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  /** The id that the pointer of the coordinator held before this run started a new conversation: no worker resumes it. */
  readonly formerCoordinatorId?: string;
  /**
   * The run that holds the record, or null when there is no record: it can not be written, or Git tracks a state path. Then no
   * session gets a line and nothing is stored. With a run, only the workers that it planned are launched.
   */
  readonly run: ClaimedRun | null;
}

export interface RecoveryRequest extends RecoveryScope {
  readonly config: FactoryConfig;
  /** The proxy answers of the run. The caller makes them once, so each proxy is asked once for the whole run. */
  readonly proxyAnswers: ProxyAnswers;
}

/** The ids of the workers by what happened. A folder with no valid record is named by its folder name. */
export interface RecoveryReport {
  /** The workers whose pane runs and whose session wrote its line. */
  readonly resumed: readonly string[];
  /** The workers whose pane runs with a new conversation, because their session never got a prompt. */
  readonly started: readonly string[];
  /** The workers with no usable id, and the folders with no valid record. Nothing started for them. */
  readonly skipped: readonly string[];
  /** The workers whose launch failed or was not confirmed. A pane that the launch made stays. */
  readonly failed: readonly string[];
  /** The workers that a stop mark holds. Nothing started for them. The key is there only when the list is not empty. */
  readonly stopped?: readonly string[];
}

/** What a recovery did: the report that the output prints, and the parts of it that the exit code needs. */
export interface RecoveryRun {
  readonly report: RecoveryReport;
  /** The workers of `report.failed` whose new pane waits on a folder trust question or at another dialog. */
  readonly waits: readonly string[];
  /** The recorded workers of `report.skipped` that have no usable id. The others are folders with no valid record. */
  readonly noId: readonly string[];
}

/** What the line of a launch did: an event proves it (`got`), none does (`unproven`), or the launch had none. */
export type LineSent = 'got' | 'unproven' | 'not-sent';

/** How the recovery of one session ended. */
export type Ending =
  | { readonly result: 'back'; readonly line: LineSent }
  | { readonly result: 'new' | 'no-id' | 'stopped' }
  | { readonly result: 'not-back'; readonly warning: string | null }
  | { readonly result: 'waits'; readonly dialog: boolean; readonly paneId: string; readonly warning: string };

/** The word of the record for an end. */
type Ended = Ending extends { readonly result: infer Word } ? Word : never;

/** The sentence about the line of a session that is back. It never says that a line arrived when no event proves it. */
const lineSentence = (row: RecoveryRow, reason: RecoveryReason, line: LineSent): string => {
  const lost = reason === 'lost' ? row.lost : null;
  switch (reason) {
    case 'busy':
    case 'lost':
      if (line === 'got') return recoveryText.gotLine(lost);
      if (line === 'unproven') return recoveryText.unprovenLine(lost);
      return row.line === 'sent' ? recoveryText.earlierLine(lost) : recoveryText.noLine(lost);
    case 'waits':
      return recoveryText.waitedBefore;
    case 'held':
      return recoveryText.hasHold;
    case 'hold-fault':
      return recoveryText.holdNotKnown;
    case 'in-compact':
      return recoveryText.wasInCompact;
    case 'nothing-lost':
      return recoveryText.wasIdle;
    case 'unknown':
    case 'id-only':
    case 'new':
    case 'no-id':
    case 'stopped':
      return recoveryText.stateNotKnown;
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};

/**
 * The one line about a session whose recovery ended. `who` is the id of a worker, or the coordinator with its article. `row` is
 * the row of the record when the session was launched.
 */
export const recoveryEndLine = (who: string, row: RecoveryRow, reason: RecoveryReason, ending: Ending): string => {
  switch (ending.result) {
    case 'back':
      return recoveryText.back(who, lineSentence(row, reason, ending.line));
    case 'new':
      return recoveryText.backNew(who);
    case 'stopped':
      return recoveryText.stopped(who, commandText(resumeLine(row.id)));
    case 'waits':
      return (ending.dialog ? recoveryText.waitsAtDialog : recoveryText.waitsAtQuestion)(who, ending.paneId);
    case 'not-back':
      return recoveryText.notBack(who);
    case 'no-id':
      return recoveryText.noId(who);
    default: {
      const unreachable: never = ending;
      return unreachable;
    }
  }
};

const failedWarning = (id: string, error: CliError): string =>
  `The ${roles.worker} ${id} did not start again: ${asSentence(error.message)} ` +
  (error.hint ?? `Run "${commandText(resumeLine(id))}" to try again.`);

const invalidWarning = (folder: InvalidWorker): string =>
  `The folder ${folder.name} in the folder of the ${roles.worker}s has no valid record: ${folder.reason}. It is NOT resumed.`;

/** The row of one session of the run, and why it gets a line or none. */
export interface SessionTurn {
  readonly row: RecoveryRow;
  readonly planned: PlannedSession;
}

/** One worker of the run: its record and its turn. */
interface Turn extends SessionTurn {
  readonly record: WorkerRecord;
}

/** A launch whose pane is made and not settled. `error` is null for a session that started and did not prove its line. */
interface OpenLaunch {
  readonly turn: Turn;
  readonly pane: LaunchedPane;
  readonly error: CliError | null;
  readonly sent: boolean;
}

/** What one turn gives: the end of the worker, or a launch for the shared look. */
type Turned = { readonly ending: Ending } | { readonly open: OpenLaunch };

/** A write of one row: it is written, another run holds the record, or the write failed. */
type Saved = 'written' | 'not-owner' | 'failed';

/**
 * The record and the output of one run. `taken` is true after a write that found another run on the record: no more launches.
 */
const ledgerOf = (deps: Deps, { home, run }: RecoveryRequest, total: number) => {
  const endings = new Map<string, Ending>();
  /** The workers whose line this run wrote as `sent`. The record lets no such line go back. */
  const sent = new Set<string>();
  let taken = false;

  const save = async (id: string, change: Parameters<typeof updateRecoveryRow>[4], after = ''): Promise<Saved> => {
    if (run === null) return 'failed';
    if (taken) return 'not-owner';
    const written = await updateRecoveryRow(deps, home, run.record.runner, { role: roles.worker, id }, change);
    if (!written.ok) {
      deps.warn(`The recovery record is not up to date for the ${roles.worker} ${id}: ${asSentence(written.error.message)}${after}`);
      return 'failed';
    }
    if (written.value.kind === 'written') {
      if (change.line === 'sent') sent.add(id);
      return 'written';
    }
    taken = true;
    deps.warn(`Another recovery holds the record now, so no more ${roles.worker}s start in this run.`);
    return 'not-owner';
  };

  /** Store the result of a worker, which a run with no record does not do, and print its line. */
  const settle = async ({ record, row, planned }: Turn, ending: Ending): Promise<void> => {
    const { id } = record;
    endings.set(id, ending);
    // A stopped worker gets no line, also when it was stopped after the claim. A line that is `sent` already stays.
    const dropped = ending.result === 'stopped' && row.line === 'owed' && !sent.has(id) ? { line: 'none' as const } : {};
    if (row.result !== ending.result) await save(id, { result: ending.result, ...dropped });
    deps.note(recoveryText.progress(endings.size, total, recoveryEndLine(id, row, planned.reason, ending)));
  };

  return { save, settle, endings, taken: () => taken };
};

type Ledger = ReturnType<typeof ledgerOf>;

/** Launches one worker by its row. A line goes with the launch only after the record says `sent`. */
const launchTurn = async (deps: Deps, request: RecoveryRequest, ledger: Ledger, turn: Turn): Promise<Turned> => {
  const { home, config, proxyAnswers, run } = request;
  const { record, row } = turn;
  const { id } = record;
  const resumeId = row.session_id;
  const prompt = run !== null && row.line === 'owed' ? recoveryText.continueLine(row.lost) : undefined;
  const made: { pane?: LaunchedPane; sent: boolean } = { sent: false };

  const beforePane = async (launchedAt: Date): Promise<PaneGo> => {
    const owed = prompt !== undefined;
    const change = { launched_at: launchedAt.toISOString(), ...(owed ? { line: 'sent' as const } : {}) };
    const saved = await ledger.save(id, change, owed ? ' It gets no line.' : '');
    if (saved === 'not-owner') return 'no-pane';
    made.sent = owed && saved === 'written';
    return saved === 'written' ? 'with-prompt' : 'without-prompt';
  };

  if (ledger.taken()) return { ending: { result: 'not-back', warning: null } };

  const launched = await resumeWorker(deps, {
    home,
    config,
    worker: record,
    retry: resumeLine(id),
    ...(resumeId === null ? {} : { resumeId }),
    ...(prompt === undefined ? {} : { prompt }),
    proxyAnswers,
    keepStopped: true,
    ...(run === null ? {} : { beforePane }),
    onPane: (pane) => {
      made.pane = pane;
    },
  });

  if (!launched.ok) {
    if (made.pane !== undefined) return { open: { turn, pane: made.pane, error: launched.error, sent: made.sent } };
    // A person stopped the worker after the read. This read names a damaged mark.
    if (hasCode(launched.error, stopMarkHolds)) {
      await heldByStopMark(deps, home, id);
      return { ending: { result: 'stopped' } };
    }
    return { ending: { result: 'not-back', warning: ledger.taken() ? null : failedWarning(id, launched.error) } };
  }
  for (const note of launched.value.warnings) deps.warn(note);
  // A launch with no session to resume does not wait for the session, so a folder question can come after it.
  if (resumeId === null) {
    deps.warn(homeTrustWords.workerNew(launched.value.paneId));
    return { ending: { result: 'new' } };
  }
  const { lineConfirmed } = launched.value;
  if (lineConfirmed === false && made.pane !== undefined) {
    return { open: { turn, pane: made.pane, error: null, sent: made.sent } };
  }
  const line: LineSent = !made.sent ? 'not-sent' : lineConfirmed === true ? 'got' : 'unproven';
  return { ending: { result: 'back', line } };
};

/** The turn of one worker, up to its pane. */
const turnOf = async (deps: Deps, request: RecoveryRequest, ledger: Ledger, turn: Turn): Promise<Turned> => {
  const { record, row, planned: { read, warnings } } = turn;
  const print = (lines: readonly string[]): void => {
    for (const line of lines) deps.warn(line);
  };
  if (row.result === 'stopped') {
    print(read.warnings);
    return { ending: { result: 'stopped' } };
  }
  if (record.folder !== undefined) {
    const checked = await requireWorkerFolder(deps, record);
    if (!checked.ok) return { ending: { result: 'not-back', warning: failedWarning(record.id, checked.error) } };
  }
  print([...read.warnings, ...warnings]);
  if (row.result === 'no-id') return { ending: { result: 'no-id' } };
  return launchTurn(deps, request, ledger, turn);
};

/** The error of a check that can only fail. */
const errorOf = (result: CliResult<never>): CliError => (result.ok ? result.value : result.error);

type Unconfirmed = { readonly kind: 'folder-question' | 'dialog' } | Extract<LaunchLook, { kind: 'not-yet' }>;

/** The failure that confirm gave when it says what the last look says, else the words for what the last look found. */
const lastError = ({ pane: { look: request }, error }: OpenLaunch, last: Unconfirmed): CliError => {
  const codes = [trustQuestionWait, dialogWait] as const;
  const code = last.kind === 'folder-question' ? trustQuestionWait : last.kind === 'dialog' ? dialogWait : null;
  if (error !== null && (code === null ? !codes.some((waiting) => hasCode(error, waiting)) : hasCode(error, code))) return error;
  return errorOf(unconfirmedLaunch(request, last.kind, last.kind === 'not-yet' ? last.reason : 'the pane shows it now'));
};

/** The end of a launch whose session runs: new with no conversation to resume, else back. `proven`: an event shows the line. */
const runningEnding = ({ turn: { row }, sent }: OpenLaunch, proven: boolean): Ending => {
  if (row.session_id === null) return { result: 'new' };
  return { result: 'back', line: !sent ? 'not-sent' : proven ? 'got' : 'unproven' };
};

/** The end of a launch that a look settles, or null while a later look can still change it. */
const settledBy = (open: OpenLaunch, last: LaunchLook | null): Ending | null => {
  const { turn: { record: { id } }, pane: { look: request }, error } = open;
  if (last?.kind === 'confirmed') return runningEnding(open, request.noHookCheck !== true);
  if (last?.kind !== 'ended') return null;
  return { result: 'not-back', warning: failedWarning(id, error ?? errorOf(paneFailure(request, last.life))) };
};

/** The end of a launch that no look settled. A session that started is back, and nothing proves its line. */
const unsettledEnding = (open: OpenLaunch, last: LaunchLook | null): Ending => {
  const { turn: { record: { id } }, pane: { look: { paneId } }, error } = open;
  if (last?.kind === 'folder-question' || last?.kind === 'dialog') {
    const { kind } = last;
    return { result: 'waits', dialog: kind === 'dialog', paneId, warning: failedWarning(id, lastError(open, { kind })) };
  }
  if (error === null || (last?.kind === 'not-yet' && last.started)) return runningEnding(open, false);
  return { result: 'not-back', warning: failedWarning(id, last?.kind === 'not-yet' ? lastError(open, last) : error) };
};

/** Settle a launch of the shared look. The warnings of a launch that failed first and runs after all are not printed yet. */
const finish = async (deps: Deps, ledger: Ledger, open: OpenLaunch, ending: Ending): Promise<void> => {
  if (open.error !== null && (ending.result === 'back' || ending.result === 'new')) {
    for (const note of open.pane.warnings) deps.warn(note);
    if (ending.result === 'new') deps.warn(homeTrustWords.workerNew(open.pane.look.paneId));
  }
  await ledger.settle(open.turn, ending);
};

interface Looked {
  readonly open: OpenLaunch;
  readonly last: LaunchLook | null;
}

/** One look at each launch that is not settled. A launch that the look settles leaves the list. */
const lookOnce = async (deps: Deps, ledger: Ledger, looked: readonly Looked[]): Promise<readonly Looked[]> => {
  const left: Looked[] = [];
  for (const { open, last } of looked) {
    const look = await lookAtLaunch(deps, open.pane.look);
    const next = look.ok ? look.value : last;
    const ending = settledBy(open, next);
    if (ending === null) left.push({ open, last: next });
    else await finish(deps, ledger, open, ending);
  }
  return left;
};

/**
 * The one look that all launches share, after the last launch. It types nothing. It ends when each launch is settled, when only
 * dialogs are left, and after `recoveryLook.totalMs` at the latest. There is no second launch.
 */
const sharedLook = async (deps: Deps, ledger: Ledger, launches: readonly OpenLaunch[]): Promise<void> => {
  const end = deps.now().getTime() + recoveryLook.totalMs;
  const rounds = recoveryLook.totalMs / recoveryLook.intervalMs;
  let looked = await lookOnce(deps, ledger, launches.map((open) => ({ open, last: null })));
  const waiting = () => looked.some(({ last }) => last === null || last.kind === 'not-yet');
  for (let round = 1; round <= rounds && waiting() && deps.now().getTime() < end; round += 1) {
    await deps.sleep(recoveryLook.intervalMs);
    looked = await lookOnce(deps, ledger, looked);
  }
  for (const { open, last } of looked) await finish(deps, ledger, open, unsettledEnding(open, last));
};

/**
 * The turn of a session: from the record of the run, or with no record from a read at this time, which takes no background counts.
 * Null is a session that the run has no part in.
 */
export const sessionTurn = async (
  deps: Deps,
  { home, formerCoordinatorId, run }: RecoveryScope,
  owner: RecoveryOwner,
): Promise<SessionTurn | null> => {
  if (run !== null) {
    const planned = run.sessions.find(({ read }) => read.facts.role === owner.role && read.facts.id === owner.id);
    const row = recoveryRowOf(run.record.rows, owner);
    return planned === undefined || row === undefined ? null : { row, planned };
  }
  const former = formerCoordinatorId === undefined ? {} : { formerCoordinatorId };
  const read = await readSessionFacts(deps, { home, ...owner, ...former, noCounts: true });
  const { row, reason } = planRecovery(read.facts, undefined, { noContinue: true });
  // With no record no line is in question, so the lines about that decision are not printed.
  return { row, planned: { read, reason, warnings: [] } };
};

const reportOf = (ids: readonly string[], endings: ReadonlyMap<string, Ending>, invalid: readonly InvalidWorker[]): RecoveryRun => {
  const idsOf = (...results: readonly Ended[]): readonly string[] =>
    ids.filter((id) => results.includes(endings.get(id)?.result ?? 'not-back'));
  const stopped = idsOf('stopped');
  const noId = idsOf('no-id');
  return {
    report: {
      resumed: idsOf('back'),
      started: idsOf('new'),
      skipped: [...noId, ...invalid.map((folder) => folder.name)],
      failed: idsOf('not-back', 'waits'),
      ...(stopped.length === 0 ? {} : { stopped }),
    },
    waits: idsOf('waits'),
    noId,
  };
};

/**
 * Resume the recorded workers with the ids of their newest sessions, one worker at a time, then look once more at the launches
 * that are not settled. The caller has checked the root, tools and session. With a run, only the workers that it planned are
 * launched, by the rows of its record; with none, each recorded worker is, and none gets a line. For each worker, in order of
 * the ids:
 * - the id comes from the pointer and the line of the worker (`readOwnLastSeen`). A lost line can leave the id of the pointer
 *   alone (`recoverableSessionOf`), and one warning names it. Else, with no valid line, the worker is skipped with one warning that
 *   names the worker, its pointer file, the unused id and the command that starts it;
 * - a session that never got a prompt gives a new conversation and one warning (`chooseConversation`);
 * - the launch writes the hook settings of the worker folder before the pane (`resumeWorker`), asks the proxy of the worker at most
 *   once for the run (`proxyAnswers`) and waits for the session to write its line. A launch that fails is not tried again, and the
 *   run goes on. A pane that the launch made stays;
 * - an owed line becomes `sent` in the record before the pane. When that write fails, the launch has no line. When
 *   another run holds the record, no pane starts and the run launches nothing more. The panes and the stop mark are read again
 *   after the write, and when they stop the launch, the line stays `sent`.
 * A launch that is not confirmed gets the shared look (`sharedLook`). The warnings of the launches that failed come after it.
 * A worker that waits at a folder question or at another dialog is one of the failed workers, and `waits` names it too. Each
 * worker gets one progress line as it ends. With a run, its result also goes to the record, and the caller marks the run as done.
 * A folder with no valid record is skipped with a warning. A worker that a stop mark holds is in `stopped` and is no failure:
 * the mark is read at the read of the worker and again directly before its pane (`keepStopped`), so a worker that a person stops
 * during the run stays stopped. The failure is a list of the workers that can not be read, and nothing has started then.
 */
export const recoverWorkers = async (deps: Deps, request: RecoveryRequest): Promise<CliResult<RecoveryRun>> => {
  const listed = await listWorkerRecords(deps, request.home);
  if (!listed.ok) return listed;
  const planned = request.run === null
    ? null
    : new Set(request.run.sessions.flatMap(({ read: { facts } }) => (facts.role === roles.worker ? [facts.id] : [])));
  const records = listed.value.workers.filter((record) => planned?.has(record.id) ?? true);
  const ledger = ledgerOf(deps, request, records.length);
  const launches: OpenLaunch[] = [];
  for (const record of records) {
    const found = await sessionTurn(deps, request, { role: roles.worker, id: record.id });
    if (found === null) continue;
    const turn: Turn = { record, ...found };
    const turned = await turnOf(deps, request, ledger, turn);
    if ('open' in turned) launches.push(turned.open);
    else await ledger.settle(turn, turned.ending);
  }
  await sharedLook(deps, ledger, launches);
  for (const record of records) {
    const ending = ledger.endings.get(record.id);
    if (ending === undefined || !('warning' in ending) || ending.warning === null) continue;
    deps.warn(ending.warning);
  }
  for (const folder of listed.value.invalid) deps.warn(invalidWarning(folder));
  return ok(reportOf(records.map((record) => record.id), ledger.endings, listed.value.invalid));
};

/**
 * The recorded workers that have no live pane in a session that runs already, in order of the ids. A pane whose program ended is
 * no live pane. The caller has checked that the session belongs to its home. A folder with no valid record is not named: no command
 * starts it. With no recorded worker, no pane list is read. Nothing is changed, and no worker is started.
 */
export const workersWithoutPane = async (deps: Deps, home: string, session: string): Promise<CliResult<readonly string[]>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  if (listed.value.workers.length === 0) return ok([]);
  const panes = await listPanes(deps, session);
  if (!panes.ok) return panes;
  const live = new Set(panes.value.flatMap((row) => (row.dead || row.worker === null ? [] : [row.worker])));
  return ok(listed.value.workers.flatMap((record) => (live.has(record.id) ? [] : [record.id])));
};

/**
 * The one warning of a start that finds its session running: it names each worker with no live pane and the command that starts
 * it. The caller leaves out the workers that a stop mark holds (`stoppedText` names them).
 */
export const noPaneWarning = (ids: readonly string[]): string =>
  `The session runs already. These ${roles.worker}s have no live pane: ` +
  `${ids.map((id) => `${id} (start it with "${commandText(resumeLine(id))}")`).join(', ')}. ` +
  `"${commandText(commands.start)}" does not start them, because a ${roles.worker} that was stopped on purpose must stay stopped. ` +
  `To start them with the other ${roles.worker}s, run "${commandText(commands.reboot)}". It stops the running ${roles.worker}s first.`;
