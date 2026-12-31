import { codedFailure, failure, notReady, paneNotFound, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import {
  coordinatorReadArgs,
  killPaneArgs,
  paneBindArgs,
  paneAbsent,
  paneListArgs,
  paneReadArgs,
  parseCoordinatorPane,
  parsePaneBind,
  parsePaneList,
  parseSessionPanes,
  sessionPaneListArgs,
  type CoordinatorPane,
  type LiveCoordinatorPane,
  type PaneRow,
  type SessionPane,
} from '../launch/tmux.js';
import { requireOwnSession, requireSession, sessionExists, tmuxCall, tmuxStep } from '../launch/tmux-run.js';
import { agentSessionList, commands, commandText, env, flags, flagText, roles, shellPrograms } from '../names.js';
import { startsWorker } from './binding.js';

/**
 * The panes of the tmux session, from one list call, for a caller that has checked already that the session runs and belongs to
 * its factory folder. A pane with a bad worker mark is a pane with no worker, and the list stays whole.
 */
export const listPanes = async (deps: Deps, id: string): Promise<CliResult<readonly PaneRow[]>> => {
  const listed = await tmuxStep(deps, paneListArgs(id));
  if (!listed.ok) return listed;
  return ok(parsePaneList(listed.value));
};

/** A pane that ends with the session and that factory did not open for its own use. */
export interface OtherPane {
  readonly pane: string;
  readonly program: string;
}

/** The words of the program of the refresh runner: a window name alone does not tell, because a person can use it too. */
const RUNNER_WORDS = `${commands.refresh} ${flagText(flags.runner)} `;

/**
 * True when the first process of a pane is all that runs in it: its words name no script, and no process has it as its parent.
 * A read that fails gives false, so that the pane is named.
 */
const runsAlone = async (deps: Deps, pid: number): Promise<boolean> => {
  const read = (args: readonly string[]) => deps.run(toolNames.ps, args, { timeoutMs: agentSessionList.timeoutMs });
  const [own, parents] = await Promise.all([read(['-o', 'args=', '-p', String(pid)]), read(['-A', '-o', 'ppid='])]);
  if (!own.ok || !parents.ok || own.value.exitCode !== 0 || parents.value.exitCode !== 0) return false;
  const [, ...words] = own.value.stdout.trim().split(/\s+/);
  return words.every((word) => word.startsWith('-')) &&
    !parents.value.stdout.split('\n').some((line) => Number(line.trim()) === pid);
};

/**
 * True for the empty pane of a workers window while only the caller or its own first shell runs in it. tmux made the pane with
 * no command, and a shell script shows as a shell too.
 */
const isEmptySpare = async (deps: Deps, pane: SessionPane): Promise<boolean> => {
  if (!pane.spare) return false;
  if (pane.paneId === deps.env[env.tmuxPane]) return true;
  return pane.startCommand === '' && pane.pid !== null && shellPrograms.includes(pane.program) && runsAlone(deps, pane.pid);
};

/** True for a pane that factory opened for its own use: the board, a refresh runner and an empty pane of a workers window. */
const opensForFactory = async (deps: Deps, pane: SessionPane): Promise<boolean> =>
  pane.board || (pane.refreshWindow && pane.startCommand.includes(RUNNER_WORDS)) || isEmptySpare(deps, pane);

/**
 * The live panes of the session that the end of the session ends and that no other line of the command names, from one list
 * call. `coordinator` is the pane that the command found as the coordinator pane, or null. A pane with a worker mark is in the
 * list: the workers stopped before this read.
 */
export const readOtherPanes = async (
  deps: Deps, id: string, coordinator: string | null,
): Promise<CliResult<readonly OtherPane[]>> => {
  const listed = await tmuxStep(deps, sessionPaneListArgs(id));
  if (!listed.ok) return listed;
  const panes = parseSessionPanes(listed.value);
  if (!panes.ok) return failure(`cannot read the panes of the session ${id}: ${panes.error}`);
  const others: OtherPane[] = [];
  for (const pane of panes.value) {
    if (pane.dead || pane.paneId === coordinator || (await opensForFactory(deps, pane))) continue;
    others.push({ pane: pane.paneId, program: pane.program });
  }
  return ok(others);
};

/**
 * The panes of the tmux session of the node, from one list call, or null when no session of this factory runs. A session of
 * the same name that belongs to another factory folder is a stop (exit 3). A pane with a bad worker mark is a pane with no
 * worker, and the list stays whole. `again` is the command line to run again after the fix of a session of another folder.
 */
export const readPanes = async (
  deps: Deps,
  id: string,
  home: string,
  again?: string,
): Promise<CliResult<readonly PaneRow[] | null>> => {
  if (!(await sessionExists(deps, id))) return ok(null);
  const own = await requireOwnSession(deps, id, home, again);
  if (!own.ok) return own;
  return listPanes(deps, id);
};

/**
 * The ids of the live panes of the session that run the worker now: a pane with the mark of the worker, and a pane whose start
 * command is the launch of the worker, which can have no mark yet. Two list calls. A call that fails is a failure.
 */
export const readLivePanesOf = async (
  deps: Deps, request: { readonly home: string; readonly session: string; readonly workerId: string },
): Promise<CliResult<readonly string[]>> => {
  const { home, session, workerId } = request;
  const marked = await listPanes(deps, session);
  if (!marked.ok) return marked;
  const listed = await tmuxStep(deps, sessionPaneListArgs(session));
  if (!listed.ok) return listed;
  const started = parseSessionPanes(listed.value);
  if (!started.ok) return failure(`cannot read the panes of the session ${session}: ${started.error}`);
  const ids = [
    ...marked.value.filter((row) => !row.dead && row.worker === workerId),
    ...started.value.filter((pane) => !pane.dead && startsWorker(pane.startCommand, home, workerId)),
  ].map((pane) => pane.paneId);
  return ok([...new Set(ids)]);
};

/** What a read of a pane that must belong to a worker finds. */
export interface BoundPane {
  readonly paneId: string;
  /** The pid that tmux gave in this read. */
  readonly pid: number;
  readonly dead: boolean;
  /** True when the pane is in the window `view`, as after a summon. */
  readonly inView: boolean;
}

export interface BindRequest {
  readonly paneId: string;
  readonly workerId: string;
  /** The command that a person runs again after a fix, without the program name (`commandText` adds it): for the end of the remedy. */
  readonly again: string;
}

/**
 * Reads one pane right before a command acts on it. The pane counts only while it has the mark of this worker: tmux compares the
 * mark. A pane with no such mark is exit 1, and the command sends nothing to it. The pid of the value is the pid of this read.
 */
export const requireBoundPane = async (
  deps: Deps, request: BindRequest,
): Promise<CliResult<BoundPane & { readonly startCommand: string }>> => {
  const { paneId, workerId, again } = request;
  const read = await tmuxStep(deps, paneBindArgs(paneId, workerId));
  const readRemedy = `The pane may have ended. Run "${commandText(again)}" again.`;
  if (!read.ok) return failure(`cannot read the pane ${paneId}: ${read.error.message}`, readRemedy);
  if (paneAbsent(read.value)) return codedFailure(paneNotFound, `cannot read the pane ${paneId}: tmux has no such pane`, readRemedy);
  const bind = parsePaneBind(read.value);
  if (!bind.ok) return failure(`cannot read the pane ${paneId}: ${bind.error}`, readRemedy);
  const { marked, pid, dead, view, startCommand } = bind.value;
  return marked
    ? ok({ paneId, pid, dead, inView: view, startCommand })
    : failure(
        `the pane ${paneId} does not have the mark of the ${roles.worker} ${workerId} now`,
        `Look at the pane in tmux. Then run "${commandText(again)}" again.`,
      );
};

/**
 * What one read of a pane that a launch made finds: `running` (the program runs and the start command is the launch of the
 * worker), `ended` (the program ended and tmux keeps the pane), `gone` (tmux has no such pane any more) or `other` (the pane is
 * there, but its start command is not the launch of the worker).
 */
export type PaneLife = 'running' | 'ended' | 'gone' | 'other';

export interface PaneLifeRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  readonly paneId: string;
  readonly workerId: string;
}

