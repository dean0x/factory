import { join } from 'node:path';
import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import { printable, type CommandOutput, type OutLine } from '../cli/output.js';
import { inspectSharedConfig } from '../config/load.js';
import { isGithubLogin } from '../config/primitives.js';
import { renderConfig } from '../config/render.js';
import { localConfigSchema, mergeConfig, type FactoryConfig, type SharedConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { currentConfigValue, ignoredPathsOf, isWorkTreeRoot, trackedFilesOf } from '../core/git.js';
import { rootRefusalOf } from '../core/home.js';
import { entryOfHome, readHomeIndex } from '../core/home-index.js';
import { ok } from '../core/result.js';
import {
  describeTrackedProblems,
  ignoreProbesOf,
  REMOVE_REMEDY,
  requireNoLinks,
  requireNoRootLinks,
  requireNoTrackedLinks,
  TRACKED_CAP_MESSAGE,
  TRACKED_CAP_REMEDY,
  trackedProblems,
  trackedSetOf,
  type TrackedProblem,
} from '../core/root-paths.js';
import { describeIssues } from '../core/zod.js';
import { refuse } from '../migrate/inspect.js';
import { queueKeyOf, type RecipeRegistry } from '../recipes/index.js';
import {
  commands,
  commandText,
  dirs,
  files,
  flags,
  flagText,
  ownerQuestion,
  places,
  program,
  roles,
  schemaIds,
} from '../names.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { readSetupTexts } from '../state/setup-text.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { SetupTexts } from '../templates/types.js';
import {
  applyInit,
  blockTexts,
  detectGithubLogin,
  localSettingsOf,
  stateFilesOf,
  type InitOptions,
  type InitPlan,
} from './init.js';
import { checkHomeOutsideRoots, leftoverTempFolders, tempFolderWarning } from './init-home.js';
import { checkHookTarget, writeHookSettings } from './init-hook.js';
import { planReceivedProjects, runClones, undoClones } from './init-clone.js';

/**
 * `init` in a folder that holds `factory.yaml` and no local file: a factory that arrived, for example with `git clone`.
 * The folder is a trust boundary. `init` checks what git tracks and what git ignores before it writes anything, and it
 * never changes `factory.yaml`, `setup/` or the root `.gitignore`.
 *
 * `init` in a folder that holds both config files makes the checks of `checkReceivedRoot` too.
 */

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/** What `checkReceivedRoot` finds in a received root, before anything is written. */
export interface ReceivedRoot {
  readonly layout: Layout;
  readonly shared: SharedConfig;
  readonly warnings: readonly string[];
}

/** The paths that the root repo must not track, as a stop (exit 4) that names them. */
const requireNoTrackedProblems = (problems: readonly TrackedProblem[]): CliResult<void> =>
  problems.length === 0
    ? ok(undefined)
    : safetyRefusal(`the git repo of the ${places.folder} tracks files that must stay on this machine: ${describeTrackedProblems(problems)}`, REMOVE_REMEDY);

/** On a received root, a state folder in any form is a stop. The folder holds the history of a node, so init never replaces it. */
const requireNoStateFolder = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const kind = await deps.fs.lstat(layout.stateDir);
  if (!kind.ok) return kind;
  return kind.value === null
    ? ok(undefined)
    : safetyRefusal(
        `${dirs.state} exists in the received ${places.folder} ${layout.home}, so ${program} does not make the state folder`,
        `Move ${dirs.state} away, then run "${commandText(commands.init)}" again.`,
      );
};

/** On a root that holds both config files, the state path is a folder or it is not there. Any other form is a stop. */
const requireStateFolderOrNone = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const kind = await deps.fs.lstat(layout.stateDir);
  if (!kind.ok) return kind;
  return kind.value === null || kind.value === 'dir' ? ok(undefined) : rootRefusalOf(layout.home, { kind: 'state-not-folder' });
};

/**
 * Git must ignore the local file and the state folder, or private data could go out with the next commit (exit 4, and the
 * message names the line of `.gitignore`). A coordinator folder or a project folder that git does not ignore is a warning.
 */
