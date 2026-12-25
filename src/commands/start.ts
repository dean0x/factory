import { resolve } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import type { CommandOutput, OutLine } from '../cli/output.js';
import { loadConfig, readNodeIdentity, settleLocalMode } from '../config/load.js';
import { fixedGuardKeyWarnings, type FactoryConfig } from '../config/schema.js';
import { declinedHookText, ensureHookSettings, noConsentRemedy, ownDenyRulesOf, type HookSettingsOutcome, type HookSettingsRequest } from '../core/claude-settings.js';
import type { AttachedEnd, Deps } from '../core/deps.js';
import type { GuardReadState } from '../core/guard-records.js';
import { guardReadOf } from '../core/guard-source.js';
import { guardValuesFor, isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { guardsFor } from '../guards/registry.js';
import { readHookSettings } from '../workers/session-checks.js';
import { gitVersionProblem, requireStateConfigListable } from '../core/git.js';
import { locateHomeFolder } from '../core/home.js';
import { warnInstructionFiles } from '../core/instruction-files.js';
import { err, ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { toolNames } from '../core/tools.js';
import { launchArgv } from '../launch/argv.js';
import { runHomeTrust } from '../launch/home-trust.js';
import { attachArgs, attachHint, killSessionArgs, startSteps, switchArgs, type TmuxArgs } from '../launch/tmux.js';
import { coordinatorEnded, requireOwnSession, sessionExists, tmuxStep } from '../launch/tmux-run.js';
import {
  blockNames,
  capitalize,
  commands,
  commandLines,
  commandText,
  guardStartWords,
  guardDenyWords,
  guardIds,
  env,
  flags,
  flagText,
  hookSessions,
  idleCompactionKeyPath,
  places,
  program,
  roles,
  schemaIds,
  setupFileOf,
  tmuxNames,
  values,
  type CommandName,
} from '../names.js';
import { guardWarning } from '../state/guard.js';
import { layoutOf } from '../state/layout.js';
import { ensureReviewsFolder } from '../state/reviews-folder.js';
import { claimActiveMachine, markNamesThisMachine } from '../state/active-machine.js';
import type { RecipeRegistry } from '../recipes/index.js';
import type { SetupTexts } from '../templates/types.js';
import { renderSetupText } from '../upgrade/render.js';
import { chooseProxy, newProxyAnswers, sessionProxyWish, type ProxyAnswers, type ProxyChoice } from '../workers/launch.js';
import {
  coordinatorResumeOf,
  noPaneWarning,
  recoverWorkers,
  workersWithoutPane,
  type RecoveryReport,
  type RecoveryRun,
} from '../workers/recovery.js';
import { renderRoleBlocks, requireConfirmedPrefix, requireCoordinatorFolder, toolProblems } from './launch-checks.js';
import { failsOnlyOnSetup, requireRootClean, rootNotices, scanRoot, withSetupAccepted } from './root-content.js';
import { acceptReason, settleSetup } from './setup-check.js';

export interface StartOptions {
  readonly home: string | undefined;
  readonly dryRun: boolean;
  readonly json?: boolean;
  /** True when the person gave the yes flag. It is the consent to the change of the hook settings. */
  readonly yes: boolean;
}

/** How the command shows the session to the person: attach, switch the client of tmux, or print how to attach. */
type Reach = 'attach' | 'switch' | 'print';

interface StartPlan {
  readonly proxy: ProxyChoice;
  readonly steps: readonly TmuxArgs[];
  /** The same steps, with the label of the proxy where the URL is. They are safe to print. */
  readonly shown: readonly TmuxArgs[];
  /** A project folder that is missing: the session does not get it. Also the reason that the coordinator does not resume. */
  readonly warnings: readonly string[];
  /** The id of the earlier session of the coordinator that the start resumes, or null for a new conversation. */
  readonly resumeId: string | null;
}

const missingProjectWarning = (path: string): string =>
  `The project folder ${path} is missing, so the session does not get it. Clone the repo of the project into that folder.`;

/**
 * The project folders that exist, and a warning for each one that does not. A received factory lists projects whose
 * folders can be missing, and a folder that is not there must not go into the session as a folder that it can read.
 */
const presentProjects = async (
  deps: Deps,
  home: string,
  projects: readonly { readonly path: string }[],
): Promise<CliResult<{ readonly folders: readonly string[]; readonly warnings: readonly string[] }>> => {
  const folders: string[] = [];
  const warnings: string[] = [];
  for (const project of projects) {
    const folder = resolve(home, project.path);
    const kind = await deps.fs.stat(folder);
    if (!kind.ok) return kind;
    if (kind.value === 'dir') folders.push(folder);
    else warnings.push(missingProjectWarning(folder));
  }
  return ok({ folders, warnings });
};

/** A tmux call as a person could type it, for the dry run. */
const commandLine = (args: TmuxArgs): string => [toolNames.tmux, ...args].map(shellWord).join(' ');

/**
 * Render the setup blocks again after the owner accepted a change: the texts are the bytes that the acceptance hashed. A
 * setup block that a person edited stays, and a notice names the command that puts the text back.
 */
const renderAcceptedSetup = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  texts: SetupTexts,
): Promise<CliResult<void>> => {
  const rendered = await renderSetupText(deps, home, config, texts, commands.start);
  if (!rendered.ok) return rendered;
  if (rendered.value.wrote) deps.warn('Rendered the setup text again from the files that you accepted.');
  for (const name of rendered.value.kept) {
    deps.warn(
      `The block ${name} differs from ${setupFileOf(name)}, and ${program} kept it. ` +
        `Run "${commandText(commands.upgrade)}" to put the accepted text back. It keeps the old text in a backup file.`,
    );
  }
  return ok(undefined);
};

interface CoordinatorLaunchRequest {
  readonly home: string;
  readonly config: FactoryConfig;
  readonly proxyBaseUrl: string | null;
  readonly resumeId: string | null;
  readonly prompt?: string;
}

/** Builds the coordinator launch. Start can reuse the project folders that it already checked for warnings. */
export const coordinatorLaunchWords = async (
  deps: Deps,
  { home, config, proxyBaseUrl, resumeId, prompt }: CoordinatorLaunchRequest,
  projectFolders?: readonly string[],
): Promise<CliResult<readonly string[]>> => {
  let folders = projectFolders;
  if (folders === undefined) {
    const projects = await presentProjects(deps, home, config.recipe.projects);
    if (!projects.ok) return projects;
    folders = projects.value.folders;
  }
  const { coordinatorDir, stateDir } = layoutOf(home);
  const { node, session } = config.core;
  const path = deps.env[env.path];
  const launch = launchArgv({
    home,
    coordinatorDir,
    stateDir,
    sessionId: node.id,
    effort: session.effort,
    model: session.model,
    proxyBaseUrl,
    path: path === undefined || path === '' ? null : path,
    agent: session.agent,
    projects: folders,
    ...(resumeId === null ? {} : { resumeId }),
    ...(prompt === undefined ? {} : { prompt }),
  });
  return launch.ok ? launch : failure(launch.error);
};

/**
 * The tmux calls that start the session, once with the real proxy URL and once with the label of the proxy. The coordinator
 * resumes its newest session when the pointer passes the owner check, and else it starts a new conversation (`coordinatorResumeOf`).
 * `answers` holds the proxy answers of the run: the recovery of the workers uses them, so each proxy is asked once.
 */
const planStart = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  answers: ProxyAnswers,
  guards: GuardValues,
): Promise<CliResult<StartPlan>> => {
  const { coordinatorDir } = layoutOf(home);
  // The slot pane starts this program. A path that is not known gives no pane that works, and a made-up path starts another program.
  const [programFile, ...programRest] = deps.programArgv;
  if (programFile === undefined) {
    return failure(`${program} does not know the path of its own program, so it cannot start the board pane`);
  }
  const proxy = await chooseProxy(deps, config, sessionProxyWish(config), answers, guards);
  if (!proxy.ok) return proxy;
  const { core, recipe } = config;
  const projects = await presentProjects(deps, home, recipe.projects);
  if (!projects.ok) return projects;
  const resume = await coordinatorResumeOf(deps, home, core.node.id);
  const stepsFor = async (proxyBaseUrl: string | null): Promise<CliResult<readonly TmuxArgs[]>> => {
    const launch = await coordinatorLaunchWords(deps, { home, config, proxyBaseUrl, resumeId: resume.resumeId }, projects.value.folders);
    return launch.ok
      ? ok(startSteps({ id: core.node.id, home, coordinatorDir, launch: launch.value, program: [programFile, ...programRest] }))
      : launch;
  };
  const steps = await stepsFor(proxy.value.baseUrl);
  if (!steps.ok) return steps;
  const shown = await stepsFor(proxy.value.label === null ? null : `<${proxy.value.label}>`);
  if (!shown.ok) return shown;
  return ok({
    proxy: proxy.value,
    steps: steps.value,
    shown: shown.value,
    warnings: [...projects.value.warnings, ...(resume.warning === null ? [] : [resume.warning])],
    resumeId: resume.resumeId,
  });
};