/**
 * Reads the pane that a launch made, by its id, and tells if the program of the launch of this worker still runs in it. The pane
 * id was printed by the launch itself, so a pane that tmux can not read is `gone`: tmux removes a pane when its program ends,
 * unless the window keeps it. The mark of the pane is not read, because the question is only if the launch still runs. A call that
 * tmux does not answer, and an answer that is not the line of this pane, are failures.
 */
export const readPaneLife = async (deps: Deps, request: PaneLifeRequest): Promise<CliResult<PaneLife>> => {
  const { home, paneId, workerId } = request;
  const read = await tmuxCall(deps, paneBindArgs(paneId, workerId));
  if (!read.ok) return failure(`cannot read the pane ${paneId}: ${read.error.message}`);
  if (read.value.exitCode !== 0 || paneAbsent(read.value.stdout)) return ok('gone');
  const bind = parsePaneBind(read.value.stdout);
  if (!bind.ok) return failure(`cannot read the pane ${paneId}: ${bind.error}`);
  if (bind.value.paneId !== paneId) return failure(`cannot read the pane ${paneId}: the read gives another pane`);
  if (!startsWorker(bind.value.startCommand, home, workerId)) return ok('other');
  return ok(bind.value.dead ? 'ended' : 'running');
};

/**
 * Reads the pane of the coordinator, the left pane of the window `view`, right before a stop acts on it. The pane counts only when
 * tmux says that it carries the node mark of this session (tmux compares the mark, so no text of a mark is read): the pane that
 * `start` made for the coordinator. The value is null when tmux has no such pane or the pane does not carry the mark, and the stop
 * then sends nothing. A call that tmux does not answer, and an answer that is not the line of one pane, are failures. The pid of the
 * value is the pid of this read.
 */
