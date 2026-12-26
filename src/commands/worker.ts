import { join, relative, resolve } from 'node:path';
import { isUtcTime } from '../board/decision-record.js';
import { boardWorkItems } from '../board/work-items.js';
import { failure, safetyRefusal, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import { durationMinutes, isSlug } from '../config/primitives.js';
import type { FactoryConfig } from '../config/schema.js';
import { hookSettingsPlaceOf, requireCheckoutSettings, requireHookTarget } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { addWorkTree, branchExists, isWorkTreeRoot } from '../core/git.js';
import { locateHomeFolder } from '../core/home.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { writeInFolder } from '../core/safe-write.js';
import { shellWord } from '../core/shell-word.js';
import {
  commandLines,
  commands,
  commandText,
  dirs,
  files,
  flags,
  flagText,
  homeTrustWords,
  maxEchoChars,
  program,
  roles,
  schemaIds,
  summonLimits,
  tmuxNames,
  workerCommands,
  workerHold,
  workerRecord,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { dismissLine } from '../workers/dismiss.js';
import { readAssignment } from '../workers/assignment.js';
import { ensureCloneExclude } from '../workers/exclude.js';
import { holdOf, markWords, writeHold } from '../workers/hold.js';
import { chooseConversation, type ConversationChoice } from '../workers/conversation.js';
import { launchWorker, requireWorkerFolder, resumeLine, resumeWorker, type WorkerLaunch } from '../workers/launch.js';
import { gatherMachine, machineWarnings } from '../workers/machine.js';
import { readOwnLastSeen } from '../workers/last-seen.js';
import type { BoundPane } from '../workers/panes.js';
import { branchOf, readWorkerRecord, requireRecord, workCopyOf, writeWorkerRecord } from '../workers/registry.js';
import { checkRelayIds, relayOutput, relayWorker } from '../workers/relay.js';
import { parseReset, resetOutput, resetWorker } from '../workers/reset.js';
import { requireRoleText } from '../workers/role-text.js';
import { readWorkerPanes, summonWorker } from '../workers/slot.js';
import { stopWorker, type StopOutcome } from '../workers/stop.js';
import { resolveUsageTarget, type UsageCall, type UsageTargetOptions } from '../workers/usage-target.js';
import { watchOutput, watchWorkers } from '../workers/watch.js';
import { localBoardOf } from './board-open.js';
import { prepareLaunch } from './launch-checks.js';
import { syncUsageAfterChange } from './usage-trigger.js';
import { runWorkerList } from './worker-list.js';

export interface WorkerOptions extends UsageTargetOptions {
  /** The words after the command: the subcommand, then its arguments. */
  readonly words: readonly string[];
  readonly home: string | undefined;
  /** The id of the project of a new worker. */
  readonly project: string | undefined;
  /** The full path of an existing folder for a new worker. */
  readonly folder?: string | undefined;
  /** The text of the time flag of a summon, `<n>m` or `<n>h`. Undefined: the default time. */
  readonly duration: string | undefined;
  /** True when the person gave the clear flag. Only a reset reads it. Absent: false. */
  readonly clear?: boolean;
  /** True when the person gave the compact flag. Only a reset reads it. Absent: false. */
  readonly compact?: boolean;
  /** The exact id of a closed request. Only `relay` reads it. */
  readonly decision?: string | undefined;
  /** The path of the assignment file of a new worker. Only `new` reads it. Absent: the worker has no assignment. */
  readonly assignment?: string | undefined;
  /** The ids of `--ready`: workers that the watch waits for after a block. Only `watch` reads them. Absent: none. */
  readonly ready?: readonly string[];
  /** The text of `--since`: a time that the watch has to start from. Only `watch` reads it. Absent: no such time. */
  readonly since?: string | undefined;
}

const SUBCOMMANDS = Object.values(workerCommands).join(', ');

const needsUsage = (what: string): CliResult<never> =>
  usageError(what, `Run "${commandText(commands.worker)} ${flagText(flags.help)}".`);

const text = (line: string): OutLine => ({ level: 'text', text: line });

/** The same error with this remedy line. */
const withHint = (error: CliError, hint: string): CliError => ({ ...error, hint });

const newCopyArgs = (id: string, project: string): string =>
  `${commandLines.workerNew} ${id} ${flagText(flags.project)} ${project}`;

const newLine = (id: string, project: string): string => commandText(newCopyArgs(id, project));

const newFolderArgs = (id: string, folder: string): string =>
  `${commandLines.workerNew} ${id} ${flagText(flags.in)} ${shellWord(folder)}`;

interface NewCopyPlan {
  readonly id: string;
  readonly project: string;
  /** The clone of the project: the work copy is a work tree of its repo. */
  readonly clone: string;
  readonly workCopy: string;
  readonly branch: string;
  readonly folder?: never;
}

interface NewFolderPlan {
  readonly id: string;
  readonly folder: string;
}

type NewWorkerPlan = NewCopyPlan | NewFolderPlan;

/** The factory folder of the command: the folder of the option, or the one that the current folder is in. */
const locateNode = async (deps: Deps, options: WorkerOptions, registry: RecipeRegistry): Promise<CliResult<string>> => {
  const located = await locateHomeFolder(
    deps,
    options.home,
    (readDeps, folder) => readNodeIdentity(readDeps, folder, registry),
    commands.worker,
  );
  return located.ok ? ok(located.value.home) : located;
};

/** A folder of the work copies that exists must be a folder. A link is a stop of the link rule before this check. */
const requireFolder = async (deps: Deps, path: string, shown: string, again: string): Promise<CliResult<void>> => {
  const kind = await deps.fs.lstat(path);
  if (!kind.ok) return kind;
  if (kind.value === null || kind.value === 'dir') return ok(undefined);
  return safetyRefusal(`${shown} is not a folder, so ${program} does not use it`, `Move it away, then run "${again}" again.`);
};

const requireNewId = (config: FactoryConfig, id: string, again: string): CliResult<void> => {
  if (!isSlug(id)) {
    return usageError(
      `the ${roles.worker} id ${JSON.stringify(id)} is not a slug`,
      `Use a-z, 0-9 and hyphen, at most 40 characters, with no hyphen at the start. Then run "${again}" again.`,
    );
  }
  const hint = `Choose another id. Then run "${again}" again.`;
  if (id === config.core.node.id) return usageError(`the id ${id} is the id of this ${roles.node}`, hint);
  if (config.core.children.some((child) => child.id === id)) {
    return usageError(`the id ${id} is the id of a child of this ${roles.node}`, hint);
  }
  return ok(undefined);
};

const requireUnusedRecord = async (deps: Deps, home: string, id: string, hint: string): Promise<CliResult<void>> => {
  const record = await readWorkerRecord(deps, home, id);
  if (!record.ok) return record;
  if (record.value.state === 'valid') return usageError(`the ${roles.worker} id ${id} has a record already`, hint);
  if (record.value.state === 'invalid') {
    return usageError(`the ${roles.worker} id ${id} has a record that is not valid: ${record.value.reason}`, hint);
  }
  return ok(undefined);
};

const planFolder = async (deps: Deps, home: string, plan: NewFolderPlan): Promise<CliResult<NewFolderPlan>> => {
  const { id, folder } = plan;
  const checked = await requireWorkerFolder(deps, home, plan, newFolderArgs(id, folder));
  if (!checked.ok) return checked;
  const linked = await requireNoLinks(deps, home, [workerPathsOf(home, id).dir]);
  if (!linked.ok) return linked;
  const hint = `Choose another id. Then run "${commandText(newFolderArgs('ID', folder))}" again.`;
  const unused = await requireUnusedRecord(deps, home, id, hint);
  return unused.ok ? ok(plan) : unused;
};

/** Check the project, the paths of the copy and its record, and the branch before the first write. */
const planCopy = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  id: string,
  projectId: string,
): Promise<CliResult<NewCopyPlan>> => {
  const project = config.recipe.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) {
    const listed = config.recipe.projects.map((candidate) => candidate.id);
    return usageError(
      `the project ${JSON.stringify(projectId)} is not listed in the config of this ${roles.node}`,
      `${listed.length === 0 ? `The config lists no project` : `The listed projects are: ${listed.join(', ')}`}. Run "${newLine(id, 'PROJECT')}" with a listed project.`,
    );
  }

  const layout = layoutOf(home);
  const clone = resolve(home, project.path);
  const projectCopies = join(layout.workCopiesDir, project.id);
  const workCopy = workCopyOf(home, project.id, id);
  const again = newLine(id, project.id);
  const linked = await requireNoLinks(deps, home, [clone, workerPathsOf(home, id).dir, workCopy]);
  if (!linked.ok) return linked;
  for (const [path, shown] of [
    [layout.workCopiesDir, dirs.workCopies],
    [projectCopies, join(dirs.workCopies, project.id)],
  ] as const) {
    const folder = await requireFolder(deps, path, shown, again);
    if (!folder.ok) return folder;
  }

  const another = `Choose another id. Then run "${newLine('ID', project.id)}" again.`;
  const unused = await requireUnusedRecord(deps, home, id, another);
  if (!unused.ok) return unused;
  const taken = await deps.fs.lstat(workCopy);
  if (!taken.ok) return taken;
  const shownCopy = relative(home, workCopy);
  if (taken.value !== null) return usageError(`the work copy ${shownCopy} exists already`, another);

  if (!(await isWorkTreeRoot(deps, clone))) {
    return failure(
      `the clone of the project ${project.id} (${relative(home, clone)}) is not a git work tree`,
      `Clone the repo of the project into that folder. Then run "${again}" again.`,
    );
  }
  const branch = branchOf(id);
  const exists = await branchExists(deps, clone, branch);
  if (!exists.ok) return exists;
  if (exists.value) return usageError(`the branch ${branch} exists already in the project ${project.id}`, another);
  return ok({ id, project: project.id, clone, workCopy, branch });
};

