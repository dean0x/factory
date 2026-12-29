import { codedFailure, failure, hasCode, stopCaseRefused, stopNotConfirmed, stopPaneNotClosed, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { draftLine, readEndingDraft, shownDraft } from '../comms/typing.js';
import type { Deps } from '../core/deps.js';
import { err, ok } from '../core/result.js';
import type { PaneRow } from '../launch/tmux.js';
import {
  commandLines,
  commandText,
  env,
  roles,
  stopCaseOfState,
  stopFallback,
  stopPoll,
  stopWay,
  stopWays,
  type StopCase,
  type StopWay,
} from '../names.js';
import { promptStateOf, readOwnLastSeen, type CoordinatorSessionRead, type OwnSessionRead } from './last-seen.js';
import type { BoundPane } from './panes.js';
import { readLiveSession } from './session-checks.js';
import { closeWorkerPane, readWorkerPanes } from './slot.js';

/**
 * The stop of one worker (design 4.11, docs/session-stop.md): `worker stop` and, later, shutdown, restart, reboot and dismiss
 * call `stopWorker`. It ends the program of the pane of the worker with the way that the table of docs/session-stop.md gives
 * for the case of the session, waits for the process to end, and closes the pane. It never sends KILL.
 */

export interface StopRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  /** The id of the worker: a slug. The caller has checked that the worker has a record. */
  readonly workerId: string;
  /**
   * The list of the panes of the session, from the one list call of a caller that stops more than one worker. The caller has
   * checked that the session runs and belongs to this folder. A call with no list reads the session and the list by itself.
   */
  readonly panes?: readonly PaneRow[];
  /**
   * The cases of the session in which the stop may end the process, read from the last-seen line right before the signal. A session
   * in another case, or with a state that is not known, is a failure (exit 1), and nothing is sent. Default: any session.
   */
  readonly allowed?: readonly StopCase[];
  /** The command that a person runs again after a fault, without the program name. Default: the stop command of the worker. */
  readonly again?: string;
  /** True for a command that warned about unsent drafts before it started: the stop reads no input box. */
  readonly draftsWarned?: boolean;
}

export type StopOutcome =
  /** The worker has no pane: nothing runs, and nothing was changed. */
  | { readonly kind: 'no-pane' }
  /** The program of the pane had ended already. The pane is closed, and no signal was sent. */
  | { readonly kind: 'closed-dead'; readonly paneIds: readonly string[] }
  | {
      readonly kind: 'stopped';
      readonly paneId: string;
      /** The pid that tmux gave for the pane, right before the signal. */
      readonly pid: number;
      readonly way: StopWay;
      /** Null for a session whose state is not known. */
      readonly state: StopCase | null;
      /** `closed`: this call closed the pane. `gone`: tmux had removed it when the process ended. */
      readonly pane: 'closed' | 'gone';
      /** The text that stood unsent in the input box, which went with the session. Absent when the read showed none. */
      readonly draft?: string;
    };

/** A draft of an input box, with its pane. */
export interface PaneDraft {
  readonly pane: string;
  readonly text: string;
}

/** The draft that went with the session of a stop: one, or none. */
export const stopDrafts = (outcome: StopOutcome): readonly PaneDraft[] =>
  outcome.kind === 'stopped' && outcome.draft !== undefined ? [{ pane: outcome.paneId, text: outcome.draft }] : [];

/** The line that names a draft which went with its session. */
export const deletedDraftLine = ({ pane, text }: PaneDraft): string => draftLine(pane, { text, deleted: true });

/** The `drafts` field of a JSON document, for drafts that went with their sessions. With none there is no field. */
export const draftFields = (drafts: readonly PaneDraft[]) =>
  drafts.length === 0 ? {} : { drafts: drafts.map(({ pane, text }) => ({ pane, text: shownDraft(text), deleted: true })) };

const stopStateSuffix: Readonly<Record<StopCase, string>> = { idle: '', busy: ' (it was busy)' };

/** The state of a session to show alongside an end. It is empty for a session that waits at its prompt. */
export const stopCaseText = (state: StopCase | null): string =>
  state === null ? ' (state not known)' : stopStateSuffix[state];

/** The state to show alongside an end, from the read before the signal. */
export const stopStateText = (outcome: StopOutcome): string =>
  outcome.kind === 'stopped' ? stopCaseText(outcome.state) : '';

/**
 * The case of the session for the table of ways to stop: `idle` for a session that waits at the prompt and `busy` for a session
 * that works. No valid line, and a line with no event, give null.
 */