const checkIgnoreRules = async (
  deps: Deps,
  layout: Layout,
  projectPaths: readonly string[],
): Promise<CliResult<readonly string[]>> => {
  const { clones: projectProbes, ...probes } = ignoreProbesOf(projectPaths);
  const ignored = await ignoredPathsOf(deps, layout.home, [probes.local, probes.state, probes.coordinator, ...projectProbes]);
  if (!ignored.ok) return ignored;
  const lines = [
    ...(ignored.value.has(probes.local) ? [] : [files.localConfig]),
    ...(ignored.value.has(probes.state) ? [] : [`${dirs.state}/`]),
  ];
  if (lines.length > 0) {
    return safetyRefusal(
      `git does not ignore ${lines.join(' and ')}, so private data could go out with the next commit`,
      `Add the ${lines.length === 1 ? 'line' : 'lines'} ${lines.map((line) => `"${line}"`).join(' and ')} to ${files.gitignore}, then run "${commandText(commands.init)}" again.`,
    );
  }
  return ok([
    ...(ignored.value.has(probes.coordinator)
      ? []
      : [`Git does not ignore ${dirs.coordinator}/. Add the line "${dirs.coordinator}/" to ${files.gitignore}.`]),
    ...projectPaths.flatMap((path, index) =>
      ignored.value.has(projectProbes[index] ?? '')
        ? []
        : [`Git does not ignore the project folder ${path}/. Add the line "${path}/" to ${files.gitignore}.`],
    ),
  ]);
};

/**
 * Every check of a received root that needs no answer and writes nothing: the links, the top of the work tree, the files
 * that git tracks (the cap, the local file, the state folder, the coordinator folder and the project folders, and links),
 * the shared file, a state folder in any form and the ignore rules. A root that holds both config files has a state
 * folder of its own: with `keepState`, a folder is no stop, and a state path of any other form is.
 */
export const checkReceivedRoot = async (
  deps: Deps,
  home: string,
  registry: RecipeRegistry,
  checks: { readonly keepState?: boolean } = {},
): Promise<CliResult<ReceivedRoot>> => {
  const layout = layoutOf(home);
  const plain = await requireNoRootLinks(deps, layout);
  if (!plain.ok) return plain;
  const config = await requireNoLinks(deps, home, [layout.configFile]);
  if (!config.ok) return config;

  if (!(await isWorkTreeRoot(deps, home))) {
    return safetyRefusal(
      `${home} is not the top folder of a git work tree, so ${program} cannot list the files that git tracks`,
      `Get the ${places.folder} with "git clone", then run "${commandText(commands.init)}" in the cloned folder.`,
    );
  }
  const list = await trackedFilesOf(deps, home);
  if (!list.ok) return list;
  if (list.value.reachedCap) return safetyRefusal(TRACKED_CAP_MESSAGE, TRACKED_CAP_REMEDY);
  const tracked = list.value.paths;
  const set = trackedSetOf(tracked);
  const linked = await requireNoTrackedLinks(deps, home, set);
  if (!linked.ok) return linked;

  const shared = await inspectSharedConfig(deps, home, registry);
  if (shared.kind !== 'valid') return refuse(shared, files.config);
  const projectPaths = shared.value.recipe.projects.map((project) => project.path);
  const problems = requireNoTrackedProblems(trackedProblems(tracked, projectPaths));
  if (!problems.ok) return problems;
  const noState = checks.keepState === true ? await requireStateFolderOrNone(deps, layout) : await requireNoStateFolder(deps, layout);
  if (!noState.ok) return noState;
  const warnings = await checkIgnoreRules(deps, layout, projectPaths);
  if (!warnings.ok) return warnings;
  return ok({ layout, shared: shared.value, warnings: warnings.value });
};

/** The `Deps` whose first question starts with `prefix`: the text that the owner reads before the first answer. */
export const withFirstQuestion = (deps: Deps, prefix: string): Deps => {
  let pending = true;
  return {
    ...deps,
    prompt: (question: string) => {
      const text = pending ? `${printable(prefix)}\n\n${question}` : question;
      pending = false;
      return deps.prompt(text);
    },
  };
};

const askLine = async <T>(
  deps: Deps,
  question: string,
  parse: (text: string) => T | null,
  what: string,
): Promise<CliResult<T | null>> => {
  for (let attempt = 0; attempt < ownerQuestion.maxAttempts; attempt += 1) {
    const answer = await deps.prompt(question);
    if (!answer.ok) return answer;
    if (answer.value.trim() === '') return ok(null);
    const parsed = parse(answer.value.trim());
    if (parsed !== null) return ok(parsed);
  }
  return usageError(`no valid answer for ${what}`, `Pass the flag for ${what}, or run "${commandText(commands.init)}" again.`);
};

const parseName = (text: string): string | null =>
  text.length <= ownerQuestion.maxNameChars && !CONTROL_CHARACTER.test(text) ? text : null;

interface OwnerFields {
  readonly name: string;
  readonly github: string | undefined;
}

/** The remedy line of a missing owner name. */
export const OWNER_NAME_REMEDY = `Set git config user.name, or run "${commandText(commands.init)}" again with ${flagText(flags.ownerName)} NAME.`;

/** The remedy line of settings that are not valid because of the values of the flags. */
export const CHECK_FLAGS_REMEDY = `Check the flags. Then run "${commandText(commands.init)}" again.`;