/** The error with its remedy line and these sentences, in order. */
const withHintParts = (error: CliError, parts: readonly string[]): CliError =>
  withHint(error, [...(error.hint === undefined ? [] : [error.hint]), ...parts].join(' '));

/** The two git commands that remove a work copy and then its branch. Git keeps the branch in use while the work copy exists. */
const removeCopyAndBranch = (plan: NewCopyPlan): string => {
  const git = `git -C ${shellWord(plan.clone)}`;
  return `"${git} worktree remove ${shellWord(plan.workCopy)}" and then "${git} branch -D ${shellWord(plan.branch)}"`;
};

/**
 * The ways to remove a worker: the command that frees it once its branch is pushed, and the steps by hand, which are the way for a
 * branch that is not pushed: the work copy and its branch, then the folder of its record.
 */
const removeByHand = (plan: NewCopyPlan, home: string): string =>
  `After its branch is pushed, ${program} can remove it: run "${commandText(dismissLine(plan.id))}" to see the steps, ` +
  `then add ${flagText(flags.yes)}. ` +
  `To remove the ${roles.worker} by hand, run ${removeCopyAndBranch(plan)}. ` +
  `Then delete the folder ${shellWord(workerPathsOf(home, plan.id).dir)}.`;

/**
 * The error of a step after the work copy, the branch and the record exist. Nothing is undone, and the remedy names the steps that
 * remove the worker by hand. `skipsSetup` is true for a step that ends before the launch: `worker resume` starts the worker then,
 * but it does not make the exclude entry that the failed run did not reach.
 */