export const stopCaseOf = (read: OwnSessionRead | CoordinatorSessionRead): StopCase | null => {
  if (read.state !== 'valid') return null;
  const state = promptStateOf(read.line);
  return state === null ? null : stopCaseOfState[state];
};

/** The way to stop a session of this case: the safe way of the table, else the fallback of the table. */
export const wayFor = (stopCase: StopCase | null, ways: Readonly<Record<StopCase, StopWay | null>> = stopWays): StopWay =>
  (stopCase === null ? null : ways[stopCase]) ?? stopFallback;

/** The command that stops the worker, without the program name. */
const stopWords = (workerId: string): string => `${commandLines.workerStop} ${workerId}`;

/**
 * The one live pane of a worker, or null for none. Two live panes are exit 2: a stop could not tell which pane to end. `again` is
 * the command that a person runs after the fix, without the program name.
 */
export const requireOneLivePane = (
  workerId: string,
  live: readonly BoundPane[],
  again: string,
): CliResult<BoundPane | null> =>
  live.length > 1
    ? usageError(
        `the ${roles.worker} ${workerId} has ${live.length} live panes: ${live.map((row) => row.paneId).join(', ')}`,
        `Close all but one of these panes in tmux. Then run "${commandText(again)}" again.`,
      )
    : ok(live[0] ?? null);

/** What the session of a worker is doing in a case of the table, and what the person waits for before the command runs again. */
const sessionWords: Readonly<Record<StopCase, { readonly now: string; readonly wait: string }>> = {
  idle: { now: 'waits at its prompt', wait: 'waits at its prompt' },
  busy: { now: 'is busy: its session works now', wait: 'works' },
};

/** A failure (exit 1) for a case that the caller does not allow, so the stop sends nothing. */
const requireAllowedCase = (
  workerId: string, stopCase: StopCase | null, allowed: readonly StopCase[] | undefined, again: string,
): CliResult<void> =>
  allowed === undefined || (stopCase !== null && allowed.includes(stopCase))
    ? ok(undefined)
    : codedFailure(
        stopCaseRefused,
        `the ${roles.worker} ${workerId} ${stopCase === null ? 'does not show if it waits at its prompt or works' : sessionWords[stopCase].now}`,
        `Wait until it ${allowed.map((allowedCase) => sessionWords[allowedCase].wait).join(' or ')}. Run "${commandText(again)}" again.`,
      );

/** Closes panes whose program has ended, by their ids (`closeWorkerPane`). With no pane there is nothing to close. */
const closeEnded = async (deps: Deps, session: string, paneIds: readonly string[]): Promise<CliResult<StopOutcome>> => {
  for (const paneId of paneIds) {
    const closed = await closeWorkerPane(deps, session, paneId);
    if (!closed.ok) return closed;
  }
  return ok(paneIds.length === 0 ? { kind: 'no-pane' } : { kind: 'closed-dead', paneIds });
};

/**
 * A command that ends workers and then does more never ends the pane that it runs in (exit 2): the stop would end the command with
 * it. `panes` is the list of the panes of the session, and `ids` are the workers that the command ends.
 */
export const requireOtherPane = (
  deps: Deps, panes: readonly PaneRow[], ids: readonly string[], again: string,
): CliResult<void> => {
  const own = panes.find((row) => row.paneId === deps.env[env.tmuxPane] && !row.dead);
  return own === undefined || own.worker === null || !ids.includes(own.worker)
    ? ok(undefined)
    : usageError(
        `cannot end the ${roles.worker} ${own.worker} from its own pane ${own.paneId}`,
        `Run "${commandText(again)}" in another pane or in another terminal window.`,
      );
};

/**
 * Sends TERM to the process of a pane and waits for its end for at most `stopPoll.attempts` checks. It never sends another signal.
 * A process that stays is a failure (exit 1): the message names the pane and the process, and the remedy names `again`, the
 * command that a person runs again, without the program name. The stop of a worker and the end of the coordinator use this one rule.
 */
