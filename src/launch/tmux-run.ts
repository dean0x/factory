import { failure, notReady, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { folderKeyOf } from '../core/paths.js';
import { ok } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { commands, commandText, keys, paneFolderCheck, places, roles } from '../names.js';
import { coordinatorEndedArgs, hasSessionArgs, parsePaneFolder, showHomeArgs, type TmuxArgs } from './tmux.js';

const TMUX_TIMEOUT_MS = 15_000;
const MAX_DETAIL_CHARS = 200;

const detailOf = (stderr: string): string => {
  const line = stderr
    .split('\n')
    .find((candidate) => candidate.trim() !== '')
    ?.trim()
    .slice(0, MAX_DETAIL_CHARS);
  return line === undefined ? '' : `: ${line}`;
};

export const tmuxCall = (deps: Deps, args: TmuxArgs, timeoutMs = TMUX_TIMEOUT_MS, input?: string) =>
  deps.run(toolNames.tmux, args, { inheritEnv: true, timeoutMs, ...(input === undefined ? {} : { input }) });

/** A tmux call that must work. The result is its output. */
export const tmuxStep = async (deps: Deps, args: TmuxArgs): Promise<CliResult<string>> => {
  const result = await tmuxCall(deps, args);
  if (!result.ok) return result;
  const { exitCode, stdout, stderr } = result.value;
  if (exitCode === 0) return ok(stdout);
  return failure(`${toolNames.tmux} ${args[0]} failed (exit code ${exitCode})${detailOf(stderr)}`);
};

/** True when a session with this exact name runs. A tmux that does not run counts as no session. */
export const sessionExists = async (deps: Deps, id: string): Promise<boolean> => {
  const result = await tmuxCall(deps, hasSessionArgs(id));
  return result.ok && result.value.exitCode === 0;
};

/** True when the program of the coordinator pane has ended. A pane that cannot be read counts as one that runs. */
export const coordinatorEnded = async (deps: Deps, id: string): Promise<boolean> => {
  const result = await tmuxCall(deps, coordinatorEndedArgs(id));
  return result.ok && result.value.exitCode === 0 && result.value.stdout.trim() === '1';
};

/**
 * True when the program of a new pane is not in the asked folder. When tmux can not use the folder of a call, it starts the program
 * in another folder and reports no error. A pane that is gone, or whose program ended, has no folder: the answer is false, and the
 * check of the launch tells about that pane. A read that fails proves no folder, so it counts as another folder. `args` is the call
 * from `paneFolderArgs` or `coordinatorFolderArgs`.
 */
export const startedElsewhere = async (deps: Deps, args: TmuxArgs, folder: string): Promise<boolean> => {
  const asked = await folderKeyOf(deps, folder);
  for (let read = 1; read <= paneFolderCheck.reads; read += 1) {
    if (read > 1) await deps.sleep(paneFolderCheck.intervalMs);
    const result = await tmuxCall(deps, args);
    if (!result.ok || result.value.exitCode !== 0) continue;
    const found = parsePaneFolder(result.value.stdout);
    if (found === null || (found !== '' && (await folderKeyOf(deps, found)) === asked)) return false;
  }
  return true;
};

/** The session is of this home when its option holds this home, also through a link. */
export const isSameHome = async (deps: Deps, stored: string, home: string): Promise<boolean> => {
  if (stored === '') return false;
  if (stored === home) return true;
  const [a, b] = await Promise.all([deps.fs.realpath(stored), deps.fs.realpath(home)]);
  return a.ok && b.ok && a.value === b.value;
};

/**
 * The session must be the session of this factory folder (exit 4). The remedy names `shutdown` in the folder that owns the
 * session. `again` is the command line to run again after the fix: `start` for a caller that names none.
 */
export const requireOwnSession = async (
  deps: Deps,
  id: string,
  home: string,
  again: string = commandText(commands.start),
): Promise<CliResult<void>> => {
  const shown = await tmuxStep(deps, showHomeArgs(id));
  if (!shown.ok) return shown;
  if (await isSameHome(deps, shown.value.trim(), home)) return ok(undefined);
  return safetyRefusal(
    `a tmux session ${id} belongs to another ${places.folder}`,
    `Run "${commandText(commands.shutdown)}" in the ${places.folder} that owns the session, or end that session by hand. ` +
      `Two ${roles.node}s on one machine need two ids: change ${keys.root.node}.${keys.node.id} in the config of one of them. ` +
      `Then run "${again}" again.`,
  );
};

/**
 * The tmux session of the node must run (exit 3, and the remedy names `start`), and it must be the session of this factory folder
 * (exit 4). `again` is the command line to run again after `start`.
 */
export const requireSession = async (deps: Deps, id: string, home: string, again: string): Promise<CliResult<void>> => {
  if (!(await sessionExists(deps, id))) {
    return notReady(
      `the tmux session ${id} of this ${roles.node} does not run`,
      `Run "${commandText(commands.start)}" to start it. Then run "${again}" again.`,
    );
  }
  return requireOwnSession(deps, id, home, again);
};