/** What `start` did after it made the session: the workers that it resumed, skipped and could not start, or null when it could not list them. */
type Recovery = RecoveryReport | null;

/**
 * What `start` does after it made the session, and only then: the mark of the active machine, then each recorded worker. The mark
 * comes first, so the warning about another active machine shows before any worker runs. A fault is a warning and the exit code
 * stays 0, with one exception: a git that can not list its config scopes stops the run (exit 1) before any worker runs. `runStart`
 * makes that check before it makes the session, so the claim meets the fault only for a caller that did not.
 */
const recoverSession = async (deps: Deps, home: string, config: FactoryConfig, answers: ProxyAnswers, guards: GuardValues | undefined): Promise<CliResult<RecoveryRun | null>> => {
  const claimed = await claimActiveMachine(deps, home);
  if (!claimed.ok) return claimed;
  const recovered = await recoverWorkers(deps, { home, config, proxyAnswers: answers, guards });
  if (recovered.ok) return ok(recovered.value);
  deps.warn(`The ${roles.worker}s are not resumed: ${recovered.error.message}. ${recovered.error.hint ?? ''}`.trimEnd());
  return ok(null);
};

/** A session that runs already, with the values of the launch checks and the proxy answers of the run. */
interface RunningRequest {
  readonly home: string;
  readonly session: string;
  readonly config: FactoryConfig;
  readonly guards: GuardValues;
  readonly proxyAnswers: ProxyAnswers;
}