const keptCopy = (error: CliError, plan: NewCopyPlan, home: string, skipsSetup: boolean): CliError =>
  withHintParts(error, [
    `Nothing is undone: the work copy, the branch and the record of the ${roles.worker} stay.`,
    ...(skipsSetup
      ? [
          `To start the ${roles.worker}, run "${commandText(resumeLine(plan.id))}". ` +
            'That command does not make the exclude entry again.',
        ]
      : []),
    removeByHand(plan, home),
  ]);

/** The file of the assignment in the inbox folder of a worker. */
const assignmentFileOf = (home: string, id: string): string => join(workerPathsOf(home, id).inboxDir, files.assignment);

/** Copy the text of the assignment into the inbox folder of the worker, which the write of the record made. */
const copyAssignment = (deps: Deps, home: string, id: string, text: string): Promise<CliResult<void>> => {
  const paths = workerPathsOf(home, id);
  return writeInFolder(
    deps,
    { parent: paths.dir, folder: paths.inboxDir, name: files.assignment, mode: workerRecord.fileMode, folderMode: workerRecord.folderMode },
    text,
  );
};

const keptFolder = (error: CliError, { id, folder }: NewFolderPlan): CliError =>
  withHintParts(error, [
    `The record of the ${roles.worker} ${id} and its folder ${folder} stay.`,
    `To start the ${roles.worker}, run "${commandText(resumeLine(id))}".`,
    `To remove the ${roles.worker}, run "${commandText(dismissLine(id))}" to see the steps.`,
  ]);

/** The error of a failed record write: the work copy and the branch exist and have no record, so the remedy is the git commands. */
const keptBareCopy = (error: CliError, plan: NewCopyPlan): CliError =>
  withHintParts(error, [
    `The work copy ${plan.workCopy} and the branch ${plan.branch} stay, and the ${roles.worker} has no record.`,
    `To remove them, run ${removeCopyAndBranch(plan)}.`,
    `Then run "${newLine(plan.id, plan.project)}" again.`,
  ]);

/**
 * The error of a failed record write. The record exists when only its inbox folder failed: the worker is then kept as a whole.
 * With no record, the work copy and the branch are all that stay.
 */
const recordWriteError = async (deps: Deps, home: string, error: CliError, plan: NewWorkerPlan): Promise<CliError> => {
  const written = await readWorkerRecord(deps, home, plan.id);
  if (plan.folder !== undefined) {
    if (written.ok && written.value.state === 'valid') return keptFolder(error, plan);
    return withHintParts(error, [`Check the error. Then run "${commandText(newFolderArgs(plan.id, plan.folder))}" again.`]);
  }
  return written.ok && written.value.state === 'absent' ? keptBareCopy(error, plan) : keptCopy(error, plan, home, false);
};

/** The error of a failed `git worktree add`: git can keep the branch, and after a failed hook it keeps the work copy too. */
const gitKeptHint = (error: CliError, plan: NewCopyPlan): CliError =>
  withHintParts(error, [
    'Fix the cause that git reports.',
    `Git can keep the branch ${plan.branch} and the folder ${plan.workCopy} after a failure.`,
    `To remove what it kept, run ${removeCopyAndBranch(plan)}. Run the first command only if the folder is there.`,
    `Then run "${newLine(plan.id, plan.project)}" again.`,
  ]);