export const terminatePane = async (
  deps: Deps,
  pane: { readonly paneId: string; readonly pid: number },
  again: string,
): Promise<CliResult<void>> => {
  const sent = deps.terminate(pane.pid);
  if (!sent.ok) {
    return failure(
      sent.error.message,
      `Look at the pane ${pane.paneId}. The command sent no other signal. Run "${commandText(again)}" again, or end the process yourself.`,
    );
  }
  if (sent.value === 'gone') return ok(undefined);
  for (let attempt = 0; attempt < stopPoll.attempts; attempt += 1) {
    await deps.sleep(stopPoll.intervalMs);
    const running = deps.isRunning(pane.pid);
    if (!running.ok) return err({ ...running.error, code: stopNotConfirmed });
    if (!running.value) return ok(undefined);
  }
  const seconds = (stopPoll.attempts * stopPoll.intervalMs) / 1000;
  return codedFailure(
    stopNotConfirmed,
    `the process ${pane.pid} of the pane ${pane.paneId} did not end within ${seconds} seconds after the signal TERM`,
    `The process can still end later. The command never sends KILL. Look at the pane ${pane.paneId}. Run "${commandText(again)}" again, or end the process yourself.`,
  );
};

/** Warns of a draft when the signal went out and the end is not confirmed: the process can still end, and no later run reads the box. */
export const warnDraftAtRisk = (deps: Deps, error: CliError, pane: string, draft: string | null): void => {
  if (draft !== null && hasCode(error, stopNotConfirmed)) deps.warn(draftLine(pane, { text: draft, deleted: false }));
};

/** Ends the process with the way, and waits for its end for at most `stopPoll.attempts` checks. A process that stays is a failure. */
const endProcess = async (deps: Deps, row: BoundPane, way: StopWay, again: string): Promise<CliResult<void>> => {
  switch (way) {
    case stopWay.term:
      return terminatePane(deps, row, again);
    default: {
      const unreachable: never = way;
      return unreachable;
    }
  }
};

/**
 * Stops the worker. In order:
 * 1. one list of the panes of the session finds the panes that carry the mark of the worker, and each of them is read by its id
 *    (`readWorkerPanes`). A pane that does not have the mark at this read is a stop (exit 1), and nothing is sent to it. Two live
 *    panes of the worker are a stop (exit 2). The pid of the signal comes from this read. Panes that ended already are closed,
 *    and no signal is sent;
 * 2. the last-seen line of the worker says if the session is idle or busy. A case that the request does not allow (`allowed`) is
 *    exit 1, and nothing is sent;
 * 3. the input box of the pane is read once (`readEndingDraft`), for the draft that goes with the session. The read never changes
 *    the stop;
 * 4. the way of the table for the case ends the process, and the command waits for its end;
 * 5. the pane is closed by its id. When a summon put the pane in the slot of the view window, the board goes back into the slot
 *    first (`closeWorkerPane`), so the view window keeps its slot.
 * A worker with no pane gives `no-pane` and changes nothing.
 */
export const stopWorker = async (deps: Deps, request: StopRequest): Promise<CliResult<StopOutcome>> => {
  const { home, session, workerId, panes: listed, allowed, again = stopWords(workerId) } = request;
  const panes = await readWorkerPanes(deps, { home, session, workerId, again, ...(listed === undefined ? {} : { panes: listed }) });
  if (!panes.ok) return panes;
  const { live, dead } = panes.value;
  const single = requireOneLivePane(workerId, live, again);
  if (!single.ok) return single;
  const row = single.value;
  if (row === null) return closeEnded(deps, session, dead.map(({ paneId }) => paneId));

  const seen = allowed === undefined ? await readOwnLastSeen(deps, home, workerId)
    : await readLiveSession(deps, { home, workerId, pid: row.pid, again });
  const current = seen.ok ? seen.value : { state: 'unknown' as const, reason: seen.error.message };
  if (allowed !== undefined && current.state === 'unknown') {
    return err({
      kind: 'not-ready', code: stopCaseRefused, exitCode: 1,
      message: `the state of the ${roles.worker} ${workerId} is not known: ${current.reason}`,
      hint: `Check its pane. Run "${commandText(again)}" again.`,
    });
  }
  const state = stopCaseOf(current);
  const permitted = requireAllowedCase(workerId, state, allowed, again);
  if (!permitted.ok) return permitted;
  const way = wayFor(state);
  const draft = request.draftsWarned === true ? null : await readEndingDraft(deps, row.paneId);
  const ended = await endProcess(deps, row, way, again);
  if (!ended.ok) {
    warnDraftAtRisk(deps, ended.error, row.paneId, draft);
    return ended;
  }
  const closed = await closeWorkerPane(deps, session, row.paneId);
  if (!closed.ok) {
    // The session ended, and no result holds its draft.
    if (draft !== null) deps.warn(deletedDraftLine({ pane: row.paneId, text: draft }));
    return err({ ...closed.error, code: stopPaneNotClosed });
  }
  return ok({
    kind: 'stopped', paneId: row.paneId, pid: row.pid, way, state, pane: closed.value, ...(draft === null ? {} : { draft }),
  });
};