/**
 * The personal values: the flags win, then the answers of the owner in a terminal window, then the defaults from the git
 * identity and the GitHub login. The yes flag takes the defaults without a question.
 */
const ownerFieldsOf = async (deps: Deps, options: InitOptions, ask: boolean): Promise<CliResult<OwnerFields>> => {
  const defaultName = (options.ownerName ?? (await currentConfigValue(deps, 'user.name')) ?? '').trim();
  const defaultGithub = options.ownerGithub ?? (await detectGithubLogin(deps));
  let name = defaultName;
  if (options.ownerName === undefined && ask) {
    const shown = defaultName === '' ? '' : ` [${printable(defaultName)}]`;
    const answer = await askLine(deps, `Your name${shown}: `, parseName, `${roles.owner} name`);
    if (!answer.ok) return answer;
    name = answer.value ?? defaultName;
  }
  if (name === '') {
    return usageError(`no ${roles.owner} name`, OWNER_NAME_REMEDY);
  }
  let github = defaultGithub;
  if (options.ownerGithub === undefined && ask) {
    const shown = defaultGithub === undefined ? '' : ` [${printable(defaultGithub)}]`;
    const answer = await askLine(
      deps,
      `Your GitHub login${shown}: `,
      (text) => (isGithubLogin(text) ? text : null),
      `${roles.owner} GitHub login`,
    );
    if (!answer.ok) return answer;
    github = answer.value ?? defaultGithub;
  }
  return ok({ name, github });
};

/** The flags that name values of a new root, as typed. A factory that is there already has its values in its files. */
export const valueFlagsOf = (options: InitOptions): readonly string[] => [
  ...(options.projects.length > 0 ? [flagText(flags.project)] : []),
  ...(options.name === undefined ? [] : [flagText(flags.name)]),
  ...(options.layer === undefined ? [] : [flagText(flags.layer)]),
  ...(options.recipe === undefined ? [] : [flagText(flags.recipe)]),
];

/** A received factory takes its values from `factory.yaml`. */
const requireFlagsThatApply = (options: InitOptions): CliResult<void> => {
  const given = valueFlagsOf(options);
  return given.length === 0
    ? ok(undefined)
    : usageError(
        `${given.join(', ')}: a received ${places.folder} takes these values from ${files.config}`,
        `Run "${commandText(commands.init)}" again without ${given.length === 1 ? 'this flag' : 'these flags'}.`,
      );
};

/** The final config: the shared file of the root and the local values of this machine. */
const configOf = (shared: SharedConfig, owner: OwnerFields): CliResult<FactoryConfig> => {
  const local = localConfigSchema.safeParse(localSettingsOf({ ownerName: owner.name }, owner.github, {}));
  if (!local.success) return usageError(`invalid settings: ${describeIssues(local.error)}`, CHECK_FLAGS_REMEDY);
  const merged = mergeConfig(shared, local.data);
  return merged.success ? ok(merged.data) : usageError(`invalid settings: ${describeIssues(merged.error)}`, CHECK_FLAGS_REMEDY);
};

/** The lines that the owner reads before the first clone: the repos with their URLs, the node id and the shared values. */
const listingOf = (home: string, shared: SharedConfig): readonly string[] => {
  const { node, session, limits } = shared.core;
  const pairs = (values: object): string =>
    Object.entries(values)
      .map(([key, value]) => `${key} ${String(value)}`)
      .join(', ');
  return [
    `Received ${places.folder}: ${home}`,
    `${roles.node} id: ${node.id}`,
    `Shared session values: ${pairs(session)}`,
    `Shared limits: ${pairs(limits)}`,
    ...(shared.recipe.projects.length === 0
      ? ['Projects: none']
      : ['Projects:', ...shared.recipe.projects.map((project) => `  ${project.id}: ${project.url ?? 'no URL'} (folder ${project.path})`)]),
  ];
};

/** A warning for each other root in the factory list that has the same node id. The entry of the root itself is no other root. */
export const sameIdWarnings = async (deps: Deps, indexPath: string, home: string, id: string): Promise<readonly string[]> => {
  const entries = await readHomeIndex(deps, indexPath);
  if (!entries.ok) return [];
  const own = await entryOfHome(deps, entries.value, home);
  return entries.value
    .filter((entry) => entry.id === id && entry !== own)
    .map((entry) => `The ${roles.node} id ${id} is in the ${places.list} for another ${places.folder}: ${entry.home}.`);
};


/**
 * `init` for a received factory. Every check comes before the first question, and every question comes before the first
 * clone and before the first write. A run that fails after a clone removes the clones that it made.
 */