/** What `start` did for the workers of a session that runs already: the workers that it named, and the recovery of them, or null. */
interface RunningCheck {
  readonly withoutPane: readonly string[];
  readonly recovery: RecoveryReport | null;
}

/**
 * What `start` does for a session that runs already: it claims the mark of the active machine when the mark does not name this
 * machine, and then it warns once about the recorded workers that have no live pane. While the guard of spend is on, it never
 * resumes a worker, because a worker that was stopped on purpose stays stopped. While it is off, those workers resume as the recovery
 * resumes them. A fault is a warning, and the exit code stays 0, with the same one exception as `recoverSession`.
 */
const checkRunningSession = async (deps: Deps, run: RunningRequest): Promise<CliResult<RunningCheck>> => {
  const { home, session } = run;
  if (!(await markNamesThisMachine(deps, home))) {
    const claimed = await claimActiveMachine(deps, home);
    if (!claimed.ok) return claimed;
  }
  const missing = await workersWithoutPane(deps, home, session);
  if (!missing.ok) {
    deps.warn(`The ${roles.worker}s are not checked: ${missing.error.message}. ${missing.error.hint ?? ''}`.trimEnd());
    return ok({ withoutPane: [], recovery: null });
  }
  if (missing.value.length === 0) return ok({ withoutPane: [], recovery: null });
  if (isGuardOn(run.guards, guardIds.spend)) {
    deps.warn(noPaneWarning(missing.value));
    return ok({ withoutPane: missing.value, recovery: null });
  }
  const { config, guards, proxyAnswers } = run;
  const recovered = await recoverWorkers(deps, { home, config, guards, proxyAnswers, running: { session, ids: missing.value } });
  if (recovered.ok) return ok({ withoutPane: [], recovery: recovered.value.report });
  deps.warn(`The ${roles.worker}s are not resumed: ${recovered.error.message}. ${recovered.error.hint ?? ''}`.trimEnd());
  return ok({ withoutPane: missing.value, recovery: null });
};

