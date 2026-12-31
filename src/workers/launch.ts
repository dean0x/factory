import { codedFailure, failure, stopMarkHolds, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig, ProxyConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { isOwnLocalFile } from '../core/own-local.js';
import { err, ok } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { workerLaunchArgv } from '../launch/argv.js';
import { isPaneId, setPaneOptionArgs, splitWorkerPaneArgs, tileWorkersArgs } from '../launch/tmux.js';
import { tmuxStep } from '../launch/tmux-run.js';
import { commands, commandText, env, files, keys, roles, roleText, tmuxNames, values, workerRecord } from '../names.js';
import { checkProxyHealth, type ProxyHealth } from '../safety/proxy.js';
import { workerPathsOf } from '../state/layout.js';
import { settleSessionSettings } from '../state/session-settings.js';
import { confirmLaunch, paneFailure, type LaunchConfirmRequest, type PaneFailureRequest } from './confirm.js';
import { closePane, readLivePanesOf, type BoundPane } from './panes.js';
import { requireWorkerFolder, resumeCommand, resumeLine } from './folder.js';
import { cloneOf, workerFolderOf, type CopyWorkerRecord, type FolderWorkerRecord } from './registry.js';
import { requireRoleText } from './role-text.js';
import { closeWorkerPane } from './slot.js';
import { readStopMark, removeStopMark } from './stop-mark.js';

/**
 * The one path that starts a worker (design 4.6): `worker new`, `worker resume`, and later `restart`, `reboot` and the restore
 * after a machine restart all call `launchWorker`, so they apply the same checks, the same proxy rules and the same argument
 * list. The checks come first and the pane comes last: a check that fails starts nothing.
 */

/** The proxy that a session uses. */
export interface ProxyChoice {
  /** The base URL for the launch, or null for no proxy. */
  readonly baseUrl: string | null;
  /** The id, host and port. Safe to print. Null when the session uses no proxy. */
  readonly label: string | null;
  readonly warning?: string;
}

/** Which proxy a setting asks for, and how the messages name that setting and the command to run again. */
export interface ProxyWish {
  /** The id of the proxy, or `none`. */
  readonly id: string;
  /** The config key that holds the id, as a person reads it. */
  readonly setting: string;
  /** The command that a person runs again after the fix, without the program name: for example `start`. */
  readonly retry: string;
}

/** The config with proxy `none` for the session and for each worker, or null when it uses no proxy. */
const withoutProxies = (config: FactoryConfig): FactoryConfig | null => {
  const { session, workers } = config.core;
  const ids = [session.proxy, ...Object.values(workers).map(({ proxy }) => proxy)];
  if (ids.every((id) => id === values.noProxy)) return null;
  const direct = Object.entries(workers).map(([id, worker]) => [id, { ...worker, proxy: values.noProxy }]);
  return {
    ...config,
    core: { ...config.core, session: { ...session, proxy: values.noProxy }, workers: Object.fromEntries(direct) },
  };
};

/**
 * The config for the launches of a run. The proxies count only in the own local file of the user (`isOwnLocalFile`). In another file
 * each session starts with no proxy, and one warning says so. A run calls this once, before its first launch.
 */
export const withOwnProxies = async (deps: Deps, home: string, config: FactoryConfig): Promise<FactoryConfig> => {
  const direct = withoutProxies(config);
  if (direct === null) return config;
  if (await isOwnLocalFile(deps, home)) return config;
  deps.warn(`The sessions start without a proxy. A proxy counts only when git does not track ${files.localConfig}.`);
  return direct;
};

/**
 * The health answers of one run, by proxy id. A launch that gets the answers of its run asks each proxy once: the next launch of
 * the run, for the same proxy, reads the answer that is here. The launches of one run go one after the other.
 */
export type ProxyAnswers = Map<string, ProxyHealth>;

export const newProxyAnswers = (): ProxyAnswers => new Map();

/** The proxy of the session: `session.proxy` of the config. */
export const sessionProxyWish = (config: FactoryConfig, retry: string = commands.start): ProxyWish => ({
  id: config.core.session.proxy,
  setting: `${keys.root.session}.${keys.session.proxy}`,
  retry,
});

/** The proxy of one worker: its own entry in `workers` of the config when it has one, else the proxy of the session. */
export const workerProxyWish = (config: FactoryConfig, workerId: string, retry: string): ProxyWish => {
  const own = Object.hasOwn(config.core.workers, workerId) ? config.core.workers[workerId] : undefined;
  return own === undefined
    ? sessionProxyWish(config, retry)
    : { id: own.proxy, setting: `${keys.root.workers}.${workerId}.${keys.worker.proxy}`, retry };
};

/** The health of a named proxy: the answer of the run, else one health call that goes into `answers`. */
const proxyHealthOf = async (deps: Deps, proxy: ProxyConfig, answers: ProxyAnswers | undefined): Promise<ProxyHealth> => {
  const health = answers?.get(proxy.id) ?? (await checkProxyHealth(deps, proxy));
  answers?.set(proxy.id, health);
  return health;
};

/**
 * The proxy of a session, by the rules of design 4.6: only a proxy that the config names, and only when it answers. The id `none` is
 * the id of no proxy, and the config defines each other id that it uses. A proxy that does
 * not answer gives a warning and no proxy. It is a stop only when the config sets `on_fail` to `stop`. With `answers`, a proxy that the
 * run asked before is not asked again.
 */
export const chooseProxy = async (
  deps: Deps,
  config: FactoryConfig,
  wish: ProxyWish = sessionProxyWish(config),
  answers?: ProxyAnswers,
): Promise<CliResult<ProxyChoice>> => {
  const proxy = config.core.proxies.find((candidate) => candidate.id === wish.id);
  if (proxy === undefined) return ok({ baseUrl: null, label: null });
  const health = await proxyHealthOf(deps, proxy, answers);
  if (health.up) return ok({ baseUrl: proxy.base_url, label: health.label });
  if (proxy.on_fail === values.onFail[0]) {
    return failure(
      `${health.label} does not answer`,
      `Start the proxy, or set ${wish.setting} to ${values.noProxy} for the session. Then run "${commandText(wish.retry)}" again.`,
    );
  }
  return ok({ baseUrl: null, label: null, warning: `${health.label} does not answer, so the session starts without a proxy.` });
};

/** The answer of the call before the pane: the launch starts with its prompt, with no prompt, or it makes no pane. */
export type PaneGo = 'with-prompt' | 'without-prompt' | 'no-pane';

/** A pane that a launch made and marked: what a later look at it needs, and the warnings of the launch up to that point. */
export interface LaunchedPane {
  readonly look: LaunchConfirmRequest;
  readonly warnings: readonly string[];
}

export interface WorkerLaunchRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  readonly config: FactoryConfig;
  /** The id and folder of the worker. The pane starts in this folder. */
  readonly worker:
    | Pick<CopyWorkerRecord, typeof workerRecord.keys.id | typeof workerRecord.keys.project | 'workCopy' | 'folder'>
    | FolderWorkerRecord;
  /** The id of the earlier session to resume: a UUID. Absent for a new worker. */
  readonly resumeId?: string;
  /** One positional prompt for the session. */
  readonly prompt?: string;
  /** The command that a person runs again after a fix of the proxy, without the program name: for example `worker new`. */
  readonly retry: string;
  /** The answers of the run, for the proxy check. Absent: this launch asks its proxy by itself. */
  readonly proxyAnswers?: ProxyAnswers;
  /**
   * True: a stop mark that holds stops this launch, and the launch removes no mark, also not one that later work cancelled (a
   * recovery and a refresh). Absent: the launch ends the stop and removes the mark.
   */
  readonly keepStopped?: true;
  /**
   * Called one time, before the pane, after the last checks. `launchedAt` is a time before the program starts. The panes and the
   * stop mark are read again after the call, so a call can be followed by no pane.
   */
  readonly beforePane?: (launchedAt: Date) => Promise<PaneGo>;
  /** Called one time after the pane has its worker mark, before the check of the launch. */
  readonly onPane?: (pane: LaunchedPane) => void;
}

