import { err, ok, type Err } from '../core/result.js';
import { failure, notReady, type CliError, type CliResult } from '../cli/errors.js';
import { readEndingDraft } from '../comms/typing.js';
import type { Deps } from '../core/deps.js';
import { killSessionArgs, type PaneRow } from '../launch/tmux.js';
import { tmuxStep } from '../launch/tmux-run.js';
import { commandLines, commands, commandText, env, roles, type CommandName } from '../names.js';
import { recoverableSessionOf } from './conversation.js';
import { readOwnCoordinatorSession, readOwnLastSeen, type LastSeen, type OwnSessionRead } from './last-seen.js';
import { readCoordinatorPane, readOtherPanes, type OtherPane } from './panes.js';
import type { WorkerRecord } from './registry.js';
import {
  deletedDraftLine,
  requireOtherPane,
  stopCaseOf,
  stopCaseText,
  stopDrafts,
  stopStateText,
  stopWorker,
  terminatePane,
  warnDraftAtRisk,
  type PaneDraft,
  type StopOutcome,
} from './stop.js';
import type { StopCase } from '../names.js';

/**
 * The shared steps of `shutdown`, `restart` and `reboot` (design 4.11, "The lifecycle verbs"). A command reads the list of the
 * panes of its session, and `shutdown` reads it again after its list of what ends. Before the first stop, `checkTargets` checks
 * the pane of the caller and the session ids of the workers that start again. Then each worker stops one at a time with the last
 * list (`stopWorkers`). A stop can fail (a process that does not
 * end, a pane that changed): the error then names the workers that stopped before it (`withStopped`). A command that ends the
 * session stops the program of the coordinator pane the same way, before the session ends (`endSession`).
 */

/** The ids of the workers that have a pane in the list, live or ended, in order of the ids. */
export const workersWithPanes = (panes: readonly PaneRow[]): readonly string[] =>
  [...new Set(panes.flatMap((row) => (row.worker === null ? [] : [row.worker])))].sort();

/** True when the pane of the caller (`TMUX_PANE`) is a pane of the list: the caller runs inside this session. */
export const runsInside = (deps: Deps, panes: readonly PaneRow[]): boolean => {
  const own = deps.env[env.tmuxPane];
  return own !== undefined && panes.some((row) => row.paneId === own);
};

/** The line of the session that a worker resumes. No valid line is exit 3. */
const resumeLineOf = (id: string, seen: OwnSessionRead): CliResult<LastSeen> =>
  seen.state === 'valid'
    ? ok(seen.line)
    : notReady(
        `the ${roles.worker} ${id} has no session id that it may resume: ${seen.reason}`,
        `To start it with a new conversation, end its pane. Then run "${commandText(commandLines.workerResume)} ${id}".`,
      );

/** The refusal for a lost line whose conversation `worker resume` can continue by its id: the command does not resume by the id. */
export const lostLine = (id: string): Err<CliError> =>
  notReady(
    `The last-seen line of the ${roles.worker} ${id} is lost, but its conversation is on disk.`,
    `Run "${commandText(commandLines.workerStop)} ${id}". ` +
      `Then run "${commandText(commandLines.workerResume)} ${id}" to continue that conversation.`,
  );

export interface TargetCheck {
  /** The factory folder: an absolute path. */
  readonly home: string;
  /** The command that a person runs in another pane, without the program name (`commandText` adds it). */
  readonly again: string;
  /** The panes of the workers that stop. Empty when no session runs. */
  readonly panes: readonly PaneRow[];
  /** The workers that start again after the stop. */
  readonly launches: readonly WorkerRecord[];
  /** True: a worker whose line is lost passes when the launch can resume it by the id of its pointer (`recoverableSessionOf`). */
  readonly idOnly?: true;
}

/**
 * The checks before the first stop, which change nothing: the command does not run in the pane of a worker that it ends (exit 2),
 * and each worker that starts again has a session id (exit 3). Without the id, the conversation of the worker would be lost. The
 * value is the line of the session to resume for each worker that starts again. A worker that passes by its id only has no line.
 * Without `idOnly`, a worker that could pass by its id is refused too, and the remedy names `worker resume` (`lostLine`).
 */
export const checkTargets = async (deps: Deps, request: TargetCheck): Promise<CliResult<ReadonlyMap<string, LastSeen>>> => {
  const { home, again, panes, launches } = request;
  const other = requireOtherPane(deps, panes, workersWithPanes(panes), again);
  if (!other.ok) return other;
  const lines = new Map<string, LastSeen>();
  for (const { id } of launches) {
    const seen = await readOwnLastSeen(deps, home, id);
    if (!seen.ok) return seen;
    const line = resumeLineOf(id, seen.value);
    if (line.ok) {
      lines.set(id, line.value);
      continue;
    }
    if ((await recoverableSessionOf(deps, { home, workerId: id })).state !== 'recoverable') return line;
    if (request.idOnly !== true) return lostLine(id);
  }
  return ok(lines);
};

