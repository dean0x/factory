import { ok, type Result } from '../core/result.js';
import { claudeEnvStrip, env, sessionNames, values } from '../names.js';
import { workerPathsOf } from '../state/layout.js';

/** What the start of a coordinator and the start of a worker share. */
interface SessionInput {
  /** The node home, the root of the config repo: an absolute path. It is `FACTORY_HOME`, and no `--add-dir` names it. */
  readonly home: string;
  readonly effort: string;
  /** The model, or `default` to let Claude Code choose. */
  readonly model: string;
  /** The base URL of the proxy, or null when the session uses no proxy. */
  readonly proxyBaseUrl: string | null;
  /**
   * The PATH of the process that starts the session, or null for none. The launch sets it, so that the programs of the
   * session do not depend on the PATH of a tmux server that started before.
   */
  readonly path: string | null;
  /** The agent program: `session.agent` of the config. */
  readonly agent: string;
  /** The id of an earlier session that this start resumes: a UUID. It is absent for a new session. */
  readonly resumeId?: string;
  /** One positional prompt. When present, it precedes every added folder. */
  readonly prompt?: string;
}

export interface LaunchInput extends SessionInput {
  /** The state folder: an absolute path inside the home. The session gets it with `--add-dir`. */
  readonly stateDir: string;
  /** The id of the session: the node id for the coordinator. It must be a slug, because the name of the session is made from it. */
  readonly sessionId: string;
  /** The project folders to add to the session: absolute paths. */
  readonly projects: readonly string[];
}

export interface WorkerLaunchInput extends SessionInput {
  /** The id of the node: a slug. The name of the session of the worker starts with it. */
  readonly nodeId: string;
  /**
   * The id of the worker: a slug. It is `FACTORY_SESSION`, and it names the folder of the worker in the state folder. The
   * caller starts the session in the folder of the worker, because the working folder is not part of the argument list.
   */
  readonly workerId: string;
}

const DEFAULT_MODEL = 'default';

/** The flag of the program that adds a folder to the scope of a session. */
export const ADD_DIR_FLAG = '--add-dir';

/**
 * The shell text that removes the variables of a parent Claude Code session, then runs the rest of the argument list. It is
 * one fixed text: no input of a launch is part of it, and the words of the launch reach `exec` as separate words (`"$@"`),
 * which the shell never reads again. `awk` lists the names of the environment (`ENVIRON` gives names, never a line that holds
 * a value), keeps each name that starts with the prefix and is only letters, digits and underscores, and leaves out the
 * kept names. The shell runs the `unset` lines that `awk` wrote, so only a valid name can reach `unset`. A text of a value
 * can add no name, because no value is read. The text prints nothing: no output of its own goes to a terminal, so no
 * variable name or value shows, also on an error.
 */
const STRIP_PROGRAM = [
  'BEGIN {',
  `n = split("${claudeEnvStrip.kept.join(' ')}", k, " ");`,
  'for (i = 1; i <= n; i++) keep[k[i]] = 1;',
  `for (v in ENVIRON) if (v ~ /^${claudeEnvStrip.prefix}[A-Za-z0-9_]*$/ && !(v in keep)) print "unset " v`,
  '}',
].join(' ');

export const stripScript = `s=$(awk '${STRIP_PROGRAM}' 2>/dev/null); eval "$s" 2>/dev/null; exec "$@"`;

/** Clear the parent Claude Code session variables and any inherited proxy before the agent starts. */
export const freshSessionPrefix = [
  claudeEnvStrip.shell,
  '-c',
  stripScript,
  claudeEnvStrip.scriptName,
  'env',
  '-u',
  env.proxyBaseUrl,
] as const;

/**
 * The argument list of one start. The shell runs the strip text first. Then `exec` runs `env`, which clears the proxy
 * variable that a shell left behind, then sets the proxy variable only when the config names a proxy. The shell is the first
 * word, the strip text is the third, and every other word is one value: the shell reads none of them. Every session starts
 * in auto mode. The name of the session comes after the resume part. A prompt follows the name and precedes every folder,
 * because `--add-dir` can take more than one value.
 */
const startArgv = (
  input: SessionInput,
  variables: readonly string[],
  name: string,
  folders: readonly string[],
): readonly string[] => [
  ...freshSessionPrefix,
  ...(input.proxyBaseUrl === null ? [] : [`${env.proxyBaseUrl}=${input.proxyBaseUrl}`]),
  ...(input.path === null ? [] : [`${env.path}=${input.path}`]),
  ...variables,
  input.agent,
  '--permission-mode',
  values.permissionMode,
  '--effort',
  input.effort,
  ...(input.model === DEFAULT_MODEL ? [] : ['--model', input.model]),
  ...(input.resumeId === undefined ? [] : ['--resume', input.resumeId]),
  sessionNames.flag,
  name,
  ...(input.prompt === undefined ? [] : [input.prompt]),
  ...folders.flatMap((folder) => [ADD_DIR_FLAG, folder]),
];

/** The words of a launch that show which launch made a pane: the variables, and the one folder that follows `--add-dir`. */
export interface LaunchMarks {
  readonly variables: readonly string[];
  readonly folder: string;
}

/**
 * The words that the launch of the coordinator puts in its argument list to name that coordinator: the variables of the home and of
 * the session (the node id), and the state folder as the first added folder. tmux fixes the start command of a pane when it makes
 * the pane, and no program in the pane can change it, so these words in the start command of a pane show that the launch of this
 * coordinator made the pane. The launch and the check of the pane (`startsCoordinator`) both read the words from here.
 */
export const coordinatorLaunchMarks = (home: string, nodeId: string, stateDir: string): LaunchMarks => ({
  variables: [`${env.home}=${home}`, `${env.session}=${nodeId}`],
  folder: stateDir,
});

/** The argument list that starts the coordinator session. It has the state folder and each project folder. */
export const launchArgv = (input: LaunchInput): Result<readonly string[], string> => {
  const name = sessionNames.coordinator(input.sessionId);
  if (!name.ok) return name;
  const marks = coordinatorLaunchMarks(input.home, input.sessionId, input.stateDir);
  return ok(startArgv(input, marks.variables, name.value, [marks.folder, ...input.projects]));
};

/**
 * The words that the launch of a worker puts in its argument list to name that worker: the variables of the home, of the session
 * and of the inbox, and the one folder that the session gets. tmux fixes the start command of a pane when it makes the pane, and no
 * program in the pane can change it, so these words in the start command of a pane show that the launch of this worker made the
 * pane. The launch and the check of the pane (`startsWorker`) both read the words from here.
 */
export const workerLaunchMarks = (home: string, workerId: string): LaunchMarks => {
  const { inboxDir } = workerPathsOf(home, workerId);
  return {
    variables: [`${env.home}=${home}`, `${env.session}=${workerId}`, `${env.inbox}=${inboxDir}`],
    folder: inboxDir,
  };
};

/**
 * The argument list that starts a worker session. The only folder that it adds is the inbox of the worker: the worker
 * reads its assignments there, and it gets no project folder, no state folder and no home. `FACTORY_INBOX` names the
 * same folder. The name of the session is not one of the marks of the launch: a pane start command without it still binds.
 */
export const workerLaunchArgv = (input: WorkerLaunchInput): Result<readonly string[], string> => {
  const name = sessionNames.worker(input.nodeId, input.workerId);
  if (!name.ok) return name;
  const marks = workerLaunchMarks(input.home, input.workerId);
  return ok(startArgv(input, marks.variables, name.value, [marks.folder]));
};
