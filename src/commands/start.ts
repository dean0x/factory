import { resolve } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import type { CommandOutput, OutLine } from '../cli/output.js';
import { ignoredKeysLine } from '../config/ignored.js';
import { loadConfig } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { HookSettingsOutcome } from '../core/claude-settings.js';
import type { AttachedEnd, Deps } from '../core/deps.js';
import { locateHomeFolder } from '../core/home.js';
import { err, ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { toolNames } from '../core/tools.js';
import { launchArgv } from '../launch/argv.js';
import { runHomeTrust } from '../launch/home-trust.js';
import {
  attachArgs,
  attachHint,
  killSessionArgs,
  startSteps,
  switchArgs,
  type TmuxArgs,
} from '../launch/tmux.js';
import { coordinatorEnded, requireOwnSession, sessionExists, tmuxStep } from '../launch/tmux-run.js';
import {
  capitalize,
  commands,
  commandText,
  env,
  flags,
  flagText,
  launchConfirm,
  places,
  privateFile,
  program,
  roles,
  schemaIds,
  setupFileOf,
  tmuxNames,
  values,
  type CommandName,
} from '../names.js';
import { layoutOf } from '../state/layout.js';
import { coordinatorSettingsOf, settleSessionSettings } from '../state/session-settings.js';
import { readSetupTexts } from '../state/setup-text.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { SetupTexts } from '../templates/types.js';
import { renderSetupText, repairRootIgnore } from '../upgrade/render.js';
import { keptSetupLine, removedSetupLine } from '../upgrade/retired-blocks.js';
import { coordinatorQuestionWarnings } from '../workers/confirm.js';
import { chooseProxy, newProxyAnswers, sessionProxyWish, withOwnProxies, type ProxyAnswers, type ProxyChoice } from '../workers/launch.js';
import {
  coordinatorResumeOf,
  heldByStopMark,
  noPaneWarning,
  stoppedText,
  workersWithoutPane,
  type ClaimedRun,
  type RecoveryReport,
} from '../workers/recovery.js';
import { roleTextSizeWarning } from '../workers/role-text.js';
import { renderRoleBlocks, requireCoordinatorFolder, requireSessionPath, toolProblems } from './launch-checks.js';
import { comeBackExit } from './recovery-exit.js';
import { reportRoot, scanRoot } from './root-content.js';
import { stoppedChildLines } from './start-children.js';
import {
  absentWorkers,
  bringUpClaimed,
  claimStart,
  finishing,
  finishOpenRows,
  resumeWorkers,
  type BroughtUp,
  type RunningRequest,
  type SecondStart,
  type SessionStart,
} from './start-recovery.js';

export interface StartOptions {
  readonly home: string | undefined;
  readonly dryRun: boolean;
  readonly json?: boolean;
  /** No session that this command starts again gets a line to continue. */
  readonly noContinue?: boolean;
}

/** How the command shows the session to the person: attach, switch the client of tmux, or print how to attach. */
type Reach = 'attach' | 'switch' | 'print';

interface StartPlan {
  readonly proxy: ProxyChoice;
  /** The tmux calls of the start for `resumeId`, with no line. */
  readonly steps: readonly TmuxArgs[];
  /** The tmux calls of the start for another conversation to resume, and for a line to continue. */
  readonly stepsFor: SessionStart['stepsFor'];
  /** The same steps, with the label of the proxy where the URL is. They are safe to print. */
  readonly shown: readonly TmuxArgs[];
  /** A project folder that is missing: the session does not get it. Also the reason that the coordinator does not resume. */
  readonly warnings: readonly string[];
  /** The id of the earlier session of the coordinator that the start resumes, or null for a new conversation. */
  readonly resumeId: string | null;
  /** The pointer of the coordinator that a new conversation replaces: its id and the warning that names it. */
  readonly replaced: { readonly id: string; readonly warning: string } | null;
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
 * Render the setup blocks from the setup files. An unchanged text writes nothing. A setup block that a person edited stays, and a
 * note names the command that puts the text back. A setup block with no text in its setup file goes when it is not edited. The value
 * is the notes, which a real run prints as warnings.
 */
const renderSetupBlocks = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  texts: SetupTexts,
  dryRun: boolean,
): Promise<CliResult<readonly string[]>> => {
  const rendered = await renderSetupText(deps, home, { config, texts, command: commands.start, dryRun });
  if (!rendered.ok) return rendered;
  const size = roleTextSizeWarning(blockTemplatesFor(blockInputOf(config, texts)), commandText(commands.start));
  const notes = [
    ...rendered.value.changed.map((name) =>
      dryRun
        ? `The block ${name} differs from ${setupFileOf(name)}. A real run renders it again.`
        : `The block ${name} was rendered again from ${setupFileOf(name)}.`),
    ...rendered.value.kept.map((name) =>
      `The block ${name} differs from ${setupFileOf(name)}, and ${program} kept it. ` +
        `Run "${commandText(commands.upgrade)}" to put the text of the file back. It keeps the old text in a backup file.`),
    ...rendered.value.removed.map((name) => removedSetupLine(name, dryRun)),
    ...rendered.value.textless.map(keptSetupLine),
    ...(size === null ? [] : [size]),
  ];
  if (!dryRun) for (const note of notes) deps.warn(note);
  return ok(notes);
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
  const { node, session } = config.core;
  const path = deps.env[env.path];
  const launch = launchArgv({
    home,
    stateDir: layoutOf(home).stateDir,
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
 * resumes its newest session when the pointer names a valid line, and else it starts a new conversation (`coordinatorResumeOf`).
 * `answers` holds the proxy answers of the run: the recovery of the workers uses them, so each proxy is asked once.
 */
const planStart = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  answers: ProxyAnswers,
): Promise<CliResult<StartPlan>> => {
  const { coordinatorDir } = layoutOf(home);
  // The slot pane starts this program. A path that is not known gives no pane that works, and a made-up path starts another program.
  const [programFile, ...programRest] = deps.programArgv;
  if (programFile === undefined) {
    return failure(`${program} does not know the path of its own program, so it cannot start the board pane`);
  }
  const proxy = await chooseProxy(deps, config, sessionProxyWish(config), answers);
  if (!proxy.ok) return proxy;
  const { core, recipe } = config;
  const projects = await presentProjects(deps, home, recipe.projects);
  if (!projects.ok) return projects;
  const resume = await coordinatorResumeOf(deps, home);
  const stepsOf = async (
    proxyBaseUrl: string | null, resumeId: string | null, prompt?: string,
  ): Promise<CliResult<readonly TmuxArgs[]>> => {
    const request = { home, config, proxyBaseUrl, resumeId, ...(prompt === undefined ? {} : { prompt }) };
    const launch = await coordinatorLaunchWords(deps, request, projects.value.folders);
    if (!launch.ok) return launch;
    const steps = startSteps({ id: core.node.id, home, coordinatorDir, launch: launch.value, program: [programFile, ...programRest] });
    return steps.ok ? steps : failure(steps.error);
  };
  const steps = await stepsOf(proxy.value.baseUrl, resume.resumeId);
  if (!steps.ok) return steps;
  const shown = await stepsOf(proxy.value.label === null ? null : `<${proxy.value.label}>`, resume.resumeId);
  if (!shown.ok) return shown;
  return ok({
    proxy: proxy.value,
    steps: steps.value,
    stepsFor: (resumeId, prompt) => stepsOf(proxy.value.baseUrl, resumeId, prompt),
    shown: shown.value,
    warnings: [...projects.value.warnings, ...(resume.warning === null ? [] : [resume.warning])],
    resumeId: resume.resumeId,
    replaced: resume.unusedId === undefined || resume.warning === null ? null : { id: resume.unusedId, warning: resume.warning },
  });
};

/** What `start` finds and does for a session that runs already. */
interface RunningSession {
  /** The recorded workers with no live pane that this run does not start. */
  readonly withoutPane: readonly string[];
  /** The workers of `withoutPane` that a stop mark holds. */
  readonly stopped: readonly string[];
  /** True when the program of the coordinator pane has ended. */
  readonly ended: boolean;
  readonly second: SecondStart;
}

/**
 * What `start` does for a session that runs already. It finishes the open rows of the recovery record (`finishOpenRows`). Then it
 * warns once about the other recorded workers that have no live pane and no stop mark: it never resumes them, because a worker that
 * was stopped on purpose stays stopped. A fault of the list of the workers is a warning.
 */
const checkRunningSession = async (deps: Deps, request: RunningRequest): Promise<RunningSession> => {
  const { home, config } = request;
  const session = config.core.node.id;
  const missing = await workersWithoutPane(deps, home, session);
  if (!missing.ok) deps.warn(`The ${roles.worker}s are not checked: ${missing.error.message}. ${missing.error.hint ?? ''}`.trimEnd());
  const ids = missing.ok ? missing.value : [];
  const stopped: string[] = [];
  for (const id of ids) {
    if (await heldByStopMark(deps, home, id)) stopped.push(id);
  }
  // A session that runs already can hold a coordinator pane that stays after its program ended.
  const ended = await coordinatorEnded(deps, session);
  const idle = ids.filter((id) => !stopped.includes(id));
  const second = await finishOpenRows(deps, { ...request, idle, coordinatorEnded: ended });
  const left = idle.filter((id) => !second.planned.includes(id) && !second.elsewhere.includes(id));
  if (left.length > 0) deps.warn(noPaneWarning(left));
  return { withoutPane: ids.filter((id) => !second.planned.includes(id)), stopped, ended, second };
};

/** What the start of a new session needs: the plan, and the run of the record or null for none. */
interface NewSession {
  readonly home: string;
  readonly config: FactoryConfig;
  readonly answers: ProxyAnswers;
  readonly plan: StartPlan;
  readonly run: ClaimedRun | null;
}

const formerCoordinatorOf = ({ replaced }: StartPlan): { readonly formerCoordinatorId?: string } =>
  replaced === null ? {} : { formerCoordinatorId: replaced.id };

/**
 * Make the session of the plan and recover its coordinator and its workers. With a run, the record decides the conversation and the
 * line of each session. With none, no session gets a line, nothing is stored and the pane of the coordinator is not looked at here.
 */
const bringUp = async (deps: Deps, { home, config, answers, plan, run }: NewSession): Promise<CliResult<BroughtUp>> => {
  const id = config.core.node.id;
  if (run !== null) {
    const session: SessionStart = { stepsFor: plan.stepsFor, run: (steps) => startSession(deps, id, steps) };
    return bringUpClaimed(deps, { home, config, answers, run, session });
  }
  const started = await startSession(deps, id, plan.steps);
  if (!started.ok) return started;
  const workers = await resumeWorkers(deps, { home, config, proxyAnswers: answers, run, ...formerCoordinatorOf(plan) });
  return ok({ workers, coordinator: null, ended: false });
};

/** True when the coordinator resumes its earlier conversation: with no look at its pane, when its launch resumes one. */
const coordinatorIsResumed = (plan: StartPlan, { coordinator }: BroughtUp): boolean =>
  coordinator === null ? plan.resumeId !== null : coordinator.result === 'back';

/** The warning of a coordinator that the look finds at a question or a dialog. */
const waitWarnings = ({ coordinator }: BroughtUp): readonly string[] =>
  coordinator?.result === 'waits' ? [coordinator.warning] : [];

/** What `startAgain` made: the session, the coordinator that resumes, and the workers that run again. */
export interface RestartedSession {
  /** The id, host and port of the proxy of the session, or null for none. Safe to print. */
  readonly proxy: string | null;
  readonly coordinatorResumed: boolean;
  /** True when the pane of the new coordinator does not run its program any more. */
  readonly coordinatorEnded: boolean;
  /** The workers by what happened, or null when the workers could not be listed. */
  readonly workers: RecoveryReport | null;
  /** The sessions that did not come back, for `comeBackExit`. */
  readonly absent: readonly boolean[];
  /** The warnings of the plan (a missing project folder, a coordinator that is not resumed, a proxy that does not answer) and of a folder question. */
  readonly warnings: readonly string[];
}

/**
 * Makes the session of the node and recovers its coordinator and its workers: the steps of `start` after its checks and before
 * the person reaches the session. The caller has made the checks of the root and the tools, and the session does not run. `reboot`
 * calls this after it ended the session. `answers` holds the proxy answers of the run, so each proxy is asked once. `run` is the
 * record that the caller claimed, or null for none. This call marks a claimed run as done.
 */
export const startAgain = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  answers: ProxyAnswers,
  run: ClaimedRun | null,
): Promise<CliResult<RestartedSession>> =>
  finishing(deps, home, run, async (): Promise<CliResult<RestartedSession>> => {
    const plan = await planStart(deps, home, config, answers);
    if (!plan.ok) return plan;
    const { proxy, warnings, replaced } = plan.value;
    // The hook of the new conversation replaces the pointer, so the unused id shows before the session starts.
    if (replaced !== null) deps.warn(replaced.warning);
    const brought = await bringUp(deps, { home, config, answers, plan: plan.value, run });
    if (!brought.ok) return brought;
    const questions = run === null
      ? await coordinatorQuestionWarnings(deps, { home, config }, launchConfirm.attempts)
      : waitWarnings(brought.value);
    // A run with no record has had no look at its coordinator.
    const ended = brought.value.ended ||
      (run === null && questions.length === 0 && (await coordinatorEnded(deps, config.core.node.id)));
    const { workers } = brought.value;
    return ok({
      proxy: proxy.label,
      coordinatorResumed: !ended && coordinatorIsResumed(plan.value, brought.value),
      coordinatorEnded: ended,
      workers: workers?.report ?? null,
      absent: [...absentWorkers(workers), ...absentCoordinator(brought.value, questions, ended)],
      warnings: [
        ...warnings.filter((warning) => warning !== replaced?.warning),
        ...(proxy.warning === undefined ? [] : [proxy.warning]),
        ...questions,
      ],
    });
  });

/** The line about the coordinator that resumes. A reboot gives the same line. */
export const coordinatorResumeLine = (): OutLine => text(`The ${roles.coordinator} resumes its earlier conversation.`);

/** The lines about the recovery: the coordinator that resumes, and the workers that run again. A start that resumes nothing says nothing. */
const recoveryLines = (coordinatorResumed: boolean, recovery: RecoveryReport | null): readonly OutLine[] => [
  ...(coordinatorResumed ? [coordinatorResumeLine()] : []),
  ...(recovery === null || recovery.resumed.length === 0 ? [] : [text(`Resumed the ${roles.worker}s: ${recovery.resumed.join(', ')}.`)]),
  ...(recovery === null || recovery.started.length === 0 ? [] : [text(`Started with a new conversation: ${recovery.started.join(', ')}.`)]),
  ...(recovery?.stopped ?? []).map((id) => text(stoppedText(id))),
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

/** The hook settings of the coordinator folder, as the config wants them. `command` is the command that a person runs again after a stop. */
const settleHook = (
  deps: Deps, home: string, config: FactoryConfig, command: CommandName, dryRun: boolean,
): Promise<CliResult<HookSettingsOutcome>> =>
  settleSessionSettings(deps, coordinatorSettingsOf(home, command, config.core.session.idle_compaction), dryRun);

/**
 * The steps of `start` that change a file before it launches the coordinator: the managed blocks rendered again when out of
 * date (design 4.8), and the hook settings of the coordinator. A command that starts the coordinator itself without `start`
 * (`reboot` outside the session) runs them before its first stop, so a stop in these steps leaves the session as it is.
 */
export const renderStartFiles = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  command: CommandName,
): Promise<CliResult<void>> => {
  const folder = await requireCoordinatorFolder(deps, home);
  if (!folder.ok) return folder;
  const blocks = await renderRoleBlocks(deps, home, config, false);
  if (!blocks.ok) return blocks;
  const hook = await settleHook(deps, home, config, command, false);
  return hook.ok ? ok(undefined) : hook;
};

/** The lines of a dry run about the hook settings: the change that a real run makes, or none when the entries are in place. */
const hookLines = (hook: HookSettingsOutcome): readonly OutLine[] =>
  hook.kind === 'would-write' ? [...hook.change.split('\n').map(text), text('A real run writes this change.')] : [];

/** What a person does about a coordinator that has ended in a session that runs. `status` gives it too. */
export const coordinatorEndedRemedy = (id: string, home: string): string =>
  `Remove the session with "${commandLine(killSessionArgs(id))}". ` +
  `Then run "${commandText(commands.start)} ${flagText(flags.home)} ${shellWord(home)}" again.`;

/** The warning for a session whose coordinator pane stays after its program ended, with the remedy. A reboot gives the same lines. */
export const coordinatorEndedLines = (id: string, home: string): readonly OutLine[] => [
  { level: 'warn', text: `The ${roles.coordinator} of the session ${id} has ended.` },
  text(`The window ${tmuxNames.windowView} shows why. ${coordinatorEndedRemedy(id, home)}`),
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
  /** Notes about the files of the config, for example a local file that others can read. */
  readonly notes: readonly string[];
}): CommandOutput => {
  const { home, id, exists, how, problems, plan, hook, notes } = input;
  const last = reachArgs(how, id);
  const shown = [...(plan?.shown ?? []), ...(last === null ? [] : [last])].map(commandLine);
  const proxy = plan?.proxy.label ?? null;
  return {
    lines: [
      text('Dry run: no session starts and no file changes.'),
      text(`${capitalize(places.folder)}: ${home}`),
      ...problems.map((problem): OutLine => ({ level: 'warn', text: `${problem}. A real run stops here.` })),
      ...hookLines(hook),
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

/** The coordinator of a new session that did not come back, for `comeBackExit`: true when it waits at a question or a dialog. */
const absentCoordinator = (brought: BroughtUp, questions: readonly string[], ended: boolean): readonly boolean[] => {
  if (questions.length > 0) return [true];
  return ended || brought.coordinator?.result === 'not-back' ? [false] : [];
};

export const runStart = async (
  deps: Deps,
  options: StartOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const located = await locateHomeFolder(deps, options.home, commands.start);
  if (!located.ok) return located;
  const home = located.value;
  // A folder that tmux can not name stops the run before its first change.
  const named = requireSessionPath(home);
  if (!named.ok) return named;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const id = loaded.value.core.node.id;
  const { dryRun } = options;
  const ignored = ignoredKeysLine(loaded.value.ignored);
  if (ignored !== null) deps.warn(ignored);

  // A setup file that can not be used stops the run (exit 1) before the first write, so it changes no file.
  const setupTexts = await readSetupTexts(deps, layoutOf(home), commands.start);
  if (!setupTexts.ok) return setupTexts;
  // The root checks come before the tool check, the proxy health request and any launch, also in a dry run. The repair of the ignore
  // file comes first, so a finding names only what the repair did not fix. A finding is a warning, and the command goes on.
  for (const note of await repairRootIgnore(deps, home, commands.start, dryRun)) deps.warn(note);
  reportRoot(deps, await scanRoot(deps, home, loaded.value));
  // The managed blocks come after the root checks and before any tool check, proxy request or launch, also in a dry run.
  const folder = await requireCoordinatorFolder(deps, home);
  if (!folder.ok) return folder;
  const blocks = await renderRoleBlocks(deps, home, loaded.value, dryRun);
  if (!blocks.ok) return blocks;
  // The setup blocks come after the link rule of the coordinator file.
  const setupNotes = await renderSetupBlocks(deps, home, loaded.value, setupTexts.value, dryRun);
  if (!setupNotes.ok) return setupNotes;

  // The tools are checked also in a dry run.
  const problems = await toolProblems(deps, !dryRun);
  if (!dryRun && problems.length > 0) {
    return failure(
      problems.join('. '),
      `Run "${commandText(commands.doctor)} ${flagText(flags.home)} ${home}" to check the tools.`,
    );
  }

  // The hook settings of the coordinator come after the root checks and the tool check, and before the session lookup and any
  // launch. Any error of the writer is a stop with its own exit code.
  const hook = await settleHook(deps, home, loaded.value, commands.start, dryRun);
  if (!hook.ok) return hook;

  // The folder of the review results stays when a worker is freed. A real run makes it before the session lookup and any launch. The
  // state folder is there already.
  if (!dryRun) {
    const reviews = await deps.fs.mkdirOne(layoutOf(home).reviewsDir, privateFile.folderMode);
    if (!reviews.ok) return reviews;
  }

  const exists = await sessionExists(deps, id);
  if (exists && !dryRun) {
    const own = await requireOwnSession(deps, id, home);
    if (!own.ok) return own;
  }
  // Only a new coordinator needs a launch plan. Worker recovery shares the proxy answers of the run.
  const answers = newProxyAnswers();
  const config = exists ? loaded.value : await withOwnProxies(deps, home, loaded.value);
  const plan = exists ? null : await planStart(deps, home, config, answers);
  if (plan !== null && !plan.ok) return plan;
  const planned = plan === null ? null : plan.value;
  const how = reachOf(deps);

  if (dryRun) {
    return ok(dryRunOutput({ home, id, exists, how, problems, plan: planned, hook: hook.value, notes: [...blocks.value, ...setupNotes.value] }));
  }

  // The recovery runs only for a session that this run made, and before the person is in the session.
  let up: { readonly brought: BroughtUp; readonly resumed: boolean; readonly claimed: boolean } | null = null;
  if (planned !== null) {
    // The person goes into the session, so these warnings must show before it starts.
    for (const warning of planned.warnings) deps.warn(warning);
    if (planned.proxy.warning !== undefined) deps.warn(planned.proxy.warning);
    if (options.json !== true) await runHomeTrust(deps, home, loaded.value.core.session.agent);
    const claim = await claimStart(deps, {
      home, nodeId: id, noContinue: options.noContinue === true, ...formerCoordinatorOf(planned),
    });
    if (!claim.ok) return claim;
    const run = claim.value;
    const brought = await finishing(deps, home, run, () => bringUp(deps, { home, config, answers, plan: planned, run }));
    if (!brought.ok) return brought;
    up = { brought: brought.value, resumed: coordinatorIsResumed(planned, brought.value), claimed: run !== null };
  }
  const running = planned === null
    ? await checkRunningSession(deps, { home, config, answers, noContinue: options.noContinue === true })
    : null;
  // A parent names each child that does not run, while the person still reads this terminal.
  for (const line of await stoppedChildLines(deps, config.core.children, registry)) deps.note(line);
  const attached = await reach(deps, how, id);
  if (!attached.ok) return attached;
  // A new session with no record has had no look at its coordinator, so give it time to show a question. The attach call
  // returns only after the person leaves.
  const questionChecks = up !== null && how !== 'attach' ? launchConfirm.attempts : 1;
  const questions = up?.claimed === true
    ? waitWarnings(up.brought)
    : await coordinatorQuestionWarnings(deps, { home, config }, questionChecks);
  const unlooked = up !== null && !up.claimed && how !== 'attach' && questions.length === 0;
  const ended = (running?.ended ?? false) || (up?.brought.ended ?? false) || (unlooked && (await coordinatorEnded(deps, id)));
  const absent = up === null
    ? running?.second.absent ?? []
    : [...absentWorkers(up.brought.workers), ...absentCoordinator(up.brought, questions, ended)];
  const report = (up === null ? running?.second.run : up.brought.workers)?.report ?? null;
  const withoutPane = running?.withoutPane ?? [];
  // A second start gives `workers` only when it had a part in a worker.
  const launched = up !== null || (running?.second.planned.length ?? 0) > 0;

  return ok({
    lines: [
      ...(up === null
        ? []
        : [text(`Started the session ${id} in ${home}. The ${roles.coordinator} runs in the window ${tmuxNames.windowView}.`)]),
      ...recoveryLines(up?.resumed ?? false, report),
      ...(running?.stopped ?? []).map((worker) => text(stoppedText(worker))),
      ...(ended ? coordinatorEndedLines(id, home) : []),
      text(arrivalText(how, attached.value, id)),
    ],
    json: {
      schema: schemaIds.start,
      session: id,
      started: planned !== null,
      attached: attached.value,
      proxy: planned?.proxy.label ?? null,
      ...(up === null ? {} : { coordinatorResumed: up.resumed }),
      ...(launched ? { workers: report } : {}),
      ...(withoutPane.length === 0 ? {} : { workersWithoutPane: withoutPane }),
      ...(ended ? { coordinatorEnded: true } : {}),
    },
    warnings: questions,
    // A person who was in the session has seen what did not come back.
    ...comeBackExit(how === 'attach' ? [] : absent),
  });
};