export interface StopAllRequest {
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  /** The list of the panes of the session, from the last list call of the command before the stop. */
  readonly panes: readonly PaneRow[];
}

export interface StoppedWorker {
  readonly id: string;
  readonly outcome: Exclude<StopOutcome, { kind: 'no-pane' }>;
}

export const stoppedWorkerText = ({ id, outcome }: StoppedWorker): string => `${id}${stopStateText(outcome)}`;

/** The workers that stopped, and the error that ended the run, or null when every worker stopped. */
interface StopRun {
  readonly stopped: readonly StoppedWorker[];
  readonly fault: CliError | null;
}

/**
 * Stops each worker that has a pane, one at a time, in order of the ids (`stopWorker` with the list of the command). The run ends
 * at the first fault. A worker with no pane to end is not in `stopped`.
 */
export const stopWorkers = async (deps: Deps, request: StopAllRequest): Promise<StopRun> => {
  const { home, session, panes } = request;
  const stopped: StoppedWorker[] = [];
  for (const workerId of workersWithPanes(panes)) {
    const result = await stopWorker(deps, { home, session, workerId, panes });
    if (!result.ok) return { stopped, fault: result.error };
    if (result.value.kind !== 'no-pane') stopped.push({ id: workerId, outcome: result.value });
  }
  return { stopped, fault: null };
};

/** The drafts that went with the sessions of the stopped workers. */
export const workerDrafts = (stopped: readonly StoppedWorker[]): readonly PaneDraft[] =>
  stopped.flatMap(({ outcome }) => stopDrafts(outcome));

/** Names at once the drafts that went with ended sessions, for a run whose result does not hold them. */
export const warnDrafts = (deps: Deps, drafts: readonly PaneDraft[]): void => {
  for (const draft of drafts) deps.warn(deletedDraftLine(draft));
};

/** The same error, with the workers that stopped before it: a person then knows what runs and what does not. */
const withStopped = (error: CliError, stopped: readonly StoppedWorker[]): CliError => ({
  ...error,
  message: `${error.message}. ${
    stopped.length === 0 ? `No ${roles.worker} was stopped` : `Stopped before this fault: ${stopped.map(stoppedWorkerText).join(', ')}`
  }`,
});

/**
 * What a reboot tells a person to do after a fault that comes after its first stop. While the session runs, `reboot` run again
 * stops what is left and starts the stopped workers. After the session ended, `start` makes the session again and resumes the workers.
 */
const rebootRemedy = (sessionEnded: boolean): string =>
  sessionEnded
    ? `The session is ended. Fix the fault, then run "${commandText(commands.start)}": ` +
      `it starts the session and resumes the ${roles.worker}s.`
    : `Fix the fault. Then run "${commandText(commands.reboot)}" again: it starts the stopped ${roles.worker}s again.`;

/** The error of a reboot after its first stop: the workers that stopped before it, and the remedy that finishes the reboot (`rebootRemedy`). */
export const rebootFault = (error: CliError, stopped: readonly StoppedWorker[], sessionEnded: boolean): CliError => ({
  ...withStopped(error, stopped),
  hint: rebootRemedy(sessionEnded),
});

/**
 * A fault before the session ends. A reboot gives its own remedy (`rebootFault`). Another command keeps the hint of the fault,
 * and the error names the workers that stopped before it.
 */
const faultBeforeEnd = (command: CommandName, error: CliError, stopped: readonly StoppedWorker[]): CliError =>
  command === commands.reboot ? rebootFault(error, stopped, false) : withStopped(error, stopped);

/** The state of a coordinator that the command stops, read before the signal. Null is a state that is not known. */
export interface CoordinatorStop {
  readonly state: StopCase | null;
}

/** The draft in the input box of the coordinator pane. */
export interface CoordinatorDraft extends PaneDraft {
  /** False for the pane of the caller, which gets no signal: its box goes when the session ends. */
  readonly gone: boolean;
}

/** What ended with a session, or ends next. */
export interface EndReport {
  readonly stopped: readonly StoppedWorker[];
  /** Null when the coordinator got no signal. */
  readonly coordinator: CoordinatorStop | null;
  /** The panes that are not panes of factory. Null when tmux could not list them. */
  readonly otherPanes: readonly OtherPane[] | null;
  /** Null when the read showed no draft. */
  readonly coordinatorDraft: CoordinatorDraft | null;
}

export interface EndRequest extends StopAllRequest {
  /** The command that ends the session. A fault names it in the remedy. */
  readonly command: CommandName;
  /**
   * Called with the report, right before the session ends. A command that runs in a pane of the session needs it: the end of the
   * session ends the command, so the command can not report after the end.
   */
  readonly beforeEnd?: (report: EndReport) => void;
}