export interface WorkerLaunch {
  /** The id of the pane that runs the worker, for example `%7`. */
  readonly paneId: string;
  /** The id, host and port of the proxy, or null for a launch with no proxy. Safe to print. */
  readonly proxy: string | null;
  /** The warnings that can wait for the output of the command: a proxy that did not answer, and panes that are not tiled. */
  readonly warnings: readonly string[];
  /** For a launch with a prompt, true when an own hook after SessionStart confirms the line. */
  readonly lineConfirmed?: boolean;
  /** True when the settings link prevented a hook check. */
  readonly noHookCheck?: true;
  /** The absolute path of the old settings kept by this launch of a folder worker, when it kept one. */
  readonly settingsBackup?: string;
  /** The keys of the user values that the launch replaced and kept in that backup. */
  readonly settingsReplaced?: readonly string[];
}

export { requireWorkerFolder, resumeLine } from './folder.js';

/** The way out of a failed launch, for the end of a remedy line: start the worker again. */
const tryAgain = (workerId: string): string => `"${resumeCommand(workerId)}" to try again`;

/**
 * The remedy for a split that failed. The usual cause is a window with no room: every split halves one pane, and a window that is
 * tiled less often than it is split runs out of room. `layout` makes the window if it is missing and tiles it, and then the
 * worker starts again with `worker resume`.
 */