/** What `startAgain` made: the session, the coordinator that resumes, and the workers that run again. */
export interface RestartedSession {
  /** The id, host and port of the proxy of the session, or null for none. Safe to print. */
  readonly proxy: string | null;
  readonly coordinatorResumed: boolean;
  /** The workers by what happened, or null when the workers could not be listed. */
  readonly workers: RecoveryReport | null;
  /** The workers of `workers.failed` whose new pane waits on a folder trust question. */
  readonly waitsOnTrust: readonly string[];
  /** The warnings of the plan: a project folder that is missing, a coordinator that is not resumed, a proxy that does not answer. */
  readonly warnings: readonly string[];
}

/**
 * The git checks that come before a session is made: git is 2.26 or later, and it can list the config scopes of the state folder.
 * The claim of the active machine stops on the second fault, after the session was made, and the session would stay with no one
 * attached. A caller that makes a session calls this before its first change. `runStart` makes the same two checks inside its own
 * tool check, because a dry run names them as problems.
 */
export const requireSessionGit = async (deps: Deps, home: string, command: CommandName): Promise<CliResult<void>> => {
  const gitFault = await gitVersionProblem(deps);
  if (gitFault !== null) {
    return failure(gitFault, `Run "${commandText(commands.doctor)} ${flagText(flags.home)} ${shellWord(home)}" to check the tools.`);
  }
  return requireStateConfigListable(deps, layoutOf(home).stateDir, command);
};

/**
 * Makes the session of the node and recovers its coordinator and its workers: the steps of `start` after its checks and before
 * the person reaches the session. The caller has made the checks of the root and the tools and of git (`requireSessionGit`), and
 * the session does not run. `reboot` calls this after it ended the session. `answers` holds the proxy answers of the run, so each
 * proxy is asked once.
 */
export const startAgain = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  answers: ProxyAnswers,
  guards: GuardValues,
): Promise<CliResult<RestartedSession>> => {
  const plan = await planStart(deps, home, config, answers, guards);
  if (!plan.ok) return plan;
  const started = await startSession(deps, config.core.node.id, plan.value.steps);
  if (!started.ok) return started;
  const workers = await recoverSession(deps, home, config, answers, guards);
  if (!workers.ok) return workers;
  const { proxy, resumeId, warnings } = plan.value;
  return ok({
    proxy: proxy.label,
    coordinatorResumed: resumeId !== null,
    workers: workers.value?.report ?? null,
    waitsOnTrust: workers.value?.waitsOnTrust ?? [],
    warnings: [...warnings, ...(proxy.warning === undefined ? [] : [proxy.warning])],
  });
};

/**
 * The line about the coordinator that resumes. Its earlier conversation can hold the text of an older block, so the line says
 * that the conversation must follow the current rules. A reboot gives the same line.
 */
export const coordinatorResumeLine = (): OutLine =>
  text(
    `The ${roles.coordinator} resumes its earlier conversation. ` +
      `It must follow the current rules of the ${blockNames.coordinator} block.`,
  );

/** The line that names the workers that run again, or no line. */
const resumedLines = (recovery: Recovery): readonly OutLine[] =>
  recovery === null || recovery.resumed.length === 0 ? [] : [text(`Resumed the ${roles.worker}s: ${recovery.resumed.join(', ')}.`)];

/** The lines about the recovery: the coordinator that resumes, and the workers that run again. A start that resumes nothing says nothing. */
const recoveryLines = (plan: StartPlan, recovery: Recovery): readonly OutLine[] => [
  ...(plan.resumeId === null ? [] : [coordinatorResumeLine()]),
  ...resumedLines(recovery),
];

const reachOf = (deps: Deps): Reach => {
  if (!(deps.stdinIsTTY && deps.stdoutIsTTY)) return 'print';
  return (deps.env['TMUX'] ?? '') === '' ? 'attach' : 'switch';
};

/** The tmux call of a reach, or null when the command only prints. */
const reachArgs = (how: Reach, id: string): TmuxArgs | null => {
  switch (how) {
    case 'attach':
      return attachArgs(id);
    case 'switch':
      return switchArgs(id);
    case 'print':
      return null;
    default: {
      const unreachable: never = how;
      return unreachable;
    }
  }
};

/** The text of the failure when the attach did not end with exit code 0. */
const attachFailureText = (end: AttachedEnd): string => {
  switch (end.kind) {
    case 'code':
      return `${toolNames.tmux} attach ended with exit code ${end.code}`;
    case 'signal':
      return `${toolNames.tmux} was stopped by ${end.signal}`;
    case 'limit':
      return `${toolNames.tmux} was stopped at the time limit`;
    case 'spawn':
      return `cannot run ${toolNames.tmux}: ${end.code}`;
    default: {
      const unreachable: never = end;
      return unreachable;
    }
  }
};