export const readCoordinatorPane = async (deps: Deps, session: string): Promise<CliResult<CoordinatorPane | null>> => {
  const read = await tmuxCall(deps, coordinatorReadArgs(session));
  if (!read.ok) return read;
  if (read.value.exitCode !== 0 || paneAbsent(read.value.stdout)) return ok(null);
  const parsed = parseCoordinatorPane(read.value.stdout);
  if (!parsed.ok) return failure(`cannot read the pane of the ${roles.coordinator} of the session ${session}: ${parsed.error}`);
  return ok(parsed.value.node ? parsed.value : null);
};

/**
 * The coordinator pane of this factory, read now: the session of the node runs and belongs to this factory folder (exit 3).
 * No pane with the node mark, or a pane that ended, is exit 3. `again` is the command that a person runs again after the fix, without
 * the program name. The value is the pane as this read found it, with its pid.
 */
export const requireCoordinatorPane = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  again: string,
): Promise<CliResult<LiveCoordinatorPane>> => {
  const nodeId = config.core.node.id;
  const session = await requireSession(deps, nodeId, home, commandText(again));
  if (!session.ok) return session;
  const read = await readCoordinatorPane(deps, nodeId);
  if (!read.ok) return read;
  const pane = read.value;
  return pane === null || pane.dead
    ? notReady(
        `the tmux session ${nodeId} has no live pane of the ${roles.coordinator}`,
        `Run "${commandText(commands.start)}". Then run "${commandText(again)}" again.`,
      )
    : ok(pane);
};

/**
 * Ends a pane by its id. A pane id is never used again by the same tmux server, so the id names this pane and no other. The value
 * is `gone` when the pane did not exist any more: tmux removes a pane when its program ends, unless the window keeps it.
 */
export const closePane = async (deps: Deps, pane: string): Promise<CliResult<'closed' | 'gone'>> => {
  const kill = killPaneArgs(pane);
  const closed = await tmuxCall(deps, kill);
  if (!closed.ok) return closed;
  if (closed.value.exitCode === 0) return ok('closed');
  // The call failed. When tmux has no such pane any more, it is gone, and that is the result that the caller wants. tmux exits 0
  // for the read of a pane id that does not exist, so the answer must hold a pane id. Any other failure stays a failure.
  const still = await tmuxCall(deps, paneReadArgs(pane));
  if (!still.ok) return still;
  if (still.value.exitCode !== 0 || paneAbsent(still.value.stdout)) return ok('gone');
  return failure(`${toolNames.tmux} ${kill[0]} failed for the pane ${pane} (exit code ${closed.value.exitCode})`);
};