const splitRemedy = (workerId: string): string =>
  `Run "${commandText(commands.layout)}" to make the window ${tmuxNames.windowWorkers} and tile its panes. ` +
  `Then run "${resumeCommand(workerId)}".`;

/** The worker that a launch is about to give a pane, and whether a stop mark holds the launch back. */
interface LaunchTarget {
  readonly home: string;
  readonly session: string;
  readonly workerId: string;
  readonly keepStopped: boolean;
}

/**
 * The last checks before the pane. They change nothing. The panes are read again: a live pane of the worker stops the launch, so one
 * conversation has one process. A launch with `keepStopped` (a recovery or a refresh) then reads the stop mark, and a mark stops it:
 * a person can stop the worker during the run. A window of one tmux call stays: a stop that comes while tmux makes the pane can be lost.
 */
const lastChecks = async (deps: Deps, request: LaunchTarget): Promise<CliResult<void>> => {
  const { home, workerId, keepStopped } = request;
  const live = await readLivePanesOf(deps, request);
  if (!live.ok) return live;
  if (live.value.length > 0) {
    return failure(
      `the ${roles.worker} ${workerId} has a live pane already: ${live.value.join(', ')}. No pane starts`,
      `Look at the pane in tmux. End it, then run ${tryAgain(workerId)}.`,
    );
  }
  if (keepStopped && (await readStopMark(deps, home, workerId)).kind !== 'none') {
    return codedFailure(stopMarkHolds, `a stop mark holds the ${roles.worker} ${workerId}. No pane starts`);
  }
  return ok(undefined);
};

/** A launch with no `keepStopped` ends the stop of the worker: the mark goes. When the mark can not be removed, no pane starts. */
const endStop = async (deps: Deps, home: string, workerId: string): Promise<CliResult<void>> => {
  const removed = await removeStopMark(deps, home, workerId);
  if (removed.ok) return removed;
  const { stoppedFile } = workerPathsOf(home, workerId);
  return failure(
    `cannot remove the stop mark ${stoppedFile}, so no pane starts: ${removed.error.message}`,
    `Remove ${stoppedFile}. Then run ${tryAgain(workerId)}.`,
  );
};

/** Makes the pane in the workers window and returns its id. */
const startPane = async (
  deps: Deps,
  session: string,
  workerId: string,
  workCopy: string,
  command: readonly string[],
): Promise<CliResult<string>> => {
  const args = splitWorkerPaneArgs({ id: session, cwd: workCopy, command });
  if (!args.ok) return failure(args.error);
  const made = await tmuxStep(deps, args.value);
  if (!made.ok) {
    // A call that ran and exited with a code is the failure that `layout` can fix. Any other error keeps its own kind and remedy.
    const ranAndFailed = made.error.kind === 'failure' && made.error.hint === undefined;
    return ranAndFailed ? failure(made.error.message, splitRemedy(workerId)) : made;
  }
  const paneId = made.value.trim();
  return isPaneId(paneId) ? ok(paneId) : failure(`${toolNames.tmux} ${args.value[0]} did not print a pane id`);
};

/**
 * Tiles the panes of the workers window, so that the next split finds room: each split halves one pane, and a window that is never
 * tiled holds only a few panes. A tile that fails is a warning, not a failure: the worker runs, and `layout` tiles the window later.
 */
const tilePanes = async (deps: Deps, session: string): Promise<readonly string[]> => {
  const tiled = await tmuxStep(deps, tileWorkersArgs(session));
  return tiled.ok
    ? []
    : [
        `The panes of the window ${tmuxNames.windowWorkers} are not tiled: ${tiled.error.message}. ` +
          `Run "${commandText(commands.layout)}" to tile them.`,
      ];
};