export const runReceived = async (
  deps: Deps,
  options: InitOptions,
  indexPath: string,
  home: string,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const tty = deps.stdinIsTTY && deps.stdoutIsTTY;
  if (!options.yes && !tty) {
    return usageError(
      `a received ${places.folder} needs a terminal window to ask for the personal values`,
      `Run "${commandText(commands.init)}" in a terminal window, or pass ${flagText(flags.yes)} to use the defaults.`,
    );
  }
  const applies = requireFlagsThatApply(options);
  if (!applies.ok) return applies;

  const root = await checkReceivedRoot(deps, home, registry);
  if (!root.ok) return root;
  const { shared } = root.value;
  const id = shared.core.node.id;
  const outside = await checkHomeOutsideRoots(deps, indexPath, home);
  if (!outside.ok) return outside;
  const leftover = await leftoverTempFolders(deps, home);
  if (!leftover.ok) return leftover;
  const projects = await planReceivedProjects(deps, home, shared.recipe.projects, commands.init);
  if (!projects.ok) return projects;
  const setup = await readSetupTexts(deps, root.value.layout, commands.init);
  if (!setup.ok) return setup;

  const listing = listingOf(home, shared);
  const asking = withFirstQuestion(deps, listing.join('\n'));
  const owner = await ownerFieldsOf(asking, options, !options.yes && tty);
  if (!owner.ok) return owner;
  // The hook settings come after the last write. The check of their target comes before the first write.
  const idleCompaction = shared.core.session.idle_compaction;
  const target = await checkHookTarget(deps, home, idleCompaction);
  if (!target.ok) return target;

  const planned = await planReceived(deps, {
    home,
    indexPath,
    root: root.value,
    owner: owner.value,
    setup: setup.value,
    warnings: [
      ...root.value.warnings,
      ...(await sameIdWarnings(deps, indexPath, home, id)),
      ...leftover.value.map(tempFolderWarning),
      ...projects.value.warnings,
    ],
  });
  if (!planned.ok) return planned;

  const cloned = await runClones(deps, projects.value.planned, []);
  if (!cloned.ok) return cloned;
  const applied = await applyInit(deps, planned.value);
  if (!applied.ok) return undoClones(deps, cloned.value, [], applied.error);
  const hook = await writeHookSettings(deps, home, idleCompaction);
  if (!hook.ok) return hook;

  const warnings = [...planned.value.warnings, ...applied.value.warnings];
  const written = [files.localConfig, join(dirs.coordinator, files.claudeMd), `${dirs.state}/`, ...hook.value];
  return ok({
    lines: [
      { level: 'text', text: `Registered the received ${roles.node} "${id}" in ${home}.` },
      ...listing.map((line): OutLine => ({ level: 'text', text: line })),
      ...written.map((name): OutLine => ({ level: 'text', text: `  ${name}` })),
      ...cloned.value.map((target): OutLine => ({ level: 'text', text: `Cloned into ${target}.` })),
      { level: 'text', text: `Next: run "${commandText(commands.doctor)} ${flagText(flags.home)} ${home}".` },
    ],
    json: {
      schema: schemaIds.init,
      home,
      nodeId: id,
      received: true,
      files: written,
      cloned: cloned.value,
      skipped: [],
      committed: applied.value.committed,
      rootCommitted: false,
      warnings,
    },
    warnings,
    failed: false,
  });
};

interface ReceivedInput {
  readonly home: string;
  readonly indexPath: string;
  readonly root: ReceivedRoot;
  readonly owner: OwnerFields;
  readonly setup: SetupTexts;
  readonly warnings: readonly string[];
}

/** The plan for a received root: the local file, the state files and the text of the coordinator folder. Nothing is written. */
const planReceived = async (deps: Deps, input: ReceivedInput): Promise<CliResult<InitPlan>> => {
  const { home, root, owner } = input;
  const config = configOf(root.shared, owner);
  if (!config.ok) return config;
  const templates = blockTemplatesFor(blockInputOf(config.value, input.setup));
  const blocks = await blockTexts(deps, root.layout.claudeMd, templates);
  if (!blocks.ok) return blocks;
  const stateFiles = stateFilesOf(templates, blocks.value.workerText, queueKeyOf(config.value.entry));
  if (!stateFiles.ok) return stateFiles;
  const texts = renderConfig(config.value);
  const layer = config.value.core.node.layer;
  return ok({
    home,
    received: true,
    indexPath: input.indexPath,
    createdRoot: null,
    config: config.value,
    configText: texts.shared,
    localConfigText: texts.local,
    claudeOriginal: blocks.value.original,
    claudeText: blocks.value.claudeText,
    templates,
    gitignoreOriginal: null,
    gitignoreText: '',
    setupCoordinatorText: null,
    setupWorkerText: null,
    stateFiles: stateFiles.value,
    warnings: [
      ...(config.value.entry.roles.nameForLayer(layer) === null ? [`Layer ${layer} has no role template: ${files.claudeMd} holds the context block.`] : []),
      ...input.warnings,
    ],
  });
};