/** Make the record and assignment before the launch. Only a copy worker gets a work tree and an exclude entry. */
const makeWorker = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  plan: NewWorkerPlan,
  assignment: string | null,
): Promise<CliResult<WorkerLaunch>> => {
  const { id, folder } = plan;
  if (folder === undefined) {
    const made = await addWorkTree(deps, plan.clone, plan.branch, plan.workCopy);
    if (!made.ok) return { ...made, error: gitKeptHint(made.error, plan) };
  }
  const record = await writeWorkerRecord(deps, home, folder === undefined
    ? { id, project: plan.project, workCopy: plan.workCopy, branch: plan.branch }
    : { id, folder });
  if (!record.ok) return { ...record, error: await recordWriteError(deps, home, record.error, plan) };
  const kept = (error: CliError, skipsSetup = false): CliError => folder === undefined
    ? keptCopy(error, plan, home, skipsSetup)
    : keptFolder(error, plan);
  if (assignment !== null) {
    const copied = await copyAssignment(deps, home, id, assignment);
    if (!copied.ok) {
      const byHand = `Copy the assignment file by hand to ${shellWord(assignmentFileOf(home, id))}.`;
      return { ...copied, error: kept(withHintParts(copied.error, [byHand]), true) };
    }
  }
  if (folder === undefined) {
    const exclude = await ensureCloneExclude(deps, plan.clone);
    if (!exclude.ok) return { ...exclude, error: keptCopy(exclude.error, plan, home, true) };
  }
  for (const line of machineWarnings(await gatherMachine(deps, home, config.core.limits))) deps.warn(line);
  const launched = await launchWorker(deps, { home, config, worker: record.value, retry: resumeLine(id) });
  return launched.ok ? launched : { ...launched, error: kept(launched.error) };
};

type NewTarget = { readonly folder: string; readonly project?: never } | { readonly project: string; readonly folder?: never };

/** A shell adds a slash to the folder name that it completes. The slashes at the end go. `/` and `//` stay as they are. */
const withoutEndSlashes = (folder: string): string => folder.replace(/(?<=[^/])\/+$/, '');

const newTargetOf = ({ folder, project }: WorkerOptions): CliResult<NewTarget> => {
  if (folder !== undefined && project === undefined) return ok({ folder: withoutEndSlashes(folder) });
  if (project !== undefined && folder === undefined) return ok({ project });
  return needsUsage(`${workerCommands.new} takes exactly one of ${flagText(flags.project)} and ${flagText(flags.in)}`);
};

const newSettingsOutput = (folder: string, launch: WorkerLaunch) => {
  const settingsFile = hookSettingsPlaceOf(folder).file;
  const settingsBackup = launch.settingsBackup ?? null;
  return {
    lines: [
      text(`Settings file: ${settingsFile}.`),
      ...(launch.settingsReplaced === undefined ? [] : [
        text(`Replaced your value of ${launch.settingsReplaced.join(' and ')} in ${settingsFile}.`),
      ]),
      ...(settingsBackup === null ? [] : [text(`Kept the old file in ${settingsBackup}.`)]),
    ],
    json: { settingsFile, settingsBackup },
  };
};

const runNew = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
  target: UsageCall,
): Promise<CliResult<CommandOutput>> => {
  const [id] = args;
  if (args.length !== 1 || id === undefined) {
    return needsUsage(`${workerCommands.new} takes one argument: the id of the ${roles.worker}`);
  }
  const place = newTargetOf(options);
  if (!place.ok) return place;
  const { project, folder } = place.value;
  const argsFor = (workerId: string): string => folder === undefined ? newCopyArgs(workerId, project) : newFolderArgs(workerId, folder);

  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const prepared = await prepareLaunch(deps, home, registry, commandText(commandLines.workerNew));
  if (!prepared.ok) return prepared;
  const { config, notes } = prepared.value;
  const valid = requireNewId(config, id, commandText(argsFor('ID')));
  if (!valid.ok) return valid;
  const planned = folder === undefined ? await planCopy(deps, home, config, id, project) : await planFolder(deps, home, { id, folder });
  if (!planned.ok) return planned;
  const plan = planned.value;
  const again = `${argsFor(id)} ${flagText(flags.assignment)} FILE`;
  const assignment = options.assignment === undefined ? ok(null) : await readAssignment(deps, { home, path: options.assignment, again });
  if (!assignment.ok) return assignment;
  // Every refusal about the settings file comes before the first write. A work copy does not exist yet, so its file is read from the
  // last commit of the clone.
  const idleCompaction = config.core.session.idle_compaction;
  const checked = plan.folder === undefined
    ? await requireCheckoutSettings(deps, plan.clone, { home, folder: plan.workCopy, command: commandLines.workerNew, idleCompaction })
    : await requireHookTarget(deps, { home, folder: plan.folder, command: argsFor(id), idleCompaction, folderWorker: true });
  if (!checked.ok) return checked;
  const role = await requireRoleText(deps, { home, config, retry: commandText(argsFor(id)) });
  if (!role.ok) return role;

  const made = await makeWorker(deps, home, config, plan, assignment.value);
  if (!made.ok) return made;
  await syncUsageAfterChange(deps, home, config, target);
  const { paneId, proxy, warnings } = made.value;
  const copy = assignment.value === null ? null : assignmentFileOf(home, id);
  const where = plan.folder === undefined ? `${relative(home, plan.workCopy)} on the branch ${plan.branch}` : plan.folder;
  const location = plan.folder === undefined
    ? { project: plan.project, workCopy: plan.workCopy, branch: plan.branch }
    : { project: null, folder: plan.folder };
  const settings = plan.folder === undefined ? undefined : newSettingsOutput(plan.folder, made.value);
  return ok({
    lines: [
      text(`Made the ${roles.worker} ${id} in ${where}.`),
      text(`It runs in the pane ${paneId} of the window ${tmuxNames.windowWorkers}.`),
      text(`${homeTrustWords.workerNew(paneId, id)} ${homeTrustWords.remedy(plan.folder ?? home, config.core.session.agent)}`),
      ...(settings?.lines ?? []),
      ...(copy === null ? [] : [text(`Copied the assignment to ${relative(home, copy)}.`)]),
    ],
    json: { schema: schemaIds.workerNew, id, ...location, pane: paneId, proxy, assignment: copy, ...settings?.json },
    warnings: [...notes, ...warnings],
    failed: false,
  });
};