/**
 * Sets the worker mark on the pane. A pane that runs with no mark is a pane that no later command finds, so a failure closes
 * the pane that this launch made, by its id, and the failure names the result. A program can end at once, and tmux then removes
 * the pane before the mark: the close finds no pane, and the failure is the same as for a pane that ended after the start
 * (`paneFailure`), because that is what happened. The text "stays open" is only for a pane that tmux still has.
 */
const markPane = async (deps: Deps, request: PaneFailureRequest): Promise<CliResult<void>> => {
  const { paneId, workerId } = request;
  const set = await tmuxStep(deps, setPaneOptionArgs(paneId, tmuxNames.optionWorker, workerId));
  if (set.ok) return ok(undefined);
  const closed = await closePane(deps, paneId);
  if (closed.ok && closed.value === 'gone') return paneFailure(request, 'gone');
  return closed.ok
    ? failure(`${set.error.message}, so the pane ${paneId} was closed`, `Run ${tryAgain(workerId)}.`)
    : failure(
        `${set.error.message}, and the pane ${paneId} stays open with no ${roles.worker} mark`,
        `Close the pane with "${toolNames.tmux} kill-pane -t ${paneId}". Then run ${tryAgain(workerId)}.`,
      );
};

/**
 * Starts the program of a worker in a new pane of the workers window, in its work copy or its folder of the user. In order:
 * 1. the folder check (`requireWorkerFolder`): the folder must be there, because tmux starts the program in another folder when it is
 *    not, and it reports no error;
 * 2. the role text, which must have no fault (exit 1). The launch does not wait for the first session start, so this
 *    check is where a launch with no role text fails, before any pane;
 * 3. the proxy of the worker, with its health check;
 * 4. the argument list, with auto mode, the resume id when there is one, the session name and the prompt when there is one;
 * 5. the hook settings of that folder, which bring the role text to the session: an entry that is not there is written. A line says
 *    when the user turned every hook off there, and the launch goes on;
 * 6. a read of the panes, where a live pane of the worker stops the launch. With `keepStopped`, a stop mark stops the launch too
 *    (`lastChecks`). Without it, the stop mark is then removed (`endStop`);
 * 7. the call of `beforePane`, which can take the prompt away or stop the launch. The checks of `lastChecks` run again after the
 *    call, because a person can act while it runs. Then the pane, and the worker mark on the pane id. The argument list with no
 *    prompt is built at step 4 too, so no fault of the argument list can come after the call;
 * 8. the tile of the workers window, so that the next launch finds room (a failed tile is a warning);
 * 9. the wait for the pane to prove itself (`confirmLaunch`): the pane must still run the launch after the first wait. A resume
 *    needs an own SessionStart, or a later launch event if it has a prompt. A pane that ends is exit 1. A resume that the line
 *    does not confirm is exit 3 with "resume not confirmed". A pane that then shows a folder trust question gets a remedy that
 *    names the pane and `watch`, and a pane that shows another dialog gets a remedy that names the pane and `worker summon`.
 *    Each of the two has its own failure code. Nothing is typed or undone: the pane stays for a person to read.
 * The caller makes the record, and the work copy if there is one, and it checks that the tmux session is its own.
 */