/** Bring the person to the session. The result is true when the person is in the session now. */
const reach = async (deps: Deps, how: Reach, id: string): Promise<CliResult<boolean>> => {
  const args = reachArgs(how, id);
  if (args === null) return ok(false);
  if (how === 'switch') {
    const switched = await tmuxStep(deps, args);
    return switched.ok ? ok(true) : switched;
  }
  const attached = await deps.runAttached(toolNames.tmux, args);
  return attached.kind === 'code' && attached.code === 0 ? ok(true) : failure(attachFailureText(attached));
};

/** Remove the session after a failed step, and say what happened. A session that is gone needs no removal. */
const cleanUpSession = async (deps: Deps, id: string): Promise<string> => {
  if (!(await sessionExists(deps, id))) {
    return (
      `The session ${id} is gone. The ${roles.coordinator} probably ended at once, or the ${toolNames.tmux} server stopped. ` +
      `Run ${toolNames.claude} in this shell to read its error.`
    );
  }
  const removed = await tmuxStep(deps, killSessionArgs(id));
  return removed.ok
    ? `The session ${id} was removed.`
    : `The session ${id} stays: remove it with "${commandLine(killSessionArgs(id))}".`;
};

/** Run the start steps. After the first step the session exists, so a later failure removes it again. */
const startSession = async (deps: Deps, id: string, steps: readonly TmuxArgs[]): Promise<CliResult<void>> => {
  for (const [index, args] of steps.entries()) {
    const done = await tmuxStep(deps, args);
    if (done.ok) continue;
    if (index === 0) return done;
    const outcome = await cleanUpSession(deps, id);
    return err({ ...done.error, message: `${done.error.message}. ${outcome}` });
  }
  return ok(undefined);
};

const text = (line: string): OutLine => ({ level: 'text', text: line });

/**
 * Makes sure that the hook settings of the coordinator are in place, with the consent rules of `start`. A no on a terminal
 * window goes on without the hook and prints the notice. `command` is the command that asks, and the remedy of a stop names it.
 * With no terminal window and no consent, a change of the idle compaction value alone does not stop the command.
 */
const settleHook = async (
  deps: Deps,
  home: string,
  request: {
    readonly yes: boolean;
    readonly dryRun: boolean;
    readonly command: CommandName;
    readonly idleCompaction: boolean;
  },
): Promise<CliResult<HookSettingsOutcome>> => {
  const folder = layoutOf(home).coordinatorDir;
  const deny = await ownDenyRulesOf(deps, home, folder);
  if (!deny.ok) return deny;
  const settings: HookSettingsRequest = {
    folder,
    home,
    session: hookSessions.coordinator,
    ...request,
    deny: { rules: deny.value.rules, add: false },
  };
  const hook = await ensureHookSettings(deps, settings, 'return-outcome');
  if (!hook.ok) return hook;
  if (hook.value.kind === 'no-consent') {
    const remedy = noConsentRemedy(deps, { ...settings, command: commands.upgrade }, true, await guardValuesFor(deps, settings.home));
    deps.warn(
      `The value of ${idleCompactionKeyPath} is not written to ${hook.value.file}, because no terminal window can ask. ` +
        `${remedy} The session starts as before.`,
    );
  }
  if (hook.value.kind === 'declined') deps.warn(declinedHookText(hook.value, request.command));
  return hook;
};

/**
 * The steps of `start` that change a file before it launches the coordinator: the managed blocks rendered again when out of
 * date (design 4.8), and the hook settings of the coordinator. A command that starts the coordinator itself without `start`
 * (`reboot` outside the session) runs them before its first stop, so a stop in these steps leaves the session as it is. The
 * command has no yes flag, so the hook settings need an answer on a terminal window when they are not in place.
 */