const stopOutput = (id: string, outcome: StopOutcome): CommandOutput => {
  switch (outcome.kind) {
    case 'no-pane':
      return {
        lines: [text(`The ${roles.worker} ${id} has no pane. Nothing runs, and nothing changed.`)],
        json: { schema: schemaIds.workerStop, id, outcome: outcome.kind },
        warnings: [],
        failed: false,
      };
    case 'closed-dead':
      return {
        lines: [
          text(
            `The program of the ${roles.worker} ${id} had ended already. Closed the ${outcome.paneIds.length === 1 ? 'pane' : 'panes'} ` +
              `${outcome.paneIds.join(', ')}. No signal was sent.`,
          ),
        ],
        json: { schema: schemaIds.workerStop, id, outcome: outcome.kind, panes: outcome.paneIds },
        warnings: [],
        failed: false,
      };
    case 'stopped':
      return {
        lines: [
          text(`Stopped the ${roles.worker} ${id}.`),
          text(`The process ${outcome.pid} of the pane ${outcome.paneId} ended after ${outcome.way}. The session was ${outcome.state}.`),
          text(outcome.pane === 'closed' ? 'The pane is closed.' : 'tmux closed the pane when the process ended.'),
        ],
        json: {
          schema: schemaIds.workerStop,
          id,
          outcome: outcome.kind,
          pane: outcome.paneId,
          pid: outcome.pid,
          way: outcome.way,
          state: outcome.state,
        },
        warnings: [],
        failed: false,
      };
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
};

/**
 * `worker stop ID`: ends the program of the pane of the worker and closes the pane (`stopWorker`). The id must have a record.
 * A worker with no pane is not a fault: nothing runs, and nothing changes.
 */
const runStop = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
  target: UsageCall,
): Promise<CliResult<CommandOutput>> => {
  const [id] = args;
  if (args.length !== 1 || id === undefined) {
    return needsUsage(`${workerCommands.stop} takes one argument: the id of the ${roles.worker}`);
  }
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const record = await requireRecord(deps, home, id, commandText(commandLines.workerStop));
  if (!record.ok) return record;
  const stopped = await stopWorker(deps, { home, session: loaded.value.core.node.id, workerId: id });
  if (!stopped.ok) return stopped;
  if (stopped.value.kind !== 'no-pane') await syncUsageAfterChange(deps, home, loaded.value, target);
  return ok(stopOutput(id, stopped.value));
};

/**
 * The session that a resume continues. A program in a worker pane can write the pointer to its own last session, so the pointer
 * counts only when the line belongs to this worker (`readOwnLastSeen`): the session of the coordinator and the session of another
 * worker never pass. The caller stops first when a pane of the worker runs (`requireNoLivePane`), so no live pane holds the session.
 * Any other state starts a new conversation, with a warning that says that the earlier one is NOT resumed. So does an owned session
 * that never got a prompt (`chooseConversation`).
 */
const chooseSession = async (deps: Deps, home: string, id: string): Promise<CliResult<ConversationChoice>> => {
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return seen;
  if (seen.value.state === 'valid') {
    return ok(await chooseConversation(deps, { home, workerId: id, line: seen.value.line }));
  }
  const cause =
    seen.value.why === 'no-line'
      ? 'no valid last-seen line'
      : `the last-seen line does not belong to this ${roles.worker}`;
  return ok({
    resumeId: null,
    warning:
      `The earlier conversation of the ${roles.worker} ${id} is NOT resumed. Reason: ${cause} (${seen.value.reason}). ` +
      `A new conversation starts.`,
  });
};