/** The result of the stop of the coordinator. */
interface CoordinatorRun {
  /** The pane that tmux shows as the coordinator pane, or null. */
  readonly paneId: string | null;
  /** Null when the command tried no stop. */
  readonly stop: CoordinatorStop | null;
  /** Null for no draft, and for a program that did not end: a warning named its draft already. */
  readonly draft: CoordinatorDraft | null;
  readonly fault: CliError | null;
}

/**
 * Ends the program of the coordinator pane before the session ends: TERM and a bounded wait, as the stop of a worker does it
 * (`terminatePane`, docs/session-stop.md). Without it, the end of the session would hang up the program, a way that no test covers.
 * The pane is read right before the signal. A pane that tmux does not show as the coordinator pane gets no signal, and neither does
 * a pane whose program ended. The pane of the caller gets none either: the signal would end the command before it reports, so the
 * caller reports first (`beforeEnd`) and the end of the session ends the pane. A program that does not end is a failure (exit 1)
 * that names the pane and the process, and the session stays: the command run again ends it. The command never sends KILL.
 * The state is read before the signal. A line that can not be read gives the state that is not known, and never stops the end.
 * The input box of a live pane is read once, the pane of the caller too, for the draft that goes with the session.
 */
const stopCoordinator = async (deps: Deps, request: EndRequest): Promise<CoordinatorRun> => {
  const { home, session, command } = request;
  const read = await readCoordinatorPane(deps, session);
  if (!read.ok) {
    const fault = failure(read.error.message, `Run "${commandText(command)}" again.`).error;
    return { paneId: null, stop: null, draft: null, fault };
  }
  const pane = read.value;
  if (pane === null || pane.dead) return { paneId: pane?.paneId ?? null, stop: null, draft: null, fault: null };
  const own = deps.env[env.tmuxPane] === pane.paneId;
  const seen = own ? null : await readOwnCoordinatorSession(deps, home);
  const text = await readEndingDraft(deps, pane.paneId);
  const draft = text === null ? null : { pane: pane.paneId, text, gone: !own };
  if (seen === null) return { paneId: pane.paneId, stop: null, draft, fault: null };
  const stop = { state: seen.ok ? stopCaseOf(seen.value) : null };
  const ended = await terminatePane(deps, pane, command);
  if (ended.ok) return { paneId: pane.paneId, stop, draft, fault: null };
  warnDraftAtRisk(deps, ended.error, pane.paneId, text);
  return { paneId: pane.paneId, stop, draft: null, fault: ended.error };
};

/** A fault after the stop of a coordinator that was busy, or in a state that is not known, names that stop too. */
const withCoordinator = (error: CliError, stop: CoordinatorStop | null): CliError => {
  const state = stop === null ? '' : stopCaseText(stop.state);
  return state === ''
    ? error
    : { ...error, message: `${error.message}. The command tried to stop the ${roles.coordinator}${state}` };
};

/**
 * Ends the session of the node after the checks: each worker stops (`stopWorkers`), the program of the coordinator pane gets TERM
 * (`stopCoordinator`), and the session ends by its exact name. A fault of the end leaves a session with no worker, and the command
 * run again ends it. A fault at any step names the workers that stopped before it, and a fault after the signal to a busy
 * coordinator names that too. The value names what ended: the workers, the coordinator and the other panes, which are listed
 * right before the end. A fault also warns of the drafts that went with the ended sessions, unless `beforeEnd` named them.
 */
export const endSession = async (deps: Deps, request: EndRequest): Promise<CliResult<EndReport>> => {
  const { session, command, beforeEnd } = request;
  const run = await stopWorkers(deps, request);
  if (run.fault !== null) {
    warnDrafts(deps, workerDrafts(run.stopped));
    return err(faultBeforeEnd(command, run.fault, run.stopped));
  }
  const coordinator = await stopCoordinator(deps, request);
  const fault = (error: CliError) => err(withCoordinator(faultBeforeEnd(command, error, run.stopped), coordinator.stop));
  const gone = [...workerDrafts(run.stopped), ...(coordinator.draft?.gone === true ? [coordinator.draft] : [])];
  if (coordinator.fault !== null) {
    warnDrafts(deps, gone);
    return fault(coordinator.fault);
  }
  const others = await readOtherPanes(deps, session, coordinator.paneId);
  const report: EndReport = {
    stopped: run.stopped, coordinator: coordinator.stop, otherPanes: others.ok ? others.value : null,
    coordinatorDraft: coordinator.draft,
  };
  beforeEnd?.(report);
  const ended = await tmuxStep(deps, killSessionArgs(session));
  if (!ended.ok) {
    if (beforeEnd === undefined) warnDrafts(deps, gone);
    return fault(failure(ended.error.message, `Run "${commandText(command)}" again.`).error);
  }
  return ok(report);
};