export const renderStartFiles = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  command: CommandName,
  guards: GuardReadState,
): Promise<CliResult<void>> => {
  const confirmed = requireConfirmedPrefix(config, guards);
  if (!confirmed.ok) return confirmed;
  const folder = await requireCoordinatorFolder(deps, home);
  if (!folder.ok) return folder;
  const blocks = await renderRoleBlocks(deps, home, config, false);
  if (!blocks.ok) return blocks;
  const hook = await settleHook(deps, home, { yes: false, dryRun: false, command, idleCompaction: config.core.session.idle_compaction });
  return hook.ok ? ok(undefined) : hook;
};

/** The lines of a dry run about the hook settings: the change that a real run makes, or none when the entries are in place. */
const hookLines = (hook: HookSettingsOutcome, yes: boolean): readonly OutLine[] =>
  hook.kind === 'would-write'
    ? [
        ...hook.change.split('\n').map(text),
        text(yes ? 'A real run writes this change.' : 'A real run asks before it writes this change.'),
      ]
    : [];

/** The warning for a session whose coordinator pane stays after its program ended, with the remedy. */
const coordinatorEndedLines = (id: string, home: string): readonly OutLine[] => [
  { level: 'warn', text: `The ${roles.coordinator} of the session ${id} has ended.` },
  text(
    `The window ${tmuxNames.windowView} shows why. Remove the session with "${commandLine(killSessionArgs(id))}". ` +
      `Then run "${commandText(commands.start)} ${flagText(flags.home)} ${shellWord(home)}" again.`,
  ),
];

/** The last line of the output: where the person is now, or how to get to the session. */
const arrivalText = (how: Reach, arrived: boolean, id: string): string => {
  if (!arrived) return `Session ${id} runs. Attach with: ${attachHint(id)}`;
  if (how === 'switch') return `Switched to the session ${id}.`;
  return `Left the session ${id}. It still runs.`;
};

const dryRunOutput = (input: {
  readonly home: string;
  readonly id: string;
  readonly exists: boolean;
  readonly how: Reach;
  readonly problems: readonly string[];
  readonly plan: StartPlan | null;
  /** What the check of the hook settings found. */
  readonly hook: HookSettingsOutcome;
  /** True when the person gave the yes flag. */
  readonly yes: boolean;
  /** Notes about the files of the config, for example a local file that others can read. */
  readonly notes: readonly string[];
}): CommandOutput => {
  const { home, id, exists, how, problems, plan, hook, yes, notes } = input;
  const last = reachArgs(how, id);
  const shown = [...(plan?.shown ?? []), ...(last === null ? [] : [last])].map(commandLine);
  const proxy = plan?.proxy.label ?? null;
  return {
    lines: [
      text('Dry run: no session starts and no file changes.'),
      text(`${capitalize(places.folder)}: ${home}`),
      ...problems.map((problem): OutLine => ({ level: 'warn', text: `${problem}. A real run stops here.` })),
      ...hookLines(hook, yes),
      text(
        exists
          ? `The session ${id} runs already. A real run checks that it belongs to this ${places.folder}.`
          : `The session ${id} does not run. A real run starts it.`,
      ),
      ...(plan === null ? [] : [text(`Proxy: ${proxy ?? values.noProxy}`)]),
      ...(shown.length === 0
        ? [text(`Session ${id} runs. Attach with: ${attachHint(id)}`)]
        : [text('Calls:'), ...shown.map((line) => text(`  ${line}`))]),
    ],
    json: { schema: schemaIds.start, session: id, started: false, attached: false, proxy, dryRun: true, calls: shown },
    warnings: [...notes, ...(plan?.warnings ?? []), ...(plan?.proxy.warning === undefined ? [] : [plan.proxy.warning])],
    failed: false,
  };
};

const guardSummary = async (deps: Deps, home: string, config: FactoryConfig, state: GuardReadState): Promise<readonly OutLine[]> => {
  const off = guardsFor(config.entry).filter((guard) => state.values[guard.id] === 'off');
  const parts = [
    ...(off.length === 0 ? [] : [guardStartWords.off(off.length), guardStartWords.harm(off.filter((guard) => guard.harm).length)]),
    ...config.core.proxies.filter((proxy) => proxy.on_fail === 'direct').map((proxy) => guardStartWords.directProxy(proxy.id)),
    ...state.unmatched.map(guardStartWords.unmatched),
    ...(state.prefix === null ? [`${guardStartWords.noPrefixRecord}; run "${commandText(commandLines.guardConfirm)}"`] : []),
  ];
  const settings = await readHookSettings(deps, home, layoutOf(home).coordinatorDir);
  if (settings.ok && settings.value.state === 'plain' && settings.value.missingDeny.length > 0) {
    parts.push(`${guardDenyWords.missing} ${guardDenyWords.remedy}`);
  }
  return parts.length === 0 ? [] : [{ level: 'text', text: `${guardStartWords.prefix} ${parts.join('; ')}` }];
};