/** A pane of the worker whose program runs is a stop of the resume (exit 2): the worker runs already. */
const requireNoLivePane = (panes: readonly BoundPane[], id: string): CliResult<void> => {
  if (panes.length === 0) return ok(undefined);
  const ids = panes.map((pane) => pane.paneId);
  return usageError(
    `the ${roles.worker} ${id} runs already in the ${ids.length === 1 ? 'pane' : 'panes'} ${ids.join(', ')}`,
    `To end it, run "${commandText(commandLines.workerStop)} ${id}". Then run "${commandText(resumeLine(id))}" again.`,
  );
};

/**
 * `worker resume ID`: starts the program of a stopped worker again, in a new pane, with the earlier conversation when it is
 * the one of this worker. In order:
 * 1. the checks of `worker new` (the root, the tools and the tmux session): a project folder outside the root is exit 4 and changes nothing;
 * 2. the record must exist (exit 2). Each pane that carries the mark of the worker is read and bound to the worker
 *    (`readWorkerPanes`): a pane that the launch of the worker did not make is a stop (exit 4), and it is not taken for the
 *    pane of the worker that runs. A pane of the worker that runs is a stop (exit 2);
 * 3. the session to resume. No valid line, or a line that does not belong to the worker, gives no `--resume` and one warning;
 * 4. `resumeWorker` closes the old panes of the worker whose programs ended, by their ids (a pane that a summon left in the slot
 *    goes back first, and the board comes back into the slot), then launches by the same path as `worker new` (it writes the hook
 *    settings of the work copy or folder).
 */
const runResume = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [id] = args;
  if (args.length !== 1 || id === undefined) {
    return needsUsage(`${workerCommands.resume} takes one argument: the id of the ${roles.worker}`);
  }
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const prepared = await prepareLaunch(deps, home, registry, commandText(resumeLine(id)));
  if (!prepared.ok) return prepared;
  const { config, notes } = prepared.value;

  const record = await requireRecord(deps, home, id, commandText(commandLines.workerResume));
  if (!record.ok) return record;
  if (record.value.folder !== undefined) {
    const checked = await requireWorkerFolder(deps, home, record.value);
    if (!checked.ok) return checked;
  }
  const panes = await readWorkerPanes(deps, {
    home,
    session: config.core.node.id,
    workerId: id,
    again: resumeLine(id),
  });
  if (!panes.ok) return panes;
  const running = requireNoLivePane(panes.value.live, id);
  if (!running.ok) return running;
  const chosen = await chooseSession(deps, home, id);
  if (!chosen.ok) return chosen;
  const { resumeId: sessionId, warning } = chosen.value;

  const launched = await resumeWorker(deps, {
    home,
    config,
    worker: record.value,
    retry: resumeLine(id),
    deadPanes: panes.value.dead,
    ...(sessionId === null ? {} : { resumeId: sessionId }),
  });
  if (!launched.ok) return launched;
  const where = `in the pane ${launched.value.paneId} of the window ${tmuxNames.windowWorkers}`;
  return ok({
    lines:
      sessionId === null
        ? [text(`Started the ${roles.worker} ${id} again ${where}.`), text('It starts a new conversation.')]
        : [text(`Resumed the ${roles.worker} ${id} ${where}.`), text('It continues the earlier conversation.')],
    json: {
      schema: schemaIds.workerResume,
      id,
      pane: launched.value.paneId,
      resumed: sessionId !== null,
      sessionId,
      proxy: launched.value.proxy,
    },
    warnings: [
      ...notes,
      ...(warning === null ? [] : [warning]),
      ...launched.value.warnings,
      ...(sessionId === null && record.value.folder !== undefined ? [
        homeTrustWords.workerNew(launched.value.paneId, id),
        homeTrustWords.remedy(record.value.folder, config.core.session.agent),
      ] : []),
    ],
    failed: false,
  });
};

/** The minutes of the time flag of a summon. No flag gives the default time. A text that is not `<n>m` or `<n>h` within the bounds is exit 2. */
const summonMinutes = (duration: string | undefined): CliResult<number> => {
  const given = duration ?? summonLimits.defaultFor;
  const minutes = durationMinutes(given, summonLimits.minMinutes, summonLimits.maxMinutes);
  if (minutes !== null) return ok(minutes);
  return usageError(
    `the value ${JSON.stringify(given)} of ${flagText(flags.for)} is not a time: it must be <n>m or <n>h, from ${summonLimits.minMinutes}m to ${summonLimits.maxMinutes / 60}h`,
    `Run "${commandText(commandLines.workerSummon)} ID ${flagText(flags.for)} ${summonLimits.defaultFor}" with a time from ${summonLimits.minMinutes}m to ${summonLimits.maxMinutes / 60}h.`,
  );
};