export const launchWorker = async (deps: Deps, request: WorkerLaunchRequest): Promise<CliResult<WorkerLaunch>> => {
  const { home, config, worker, resumeId, prompt } = request;
  const workerId = worker.id;
  const folder = workerFolderOf(worker);
  const promptInput = prompt === undefined ? {} : { prompt };
  const checked = await requireWorkerFolder(deps, worker, request.retry);
  if (!checked.ok) return checked;
  const role = await requireRoleText(deps, { home, config, retry: resumeCommand(workerId) });
  if (!role.ok) return role;

  const proxy = await chooseProxy(deps, config, workerProxyWish(config, workerId, request.retry), request.proxyAnswers);
  if (!proxy.ok) return proxy;
  const path = deps.env[env.path];
  const argvWith = (input: typeof promptInput) => workerLaunchArgv({
    home,
    nodeId: config.core.node.id,
    workerId,
    effort: config.core.session.effort,
    model: config.core.session.model,
    proxyBaseUrl: proxy.value.baseUrl,
    path: path === undefined || path === '' ? null : path,
    agent: config.core.session.agent,
    ...(resumeId === undefined ? {} : { resumeId }),
    ...input,
  });
  const argv = argvWith(promptInput);
  if (!argv.ok) return failure(argv.error);
  const bare = argvWith({});
  if (!bare.ok) return failure(bare.error);

  const { idle_compaction: idleCompaction } = config.core.session;
  const settings = await settleSessionSettings(deps, {
    home, folder, workerId, command: resumeLine(workerId), idleCompaction,
    ...(worker.folder === undefined ? {} : { folderRecord: worker }),
  });
  if (!settings.ok) return settings;
  const kept = worker.folder !== undefined && settings.value.kind === 'written' ? settings.value.kept : undefined;
  const launchError = (error: CliError): CliResult<never> =>
    err(kept === undefined ? error : withErrorFacts(error, [`A copy of the file is in ${kept.path}.`]));
  // The line comes before the pane, so it shows also when the launch is not confirmed.
  if (settings.value.hooksOff === true) deps.warn(roleText.hooksOff(workerId, settings.value.file));
  const session = config.core.node.id;
  const target: LaunchTarget = { home, session, workerId, keepStopped: request.keepStopped === true };
  const clear = await lastChecks(deps, target);
  if (!clear.ok) return launchError(clear.error);
  if (!target.keepStopped) {
    const ended = await endStop(deps, home, workerId);
    if (!ended.ok) return launchError(ended.error);
  }
  const launchedAt = deps.now();
  const go = (await request.beforePane?.(launchedAt)) ?? 'with-prompt';
  if (go === 'no-pane') return failure(`the launch of the ${roles.worker} ${workerId} stopped before its pane. No pane starts`);
  if (request.beforePane !== undefined) {
    const stillClear = await lastChecks(deps, target);
    if (!stillClear.ok) return launchError(stillClear.error);
  }
  const sent = go === 'with-prompt' ? { words: argv.value, prompt: promptInput } : { words: bare.value, prompt: {} };
  const pane = await startPane(deps, session, workerId, folder, sent.words);
  if (!pane.ok) return launchError(pane.error);
  const paneRequest = { home, paneId: pane.value, workerId, resuming: resumeId !== undefined };
  const marked = await markPane(deps, paneRequest);
  if (!marked.ok) return launchError(marked.error);
  const tileWarnings = await tilePanes(deps, session);
  const hookCheck = settings.value.kind === 'not-written' ? { noHookCheck: true as const } : {};
  const warnings = [...(proxy.value.warning === undefined ? [] : [proxy.value.warning]), ...tileWarnings];
  const project = config.recipe.projects.find((candidate) => candidate.id === worker.project);
  const look: LaunchConfirmRequest = {
    ...paneRequest,
    ...(worker.folder === undefined ? {} : { folder }),
    ...(project === undefined ? {} : { clone: cloneOf(home, project) }),
    ...hookCheck,
    agent: config.core.session.agent,
    launchedAt,
    ...sent.prompt,
  };
  request.onPane?.({ look, warnings });
  const confirmed = await confirmLaunch(deps, look);
  if (!confirmed.ok) return launchError(confirmed.error);
  return ok({
    paneId: pane.value,
    proxy: proxy.value.label,
    warnings,
    ...(kept === undefined ? {} : { settingsBackup: kept.path, settingsReplaced: kept.replaced }),
    ...hookCheck,
    ...confirmed.value,
  });
};

export interface WorkerResumeRequest extends WorkerLaunchRequest {
  /** The panes of the worker whose programs ended. They are closed, by id, before the launch. */
  readonly deadPanes?: readonly BoundPane[];
}

/**
 * Starts a stopped worker again: closes the old panes of the worker whose programs ended, then launches (`launchWorker`, which
 * waits for the pane to prove itself). `resumeId` is the id of an earlier session that the caller has checked: the caller
 * decides what a bad id means. `worker resume` starts a new conversation without `resumeId` and warns. A recovery, a restart and
 * a refresh start nothing for a worker with no id that passed the strict check. Each caller drops the id of a session
 * that never got a prompt (`chooseConversation`). The caller has checked the root, the tools and the tmux session (`prepareLaunch`), and that no pane
 * of the worker runs.
 */
export const resumeWorker = async (deps: Deps, request: WorkerResumeRequest): Promise<CliResult<WorkerLaunch>> => {
  const { deadPanes = [], ...launch } = request;
  if (deadPanes.length > 0 && launch.worker.folder !== undefined) {
    const checked = await requireWorkerFolder(deps, launch.worker, launch.retry);
    if (!checked.ok) return checked;
  }
  for (const pane of deadPanes) {
    const closed = await closeWorkerPane(deps, launch.config.core.node.id, pane.paneId);
    if (!closed.ok) return closed;
  }
  return launchWorker(deps, launch);
};