export const runStart = async (
  base: Deps,
  options: StartOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  // The registration check of the lookup keeps a config file of a cloned repo out: its proxy would get the requests of
  // the session. A config that does not pass it is a stop here, before any proxy check or launch.
  const located = await locateHomeFolder(
    base,
    options.home,
    (readDeps, folder) => readNodeIdentity(readDeps, folder, registry),
    commands.start,
  );
  if (!located.ok) return located;
  const home = located.value.home;
  // The warning about instruction files comes before any change or launch, and it never stops the command.
  await warnInstructionFiles(base, home);
  const loaded = await loadConfig(base, home, registry);
  if (!loaded.ok) return loaded;
  const id = loaded.value.core.node.id;
  const { dryRun } = options;
  // A real run sets a wide mode of the local file back to 600 before it uses the file. A dry run only names the command.
  const notes = await settleLocalMode(base, home, !dryRun);
  if (!notes.ok) return notes;
  // One read of the guard values serves the summary, the render and every step of the run that acts on a guard.
  const { deps, state: guards } = await guardReadOf(base, home, loaded.value, 'always');
  // A key of a fixed guard changes no value, so it is one warning line for each key: the run goes on with the guard on.
  for (const warning of fixedGuardKeyWarnings(loaded.value)) deps.warn(warning);

  // The root checks come before the tool check, the proxy health request and any launch, also in a dry run. A warning is
  // printed and the command goes on. A failure is a stop (exit 4) with one remedy line, and nothing starts.
  const scan = await scanRoot(deps, home, loaded.value);
  for (const notice of rootNotices(scan)) deps.warn(notice);
  // A factory with the delete guard off keeps working, so the guard is one warning line: the exit code stays the same.
  const guardLine = await guardWarning(deps, layoutOf(home).stateDir);
  if (guardLine !== null) deps.warn(guardLine);
  // A change of the setup text is the one stop that a question can end: when it is the only failure, the owner on a terminal
  // window accepts it here. Every other case stops with the line that names the accept command.
  const settled = scan.setup.kind === 'changed' && failsOnlyOnSetup(scan)
    ? await settleSetup(deps, { home, node: id, check: scan.setup, dryRun, reason: acceptReason(commands.start) })
    : null;
  if (settled !== null && !settled.ok) return settled;
  // A saved acceptance with a lock file left is no stop: the run goes on, and the warning names the lock file to remove.
  for (const warning of settled?.value.warnings ?? []) deps.warn(warning);
  const clean = requireRootClean(settled === null ? scan : withSetupAccepted(scan));
  if (!clean.ok) return clean;
  // The managed blocks come after the root checks and before any tool check, proxy request or launch, also in a dry run.
  const confirmed = requireConfirmedPrefix(loaded.value, guards);
  if (!confirmed.ok) return confirmed;
  const folder = await requireCoordinatorFolder(deps, home);
  if (!folder.ok) return folder;
  const blocks = await renderRoleBlocks(deps, home, loaded.value, dryRun);
  if (!blocks.ok) return blocks;
  // The setup blocks come after the link rule of the coordinator file, from the bytes that the acceptance hashed.
  if (settled !== null) {
    const rendered = await renderAcceptedSetup(deps, home, loaded.value, settled.value.texts);
    if (!rendered.ok) return rendered;
  }

  // The tools are checked also in a dry run. The version of git is read there too: it changes nothing, and the doctor check is the same.
  const gitFault = await gitVersionProblem(deps);
  const toolFaults = [...(await toolProblems(deps, !dryRun)), ...(gitFault === null ? [] : [gitFault])];
  if (!dryRun && toolFaults.length > 0) {
    return failure(
      toolFaults.join('. '),
      `Run "${commandText(commands.doctor)} ${flagText(flags.home)} ${home}" to check the tools.`,
    );
  }
  // A git that can not list the config scopes stops the run here, before the hook settings, the session lookup and any launch.
  // A session that this run made would stay, with no one attached, and each next run would stop on the same fault. Every other
  // fault of the state git config is a warning of the claim of the active machine. A dry run names the stop as a problem.
  const listable = await requireStateConfigListable(deps, layoutOf(home).stateDir, commands.start);
  if (!listable.ok && !dryRun) return listable;
  const problems = listable.ok ? toolFaults : [...toolFaults, listable.error.message];

  // The hook settings of the coordinator come after the root checks and the tool check, and before the session lookup and any
  // launch. A no on a terminal window goes on without the hook. Any error of the writer is a stop with its own exit code.
  const hook = await settleHook(deps, home, {
    yes: options.yes,
    dryRun,
    command: commands.start,
    idleCompaction: loaded.value.core.session.idle_compaction,
  });
  if (!hook.ok) return hook;

  // The folder of the review results stays when a worker is freed. A real run makes it before the session lookup and any launch.
  if (!dryRun) {
    const reviews = await ensureReviewsFolder(deps, home);
    if (!reviews.ok) return reviews;
  }

  const exists = await sessionExists(deps, id);
  if (exists && !dryRun) {
    const own = await requireOwnSession(deps, id, home);
    if (!own.ok) return own;
  }
  // Only a new coordinator needs a launch plan. Worker recovery shares the proxy answers of the run.
  const answers = newProxyAnswers();
  const plan = exists ? null : await planStart(deps, home, loaded.value, answers, guards.values);
  if (plan !== null && !plan.ok) return plan;
  const planned = plan === null ? null : plan.value;
  const how = reachOf(deps);

  const summary = await guardSummary(deps, home, loaded.value, guards);
  if (dryRun) {
    const output = dryRunOutput({ home, id, exists, how, problems, plan: planned, hook: hook.value, yes: options.yes, notes: [...notes.value, ...blocks.value] });
    return ok({ ...output, lines: [...output.lines.slice(0, 1), ...summary, ...output.lines.slice(1)] });
  }

  if (planned !== null) {
    if (options.json !== true) await runHomeTrust(deps, home, loaded.value.core.session.agent);
    const started = await startSession(deps, id, planned.steps);
    if (!started.ok) return started;
  }
  // The recovery runs only for a session that this run made, and before the person is in the session.
  const recoveryResult = planned === null ? ok(null) : await recoverSession(deps, home, loaded.value, answers, guards.values);
  if (!recoveryResult.ok) return recoveryResult;
  const recovery = recoveryResult.value?.report ?? null;
  // A session that runs already claims the mark and names the workers that have no pane. It resumes them only while spend is off.
  const runningResult = planned === null
    ? await checkRunningSession(deps, { home, session: id, config: loaded.value, guards: guards.values, proxyAnswers: answers })
    : ok<RunningCheck>({ withoutPane: [], recovery: null });
  if (!runningResult.ok) return runningResult;
  const { withoutPane, recovery: runningRecovery } = runningResult.value;
  // A session that runs already can hold a coordinator pane that stays after its program ended.
  const ended = planned === null && (await coordinatorEnded(deps, id));
  const attached = await reach(deps, how, id);
  if (!attached.ok) return attached;

  return ok({
    lines: [
      ...(planned === null
        ? []
        : [
            text(`Started the session ${id} in ${home}. The ${roles.coordinator} runs in the window ${tmuxNames.windowView}.`),
            ...recoveryLines(planned, recovery),
          ]),
      ...resumedLines(runningRecovery),
      ...(ended ? coordinatorEndedLines(id, home) : []),
      text(arrivalText(how, attached.value, id)),
      ...summary,
    ],
    json: {
      schema: schemaIds.start,
      session: id,
      started: planned !== null,
      attached: attached.value,
      proxy: planned?.proxy.label ?? null,
      ...(planned === null ? {} : { coordinatorResumed: planned.resumeId !== null, workers: recovery }),
      ...(runningRecovery === null ? {} : { workers: runningRecovery }),
      ...(withoutPane.length === 0 ? {} : { workersWithoutPane: withoutPane }),
      ...(ended ? { coordinatorEnded: true } : {}),
    },
    warnings: [...notes.value, ...(planned?.warnings ?? []), ...(planned?.proxy.warning === undefined ? [] : [planned.proxy.warning])],
    failed: false,
  });
};