/**
 * `worker summon ID [--for TIME]`: shows the pane of the worker in the slot of the view window until the time ends (`summonWorker`).
 * The time and the id are checked before any other work. The id must have a record, else the command exits with code 2.
 */
const runSummon = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [id] = args;
  if (args.length !== 1 || id === undefined) {
    return needsUsage(`${workerCommands.summon} takes one argument: the id of the ${roles.worker}`);
  }
  const minutes = summonMinutes(options.duration);
  if (!minutes.ok) return minutes;
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const record = await requireRecord(deps, home, id, commandText(commandLines.workerSummon));
  if (!record.ok) return record;
  const summoned = await summonWorker(deps, {
    home,
    session: loaded.value.core.node.id,
    workerId: id,
    minutes: minutes.value,
  });
  if (!summoned.ok) return summoned;
  const { pane, board, until, swapped } = summoned.value;
  const time = `${minutes.value}m`;
  return ok({
    lines: [
      text(`The ${roles.worker} ${id} shows in the slot of the window ${tmuxNames.windowView} (pane ${pane}).`),
      text(`The board comes back after ${time}. Run "${commandText(commands.layout)}" to show it now.`),
    ],
    json: {
      schema: schemaIds.workerSummon,
      id,
      pane,
      board,
      minutes: minutes.value,
      until: until.toISOString(),
      swapped,
    },
    warnings: [],
    failed: false,
  });
};

/**
 * `worker reset ID --clear|--compact`: the words of the command line (exit 2), then the factory folder and its config, then
 * `resetWorker`, which does every check before it types.
 */
const runReset = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const parsed = parseReset({ words: args, clear: options.clear === true, compact: options.compact === true });
  if (!parsed.ok) return parsed;
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const { workerId, kind } = parsed.value;
  const reset = await resetWorker(deps, { home, config: loaded.value, workerId, kind });
  return reset.ok ? ok(resetOutput(reset.value)) : reset;
};

/** Check the relay words before any read. The local board of the target node tells if the request is closed. */
const runRelay = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [workerId] = args;
  const id = options.decision;
  if (args.length !== 1 || workerId === undefined) {
    return needsUsage(`${workerCommands.relay} takes one argument: the id of the ${roles.worker}`);
  }
  if (id === undefined) return needsUsage(`${workerCommands.relay} needs ${flagText(flags.decision)} D-n`);
  const words = checkRelayIds(workerId, id);
  if (!words.ok) return words;
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const config = loaded.value;
  const connector = localBoardOf(deps, home, config, commands.worker);
  const relayed = await relayWorker(deps, { home, config, workerId, id }, (request) => connector.requestState(request));
  return relayed.ok ? ok(relayOutput(relayed.value)) : relayed;
};

/**
 * The time of `--since`: an ISO time in UTC, the form that the watch prints at the end of its lines. Absent: none. Any other text is
 * exit 2, so the time that the watch starts from is a time that the program wrote or a person typed in full.
 */
const parseSince = (text: string | undefined): CliResult<string | null> => {
  if (text === undefined) return ok(null);
  return isUtcTime(text)
    ? ok(text)
    : needsUsage(`${flagText(flags.since)} needs an ISO time in UTC that ends with Z, the form that ${commandText(commandLines.workerWatch)} prints`);
};

/**
 * `worker watch [ID]...`: reports the first change of the named workers, or of every recorded worker. The words of the command line
 * are checked first (exit 2), then the node, and the ids by the watch (`requireRecord`). The watch never types or signals. It writes
 * only its own run marker.
 */
const runWatch = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const since = parseSince(options.since);
  if (!since.ok) return since;
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const watched = await watchWorkers(deps, {
    home,
    config: loaded.value,
    workerIds: args,
    readyIds: options.ready ?? [],
    since: since.value,
  });
  return watched.ok ? ok(watchOutput(watched.value)) : watched;
};

/**
 * `worker mark ID parked|on-hold|none`: sets the hold word of the worker, or clears it with `none` (`writeHold`). The words are
 * checked first (exit 2), then the node, then the record of the worker (`requireRecord`). It writes only the hold file of the worker.
 * No check of factory reads a hold word.
 */
const runMark = async (
  deps: Deps,
  options: WorkerOptions,
  args: readonly string[],
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [id, word] = args;
  const choices = markWords.join(', ');
  if (args.length !== 2 || id === undefined || word === undefined) {
    return needsUsage(`${workerCommands.mark} takes two arguments: the id of the ${roles.worker}, then one of ${choices}`);
  }
  const hold = holdOf(word);
  if (hold === null) return needsUsage(`the mark ${JSON.stringify(displayLine(word, maxEchoChars))} is not one of ${choices}`);
  const located = await locateNode(deps, options, registry);
  if (!located.ok) return located;
  const home = located.value;
  const record = await requireRecord(deps, home, id, commandText(commandLines.workerMark), hold);
  if (!record.ok) return record;
  const written = await writeHold(deps, home, id, hold);
  if (!written.ok) return written;
  return ok({
    lines: [
      text(
        hold === workerHold.none
          ? `The ${roles.worker} ${id} has no hold word.`
          : `The ${roles.worker} ${id} has the hold word ${hold}.`,
      ),
    ],
    json: { schema: schemaIds.workerMark, id, hold },
    warnings: [],
    failed: false,
  });
};

/** The flags `--clear` and `--compact` belong to `reset`. Another subcommand refuses them (exit 2), so no flag is taken and then ignored. */
const requireNoResetFlags = (options: WorkerOptions): CliResult<void> => {
  const given = [...(options.clear === true ? [flags.clear] : []), ...(options.compact === true ? [flags.compact] : [])];
  if (given.length === 0) return ok(undefined);
  return needsUsage(`${given.map(flagText).join(' and ')} ${given.length === 1 ? 'belongs' : 'belong'} to ${workerCommands.reset} only`);
};

/** The flag `--assignment` belongs to `new`. Another subcommand refuses it (exit 2), so no flag is taken and then ignored. */
const requireNoAssignment = (options: WorkerOptions): CliResult<void> =>
  options.assignment === undefined ? ok(undefined) : needsUsage(`${flagText(flags.assignment)} belongs to ${workerCommands.new} only`);

const requireNoDecision = (options: WorkerOptions): CliResult<void> =>
  options.decision === undefined ? ok(undefined) : needsUsage(`${flagText(flags.decision)} belongs to ${workerCommands.relay} only`);

/** The flags `--ready` and `--since` belong to `watch`. Another subcommand refuses them (exit 2), so no flag is taken and then ignored. */
const requireNoWatchFlags = (options: WorkerOptions): CliResult<void> => {
  const given = [...((options.ready ?? []).length === 0 ? [] : [flags.ready]), ...(options.since === undefined ? [] : [flags.since])];
  if (given.length === 0) return ok(undefined);
  return needsUsage(`${given.map(flagText).join(' and ')} ${given.length === 1 ? 'belongs' : 'belong'} to ${workerCommands.watch} only`);
};

/** Reject flags that do not belong to this subcommand. */
const requireOwnFlags = (subcommand: string, options: WorkerOptions): CliResult<void> => {
  const syncs = subcommand === workerCommands.new || subcommand === workerCommands.stop;
  if (!syncs && (options.tokenmeter !== undefined || options.usageDataDir !== undefined)) {
    return needsUsage(`The usage options belong to ${workerCommands.new} and ${workerCommands.stop} only.`);
  }
  const stray = subcommand === workerCommands.reset ? ok(undefined) : requireNoResetFlags(options);
  if (!stray.ok) return stray;
  const watchFlags = subcommand === workerCommands.watch ? ok(undefined) : requireNoWatchFlags(options);
  if (!watchFlags.ok) return watchFlags;
  if (subcommand !== workerCommands.new && options.folder !== undefined) {
    return needsUsage(`${flagText(flags.in)} belongs to ${workerCommands.new} only`);
  }
  const assignment = subcommand === workerCommands.new ? ok(undefined) : requireNoAssignment(options);
  if (!assignment.ok) return assignment;
  return subcommand === workerCommands.relay ? ok(undefined) : requireNoDecision(options);
};

const isSubcommand = (word: string | undefined): word is string => Object.values<string>(workerCommands).includes(word ?? '');

/** `worker <subcommand>`: the commands of the workers of a node. */
export const runWorker = async (
  deps: Deps,
  options: WorkerOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const [subcommand, ...args] = options.words;
  if (isSubcommand(subcommand)) {
    const stray = requireOwnFlags(subcommand, options);
    if (!stray.ok) return stray;
  }
  switch (subcommand) {
    case undefined:
      return needsUsage(`${commandText(commands.worker)} needs a subcommand: ${SUBCOMMANDS}`);
    case workerCommands.new:
    case workerCommands.stop: {
      const target = resolveUsageTarget(options);
      if (!target.ok) return target;
      const run = subcommand === workerCommands.new ? runNew : runStop;
      return run(deps, options, args, registry, target.value);
    }
    case workerCommands.resume:
      return runResume(deps, options, args, registry);
    case workerCommands.summon:
      return runSummon(deps, options, args, registry);
    case workerCommands.reset:
      return runReset(deps, options, args, registry);
    case workerCommands.relay:
      return runRelay(deps, options, args, registry);
    case workerCommands.watch:
      return runWatch(deps, options, args, registry);
    case workerCommands.mark:
      return runMark(deps, options, args, registry);
    case workerCommands.list:
      return args.length === 0
        ? runWorkerList(deps, { home: options.home }, registry, boardWorkItems(registry))
        : needsUsage(`${workerCommands.list} takes no argument`);
    default:
      return needsUsage(`unknown subcommand ${JSON.stringify(subcommand)}. The subcommands are: ${SUBCOMMANDS}`);
  }
};
