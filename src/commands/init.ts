import { basename, dirname, join, relative, resolve } from 'node:path';
import { appendBlocks, checkBlockFileSize, parseBlocks, renderBlock } from '../blocks/managed.js';
import { failure, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';
import { isGithubLogin, slugify } from '../config/primitives.js';
import { renderConfig } from '../config/render.js';
import {
  CONFIG_SCHEMA_VERSION,
  COORDINATOR_LAYER,
  LOCAL_SCHEMA_VERSION,
  MAX_LAYER,
  parseConfig,
  type FactoryConfig,
} from '../config/schema.js';
import { checkLocalSource, type OriginClass } from '../core/clone-url.js';
import type { Deps } from '../core/deps.js';
import {
  currentConfigValue,
  defaultBranchOf,
  GIT_ENTRY,
  initRootRepo,
  MAX_SCAN_ENTRIES,
  parseGithubRepo,
} from '../core/git.js';
import { indexPathOf, recordNode } from '../core/home-index.js';
import { checkInitGuardRecord, clearInitGuardRecord, recordGuards, requireGuardChannel } from '../core/guard-records.js';
import { warnInstructionFiles } from '../core/instruction-files.js';
import { effectiveModes } from '../core/owner-record.js';
import { missingFolders } from '../core/paths.js';
import { err, ok, type Result } from '../core/result.js';
import { requireNoRootLinks } from '../core/root-paths.js';
import { entryOfText, recordSetupAcceptance, type AcceptanceInput, type ManifestEntry } from '../core/setup-acceptance.js';
import { describeIssues } from '../core/zod.js';
import { allOn, isSettable } from '../guards/effective.js';
import { guardsFor } from '../guards/registry.js';
import { runHomeTrust } from '../launch/home-trust.js';
import {
  commandLines,
  commands,
  commandText,
  defaultOwnerPrefix,
  dirs,
  env,
  files,
  flags,
  flagText,
  ghTimeoutMs,
  guardIds,
  guardKeys,
  guardStartWords,
  guardValues,
  keys,
  localFileModes,
  maxFileBytes,
  places,
  program,
  roles,
  rootRepo,
  schemaIds,
  setupAcceptance,
  stateKeys,
  values,
} from '../names.js';
import {
  initialBoardText,
  initialDecisionLogText,
  initialWaitingText,
  jsonText,
  sharedRootPaths,
  STATE_GITIGNORE,
} from '../state/files.js';
import { rootGitignoreOf, shareDropWarning } from '../state/gitignore.js';
import { layoutOf, stagingDirOf, stateRel, type Layout } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { restoreFile, writeAll } from '../upgrade/apply.js';
import { baseFilesFor } from '../upgrade/merge-store.js';
import { nodeStateSchema, STATE_SCHEMA_VERSION } from '../state/schema.js';
import { readSetupFile, renderableSetupText } from '../state/setup-text.js';
import {
  findRecipe,
  queueKeyOf,
  recipeIds,
  type ApprovalModes,
  type InitProjectKey,
  type RecipeEntry,
  type RecipeRegistry,
} from '../recipes/index.js';
import { blockInputOf, blockTemplatesFor, fileTemplates } from '../templates/index.js';
import type { BlockTemplate, SetupTexts } from '../templates/types.js';
import { FACTORY_VERSION } from '../version.js';
import {
  approvalLines,
  approvalsFromFlags,
  askApprovals,
  initInTerminalWindow,
  NO_APPROVALS,
  recordApprovals,
  type ApprovalChoice,
} from './init-approval.js';
import {
  checkProjectCount,
  makeRootFolders,
  planProjects,
  runClones,
  undoClones,
  type PlannedProject,
} from './init-clone.js';
import {
  chooseHome,
  checkHomeIsNew,
  checkHomeOutsideRoots,
  leftoverTempFolders,
  tempFolderWarning,
} from './init-home.js';
import { runExisting } from './init-existing.js';
import { checkHookConsent, writeHookSettings } from './init-hook.js';
import { acceptanceLines, CHECK_FLAGS_REMEDY, OWNER_NAME_REMEDY, runReceived } from './init-received.js';
import { backupRootGitignore, keepNewState, makeStateFolder, type ShareBackup } from './init-state.js';
import { oldFolderWarning, originCredentialsWarning, unsharedWarning } from './project-url.js';

export interface InitOptions {
  readonly home: string | undefined;
  readonly json?: boolean;
  readonly name: string | undefined;
  readonly ownerName: string | undefined;
  readonly ownerGithub: string | undefined;
  readonly projects: readonly string[];
  /** Use the proposed home without a question. */
  readonly yes: boolean;
  /** The id of the recipe, as typed. */
  readonly recipe: string | undefined;
  /** The layer of the node, as typed. */
  readonly layer: string | undefined;
  /** The values of the approval flag, as typed: `POINT=MODE`. */
  readonly approval: readonly string[];
}

export interface StateFile {
  readonly rel: string;
  readonly text: string;
}

/** A setup acceptance that `init` writes after the entry in the factory list, and whether the writer limits it. */
export interface PlannedAcceptance {
  readonly input: AcceptanceInput;
  /**
   * True when no answer of the owner backs it: the acceptance covers the setup text that this run wrote itself on a new
   * root, and the writer then takes a first acceptance of the setup text alone.
   */
  readonly fromInitYes: boolean;
}

/** The reason that the acceptance of the setup text of a new root holds. */
export const OWN_TEXT_REASON = 'init wrote the setup text: first acceptance of its own text';

export interface InitPlan {
  readonly home: string;
  /**
   * True for a received factory. The shared file, the root `.gitignore`, the setup texts and the root repo are there
   * already, so init writes none of them and never removes them. The entry in the factory list gets the origin `received`.
   */
  readonly received: boolean;
  /** The setup acceptance that init writes after the entry in the factory list, or null. */
  readonly acceptance: PlannedAcceptance | null;
  /** The file of the factory list. `init` writes the root into it as its last step. */
  readonly indexPath: string;
  /** The topmost folder that init creates (the home or one of its parents), or null when the home exists. */
  readonly createdRoot: string | null;
  readonly config: FactoryConfig;
  /** The text of the shared file. */
  readonly configText: string;
  /** The text of the local file. Init writes it with mode 600. */
  readonly localConfigText: string;
  /** The text of CLAUDE.md in the coordinator folder before init, or null when the file does not exist. */
  readonly claudeOriginal: string | null;
  readonly claudeText: string;
  /** The package bodies that init renders into the node. */
  readonly templates: readonly BlockTemplate[];
  /** The text of the root `.gitignore` before init, or null when the file does not exist. */
  readonly gitignoreOriginal: string | null;
  /** The text init writes: the share list first, and the lines of the person after it. */
  readonly gitignoreText: string;
  /** Owner lines of the share list that a new root loses. */
  readonly gitignoreDropped?: readonly string[];
  /** The text of `setup/coordinator.md` when init makes the file, or null when the file is there already. */
  readonly setupCoordinatorText: string | null;
  /** The text of `setup/roles/worker.md` when init makes the file, or null when the file is there already. */
  readonly setupWorkerText: string | null;
  readonly stateFiles: readonly StateFile[];
  /** The mode of each approval point, and the points that init records after its last write. */
  readonly approvals: ApprovalChoice;
  /** Things that a person should know before the files are written, for example a layer with no role template. */
  readonly warnings: readonly string[];
}

export interface InitResult {
  /** True when the state repo holds its first commit. */
  readonly committed: boolean;
  /** True when the root repo holds its first commit. */
  readonly rootCommitted: boolean;
  /** The mode that counts for each approval point: a `delegated` point whose record was not written counts as `owner`. */
  readonly approval: ApprovalModes;
  /** True when the setup acceptance was written. */
  readonly accepted: boolean;
  /** The path of a share list backup, relative to the home. */
  readonly gitignoreBackup: string | null;
  readonly guardWarnings: readonly string[];
  readonly guardDetails: readonly string[];
  readonly warnings: readonly string[];
}

const DEFAULT_BRANCH = 'main';
const DEFAULT_MODEL = 'default';

const DEFAULT_LIMITS = {
  [keys.limits.memoryFreeMinPct]: 20,
  [keys.limits.diskFreeMinGb]: 20,
  [keys.limits.loadMax]: values.loadCpuCount,
  [keys.limits.contextPreparePct]: 25,
  [keys.limits.contextMaxPct]: 40,
};

const parseLayer = (text: string | undefined): CliResult<number> => {
  if (text === undefined) return ok(COORDINATOR_LAYER);
  const layer = /^\d{1,3}$/.test(text) ? Number(text) : Number.NaN;
  if (layer >= COORDINATOR_LAYER && layer <= MAX_LAYER) return ok(layer);
  return usageError(`${flagText(flags.layer)}: must be a whole number from ${COORDINATOR_LAYER} to ${MAX_LAYER}`);
};

const parseRecipe = (text: string | undefined, registry: RecipeRegistry): CliResult<RecipeEntry> => {
  const [first] = registry;
  if (text === undefined) return ok(first);
  const recipe = findRecipe(registry, text);
  if (recipe !== undefined) return ok(recipe);
  return usageError(`${flagText(flags.recipe)}: the ${roles.recipe} must be one of: ${recipeIds(registry).join(', ')}`);
};

export const detectGithubLogin = async (deps: Deps): Promise<string | undefined> => {
  const result = await deps.run('gh', ['api', 'user', '--jq', '.login'], { timeoutMs: ghTimeoutMs });
  if (!result.ok || result.value.exitCode !== 0) return undefined;
  const login = result.value.stdout.trim();
  return isGithubLogin(login) ? login : undefined;
};

/** A project entry as the config holds it, the local source of a project with no URL to share, and the warnings. */
interface DescribedProject {
  readonly project: unknown;
  /** The path of the project: the name of its folder in the root. It is the key of the source in the local file. */
  readonly path: string;
  readonly source: string | null;
  readonly warnings: readonly string[];
}

/** The projects of the command, and the sources of the projects that have no URL to share. */
interface ProjectSettings {
  readonly projects: readonly unknown[];
  readonly sources: Readonly<Record<string, string>>;
}

/** The settings of the projects, and the warnings about them. */
interface DescribedProjects extends ProjectSettings {
  readonly warnings: readonly string[];
}

/**
 * The url of a project comes from the origin of its repo, without any secret. A repo with no origin, or with an origin
 * that the config can not hold (a file URL, a path, a scheme that is not allowed), gets no url: its local source goes
 * into the local file, and a warning says that the factory can not be shared with it.
 */
const urlFieldsOf = (
  origin: OriginClass,
  id: string,
  folder: string,
): { readonly url: string | null; readonly source: string | null; readonly warnings: readonly string[] } => {
  if (origin.kind === 'shareable') {
    return { url: origin.url, source: null, warnings: origin.credentialsRemoved ? [originCredentialsWarning(id)] : [] };
  }
  const source = origin.kind === 'file' ? origin.url : folder;
  // A source that the rules of the local file refuse is not written. The project works in its folder all the same.
  return { url: null, source: checkLocalSource(source).ok ? source : null, warnings: [unsharedWarning(id, 'no-url')] };
};

/**
 * The project entry of a folder in the root. The clone is there already, so the default branch comes from the clone. The
 * url, the GitHub repo and the local source come from the origin of the repo that the clone started from.
 */
const describeProject = async (
  deps: Deps,
  planned: PlannedProject,
  recipe: RecipeEntry,
): Promise<CliResult<DescribedProject>> => {
  const id = slugify(planned.name);
  if (id === null) {
    return usageError(
      `cannot make a project id from the folder name ${planned.name}`,
      `Rename the folder to a name with a letter from A to Z or a digit. Then run "${commandText(commands.init)}" again.`,
    );
  }
  const holds = (key: InitProjectKey): boolean => recipe.initProjectKeys.includes(key);
  const repo = planned.origin.kind === 'shareable' ? parseGithubRepo(planned.origin.url) : null;
  const branch = holds(keys.project.defaultBranch) ? ((await defaultBranchOf(deps, planned.target)) ?? DEFAULT_BRANCH) : null;
  const fields = urlFieldsOf(planned.origin, id, planned.oldFolder ?? planned.target);
  return ok({
    project: {
      [keys.project.id]: id,
      ...(fields.url === null || !holds(keys.project.url) ? {} : { [keys.project.url]: fields.url }),
      ...(repo === null || !holds(keys.project.repo) ? {} : { [keys.project.repo]: repo }),
      [keys.project.path]: planned.name,
      ...(branch === null ? {} : { [keys.project.defaultBranch]: branch }),
      ...recipe.projectDefaults,
      ...(holds(keys.project.gate) ? { [keys.project.gate]: { [keys.gate.checks]: [] } } : {}),
    },
    path: planned.name,
    source: fields.source,
    warnings: [
      ...fields.warnings,
      ...(planned.oldFolder === null ? [] : [oldFolderWarning(planned.oldFolder, planned.origin.kind !== 'other')]),
    ],
  });
};

const describeProjects = async (
  deps: Deps,
  planned: readonly PlannedProject[],
  recipe: RecipeEntry,
): Promise<CliResult<DescribedProjects>> => {
  const counted = checkProjectCount(planned.length, commands.init);
  if (!counted.ok) return counted;
  const projects: unknown[] = [];
  const sources: (readonly [string, string])[] = [];
  const warnings: string[] = [];
  for (const project of planned) {
    const described = await describeProject(deps, project, recipe);
    if (!described.ok) return described;
    projects.push(described.value.project);
    if (described.value.source !== null) sources.push([described.value.path, described.value.source]);
    warnings.push(...described.value.warnings);
  }
  return ok({ projects, sources: Object.fromEntries(sources), warnings });
};

const MAX_PARENT_LEVELS = 64;

const withNewline = (text: string): string => (text.endsWith('\n') ? text : `${text}\n`);

/** The state files. The worker file exists only when the layer has a worker block. The board holds the queue under `queueKey`. */
export const stateFilesOf = (
  templates: readonly BlockTemplate[],
  workerText: string | null,
  queueKey: string,
): CliResult<readonly StateFile[]> => {
  const state = nodeStateSchema.safeParse({
    [stateKeys.schemaVersion]: STATE_SCHEMA_VERSION,
    [stateKeys.createdWith]: FACTORY_VERSION,
    [stateKeys.blocks]: Object.fromEntries(templates.map((template) => [template.name, template.version])),
  });
  if (!state.success) return failure(`the ${roles.node} state is invalid: ${describeIssues(state.error)}`);
  if (workerText !== null) {
    const size = checkBlockFileSize(join(dirs.state, stateRel.worker), workerText);
    if (!size.ok) return size;
  }
  return ok([
    { rel: stateRel.nodeJson, text: jsonText(state.data) },
    ...(workerText === null ? [] : [{ rel: stateRel.worker, text: workerText }]),
    { rel: stateRel.board, text: initialBoardText(queueKey) },
    { rel: stateRel.waiting, text: initialWaitingText() },
    { rel: stateRel.decisionLog, text: initialDecisionLogText() },
    { rel: stateRel.profileReadme, text: withNewline(fileTemplates.profileReadme) },
    { rel: stateRel.profileIndex, text: fileTemplates.profileIndex },
    { rel: stateRel.roadmapsReadme, text: fileTemplates.roadmapsReadme },
    { rel: stateRel.ordersKeep, text: '' },
    { rel: stateRel.gitignore, text: STATE_GITIGNORE },
  ]);
};

export interface BlockTexts {
  readonly original: string | null;
  readonly claudeText: string;
  readonly workerText: string | null;
}

/** The rendered blocks of the templates, by the file that holds them. */
const renderedBlocks = (
  templates: readonly BlockTemplate[],
): CliResult<{ readonly claudeBlocks: readonly string[]; readonly workerBlocks: readonly string[] }> => {
  const claudeBlocks: string[] = [];
  const workerBlocks: string[] = [];
  for (const template of templates) {
    const rendered = renderBlock(template);
    if (!rendered.ok) return rendered;
    (template.target === 'claudeFile' ? claudeBlocks : workerBlocks).push(rendered.value);
  }
  return ok({ claudeBlocks, workerBlocks });
};

/** The text of the worker file: the worker blocks of the templates, or null when the templates hold none. */
export const workerTextOf = (templates: readonly BlockTemplate[]): CliResult<string | null> => {
  const rendered = renderedBlocks(templates);
  if (!rendered.ok) return rendered;
  return ok(rendered.value.workerBlocks.length === 0 ? null : appendBlocks('', rendered.value.workerBlocks));
};

/** Render the managed blocks. CLAUDE.md keeps its text, and the blocks go at the end. */
export const blockTexts = async (
  deps: Deps,
  claudePath: string,
  templates: readonly BlockTemplate[],
): Promise<CliResult<BlockTexts>> => {
  const kind = await deps.fs.stat(claudePath);
  if (!kind.ok) return kind;
  if (kind.value !== null && kind.value !== 'file') return failure(`${files.claudeMd} is not a file`);
  let original: string | null = null;
  if (kind.value === 'file') {
    const read = await deps.fs.readTextLimited(claudePath, maxFileBytes, 'fatal');
    if (!read.ok) return read;
    original = read.value;
    const existing = parseBlocks(original);
    if (!existing.ok) return failure(`${files.claudeMd}: ${existing.error.message}`);
    const taken = existing.value.find((block) => templates.some((template) => template.name === block.name));
    if (taken !== undefined) return failure(`${files.claudeMd} already holds the block ${taken.name}`);
  }

  const rendered = renderedBlocks(templates);
  if (!rendered.ok) return rendered;
  const { claudeBlocks, workerBlocks } = rendered.value;
  const claudeText = appendBlocks(original ?? '', claudeBlocks);
  const size = checkBlockFileSize(claudePath, claudeText);
  if (!size.ok) return size;
  return ok({
    original,
    claudeText,
    workerText: workerBlocks.length === 0 ? null : appendBlocks('', workerBlocks),
  });
};

/** The values that a clone does not change. */
interface CheckedValues {
  readonly layer: number;
  readonly recipe: RecipeEntry;
  readonly ownerName: string;
  /** The id of the node. */
  readonly id: string;
  /** The mode of each approval point, as the flags and the answers of the owner make it. */
  readonly approvals: ApprovalChoice;
}

/** The checked values, and the texts that follow from them. */
interface CheckedOptions extends CheckedValues {
  readonly templates: readonly BlockTemplate[];
  readonly blocks: BlockTexts;
  readonly root: RootTexts;
}

/** The texts of the root files that init writes besides the config: the `.gitignore` and the setup texts. */
interface RootTexts {
  readonly gitignoreOriginal: string | null;
  readonly gitignoreText: string;
  readonly dropped: readonly string[];
  /** The text init writes to `setup/coordinator.md`, or null when the file is there already. */
  readonly setupCoordinatorText: string | null;
  /** The text init writes to `setup/roles/worker.md`, or null when the file is there already. */
  readonly setupWorkerText: string | null;
  /** The setup texts as the blocks use them: the text of a file that is there, else the text that init writes. */
  readonly setup: SetupTexts;
}

/** The kind of a path that must be a file or a folder, or must not exist. */
const requireKind = async (
  deps: Deps,
  path: string,
  kind: 'file' | 'dir',
  name: string,
): Promise<CliResult<boolean>> => {
  const found = await deps.fs.stat(path);
  if (!found.ok) return found;
  if (found.value !== null && found.value !== kind) {
    return failure(
      `${name} is not a ${kind === 'dir' ? 'folder' : 'file'}`,
      `Move it away, then run "${commandText(commands.init)}" again.`,
    );
  }
  return ok(found.value !== null);
};

/**
 * One setup text. A file that is there keeps its text, and init writes nothing. A file that is absent gets the text of the
 * template, and the blocks use that text. A link, a text that is too large and a text that is not plain are refused.
 */
const setupTextOf = async (
  deps: Deps,
  layout: Layout,
  path: string,
  template: string,
): Promise<CliResult<{ readonly write: string | null; readonly use: string | null }>> => {
  const found = await readSetupFile(deps, layout, path, commands.init);
  if (!found.ok) return found;
  return ok({ write: found.value === null ? template : null, use: renderableSetupText(found.value ?? template) });
};

/**
 * The root `.gitignore` with the share list, and the setup texts. A `.gitignore` of the person keeps its lines after the
 * share list. A setup text that is there stays as it is. This function writes nothing.
 */
const rootTextsOf = async (deps: Deps, layout: Layout): Promise<CliResult<RootTexts>> => {
  const gitignore = await rootGitignoreOf(deps, layout, commands.init);
  if (!gitignore.ok) return gitignore;
  const setupExists = await requireKind(deps, layout.setupDir, 'dir', dirs.setup);
  if (!setupExists.ok) return setupExists;
  const rolesExist = setupExists.value
    ? await requireKind(deps, layout.setupRolesDir, 'dir', `${dirs.setup}/${dirs.roles}`)
    : ok(false);
  if (!rolesExist.ok) return rolesExist;
  const coordinator = await setupTextOf(deps, layout, layout.setupCoordinatorFile, fileTemplates.setupCoordinator);
  if (!coordinator.ok) return coordinator;
  const worker = await setupTextOf(deps, layout, layout.setupWorkerFile, fileTemplates.setupWorker);
  if (!worker.ok) return worker;
  return ok({
    gitignoreOriginal: gitignore.value.original,
    gitignoreText: gitignore.value.text,
    dropped: gitignore.value.dropped,
    setupCoordinatorText: coordinator.value.write,
    setupWorkerText: worker.value.write,
    setup: { coordinator: coordinator.value.use, worker: worker.value.use },
  });
};

/**
 * The first acceptance of the setup text that this run writes. `init` accepts the hash of its own text: the manifest comes
 * from the text that init writes and the blocks render, so no later read of the files can give other bytes. A setup file
 * that was there before the run is not text of `init`, so the run accepts nothing and names the command that asks the owner.
 */
const ownTextAcceptance = (
  home: string,
  node: string,
  root: RootTexts,
): { readonly acceptance: PlannedAcceptance | null; readonly warnings: readonly string[] } => {
  const [coordinator, worker] = setupAcceptance.setupTextFiles;
  const inSet = [
    { path: coordinator, written: root.setupCoordinatorText, used: root.setup.coordinator },
    { path: worker, written: root.setupWorkerText, used: root.setup.worker },
  ].filter((text) => text.used !== null);
  const entries: ManifestEntry[] = [];
  const earlier: string[] = [];
  for (const text of inSet) {
    if (text.written === null) earlier.push(text.path);
    else entries.push(entryOfText(text.path, text.written));
  }
  if (earlier.length > 0) {
    return {
      acceptance: null,
      warnings: [
        `${program} did not write ${earlier.join(', ')}, so it accepts none of the setup text. ` +
          `${initInTerminalWindow()} Until then, "${commandText(commands.start)}" does not start.`,
      ],
    };
  }
  const input: AcceptanceInput = { root: home, node, file: coordinator, entries, reason: OWN_TEXT_REASON };
  return { acceptance: entries.length === 0 ? null : { input, fromInitYes: true }, warnings: [] };
};

/**
 * The settings of the local file: the owner, no proxy, no worker, the mode of each approval point, and no parent or child.
 * A new root and a received factory write the same file.
 */
export const localSettingsOf = (
  owner: { readonly ownerName: string; readonly approvals: ApprovalChoice },
  github: string | undefined,
  sources: Readonly<Record<string, string>>,
  recipe: RecipeEntry,
  keepSetupTextOn: boolean,
): unknown => ({
  [keys.root.schema]: LOCAL_SCHEMA_VERSION,
  [keys.root.owner]: {
    [keys.owner.display]: owner.ownerName,
    ...(github === undefined ? {} : { [keys.owner.github]: github }),
    [keys.owner.prefix]: defaultOwnerPrefix,
  },
  [keys.root.session]: { [keys.session.proxy]: values.noProxy, [keys.session.statusline]: null },
  [keys.root.proxies]: [],
  [keys.root.workers]: {},
  [keys.root.approval]: owner.approvals.modes,
  [keys.root.parent]: null,
  [keys.root.children]: [],
  [keys.root.sources]: sources,
  [guardKeys.local]: Object.fromEntries(guardsFor(recipe).filter(isSettable).map(({ id }) => [
    id, keepSetupTextOn && id === guardIds.setupText ? guardValues.on : guardValues.off,
  ])),
});

/** The settings of the two config files. The projects are the described projects of the command. */
const settingsOf = (
  checked: CheckedValues,
  github: string | undefined,
  { projects, sources }: ProjectSettings,
  keepSetupTextOn = false,
): { readonly shared: unknown; readonly local: unknown } => ({
  shared: {
    [keys.root.schema]: CONFIG_SCHEMA_VERSION,
    [keys.root.node]: { [keys.node.id]: checked.id, [keys.node.layer]: checked.layer },
    [keys.root.session]: {
      [keys.session.permissionMode]: values.permissionMode,
      [keys.session.effort]: values.efforts[2],
      [keys.session.model]: DEFAULT_MODEL,
    },
    [keys.root.limits]: DEFAULT_LIMITS,
    [keys.root.tracker]: { [keys.tracker.kind]: values.trackerLocal },
    [keys.root.recipe]: {
      [keys.recipe.id]: checked.recipe.id,
      [keys.recipe.variant]: values.variants[0],
      [keys.recipe.projects]: projects,
    },
  },
  local: localSettingsOf(checked, github, sources, checked.recipe, keepSetupTextOn),
});

const parseSettings = (
  input: { readonly shared: unknown; readonly local: unknown },
  registry: RecipeRegistry,
): CliResult<FactoryConfig> => {
  const parsed = parseConfig(input.shared, input.local, registry);
  return parsed.success
    ? ok(parsed.data)
    : usageError(`invalid settings: ${parsed.file}: ${describeIssues(parsed.error)}`, CHECK_FLAGS_REMEDY);
};

/**
 * Run every check that needs no project: the home holds no node, the layer, the recipe, the home is outside every
 * root that the factory list holds, the owner name, the node id, the settings with no project, and CLAUDE.md. A bad value
 * is found before any clone runs, because a clone costs time and disk. This function writes nothing.
 */
const checkOptions = async (
  deps: Deps,
  options: InitOptions,
  home: string,
  indexPath: string,
  registry: RecipeRegistry,
): Promise<CliResult<CheckedOptions>> => {
  // The link rule comes first: a link in the setup folder or the coordinator folder stops the command before any write.
  const plain = await requireNoRootLinks(deps, layoutOf(home));
  if (!plain.ok) return plain;
  const fresh = await checkHomeIsNew(deps, home);
  if (!fresh.ok) return fresh;
  const layer = parseLayer(options.layer);
  if (!layer.ok) return layer;
  const recipe = parseRecipe(options.recipe, registry);
  if (!recipe.ok) return recipe;
  // Every check of the approval flag comes before the first clone and before any write.
  const approvals = await approvalsFromFlags(deps, home, options.yes, recipe.value.approvalPoints, options.approval);
  if (!approvals.ok) return approvals;
  const outside = await checkHomeOutsideRoots(deps, indexPath, home);
  if (!outside.ok) return outside;
  const ownerName = (options.ownerName ?? (await currentConfigValue(deps, 'user.name')) ?? '').trim();
  if (ownerName === '') return usageError(`no ${roles.owner} name`, OWNER_NAME_REMEDY);
  const id = options.name ?? slugify(basename(home));
  if (id === null) {
    return usageError(
      `cannot make a ${roles.node} id from the folder name`,
      `Run "${commandText(commands.init)}" again with ${flagText(flags.name)} ID.`,
    );
  }
  const base = { layer: layer.value, recipe: recipe.value, ownerName, id, approvals: approvals.value };
  // The text of the blocks follows the modes of a root that has no record yet, so it names the owner for each point.
  // After a recorded delegation, `upgrade` renders the text again.
  const settings = parseSettings(
    settingsOf({ ...base, approvals: NO_APPROVALS }, options.ownerGithub, { projects: [], sources: {} }),
    registry,
  );
  if (!settings.ok) return settings;
  const record = await checkInitGuardRecord(deps, { root: home, node: id });
  if (!record.ok) return record;
  const root = await rootTextsOf(deps, layoutOf(home));
  if (!root.ok) return root;
  const modes = await effectiveModes(deps, home, settings.value);
  const templates = blockTemplatesFor(blockInputOf(settings.value, root.value.setup, modes, allOn));
  const blocks = await blockTexts(deps, layoutOf(home).claudeMd, templates);
  if (!blocks.ok) return blocks;
  return ok({ ...base, templates, blocks: blocks.value, root: root.value });
};

/**
 * The place of the factory list. `init` writes the root into the list as its last step, so a command without that place
 * stops before it writes anything (exit 1).
 */
const requireIndexPath = async (deps: Deps): Promise<CliResult<string>> => {
  const indexPath = await indexPathOf(deps);
  if (!indexPath.ok) return indexPath;
  if (indexPath.value !== null) return ok(indexPath.value);
  return failure(
    `the ${places.list} has no place: ${env.stateHome} and ${env.userHome} name no folder`,
    `Set ${env.stateHome} or ${env.userHome} to an absolute folder, then run "${commandText(commands.init)}" again.`,
  );
};

/** Read the system and decide what init writes. This function writes nothing. */
export const planInit = async (
  deps: Deps,
  options: InitOptions,
  registry: RecipeRegistry,
): Promise<CliResult<InitPlan>> => {
  const indexPath = await requireIndexPath(deps);
  if (!indexPath.ok) return indexPath;
  const home = resolve(deps.cwd, options.home ?? '.');
  const checked = await checkOptions(deps, options, home, indexPath.value, registry);
  if (!checked.ok) return checked;
  const planned = await planProjects(deps, home, options.projects, commands.init);
  if (!planned.ok) return planned;
  return planChecked(deps, options, checked.value, indexPath.value, planned.value, registry);
};

/**
 * The plan, after the checks have passed. The clones are there now, so this function describes the projects.
 * The root and the folders above it exist when a clone needed them.
 */
const planChecked = async (
  deps: Deps,
  options: InitOptions,
  checked: CheckedOptions,
  indexPath: string,
  planned: readonly PlannedProject[],
  registry: RecipeRegistry,
): Promise<CliResult<InitPlan>> => {
  const { layer, templates, blocks, root } = checked;
  const home = resolve(deps.cwd, options.home ?? '.');

  const missing = await missingFolders(deps, home);
  if (!missing.ok) return missing;
  // A temp folder of a stopped init is a warning. This run removes nothing.
  const leftover = await leftoverTempFolders(deps, home);
  if (!leftover.ok) return leftover;
  const github = options.ownerGithub ?? (await detectGithubLogin(deps));

  const projects = await describeProjects(deps, planned, checked.recipe);
  if (!projects.ok) return projects;

  const own = ownTextAcceptance(home, checked.id, root);
  const keepSetupTextOn = own.acceptance === null;
  const config = parseSettings(settingsOf(checked, github, projects.value, keepSetupTextOn), registry);
  if (!config.ok) return config;
  const stateFiles = stateFilesOf(templates, blocks.workerText, queueKeyOf(checked.recipe));
  if (!stateFiles.ok) return stateFiles;

  const texts = renderConfig(config.value);
  return ok({
    home,
    received: false,
    acceptance: own.acceptance,
    indexPath,
    createdRoot: missing.value.at(-1) ?? null,
    config: config.value,
    configText: texts.shared,
    localConfigText: texts.local,
    claudeOriginal: blocks.original,
    claudeText: blocks.claudeText,
    templates,
    gitignoreOriginal: root.gitignoreOriginal,
    gitignoreText: root.gitignoreText,
    gitignoreDropped: root.dropped,
    setupCoordinatorText: root.setupCoordinatorText,
    setupWorkerText: root.setupWorkerText,
    stateFiles: stateFiles.value,
    approvals: checked.approvals,
    warnings: [
      ...(checked.recipe.roles.nameForLayer(layer) === null
        ? [`Layer ${layer} has no role template: ${files.claudeMd} holds the safety and context blocks.`]
        : []),
      ...leftover.value.map(tempFolderWarning),
      ...projects.value.warnings,
      ...own.warnings,
    ],
  });
};

/** The folders that init creates, from the home up to the topmost one, so the deepest folder comes first. */
const createdFolders = (home: string, createdRoot: string | null): readonly string[] => {
  const folders: string[] = [];
  if (createdRoot === null) return folders;
  let current = home;
  for (let level = 0; level < MAX_PARENT_LEVELS; level += 1) {
    folders.push(current);
    const parent = dirname(current);
    if (current === createdRoot || parent === current) break;
    current = parent;
  }
  return folders;
};

/** The mode of a file that the config repo shares. */
const SHARED_FILE_MODE = 0o644;

const withShareDrop = (error: CliError, drop: string | null): CliError => withErrorFacts(error, drop === null ? [] : [drop]);

const keptInitState = Symbol('keptInitState');
type InitApplyResult = Result<InitResult, CliError & { readonly [keptInitState]?: true }>;

/**
 * Write the node: first into a staging folder, then the state folder, the coordinator folder with its CLAUDE.md, the
 * setup text and the root `.gitignore`, the local file, the shared config file, the root repo, and last the entry in the
 * factory list. A step that fails undoes the steps before it, and the command exits 1. The approval records and the setup
 * acceptance come after the entry in the factory list, and a record that fails is a warning, not a failure of the run.
 * For a received factory the plan says `received`: the shared file, the root `.gitignore`, the setup texts and the root
 * repo are there already, so those steps are left out, and the undo never touches them.
 * Before each write, init checks whether the target is there. The record `touched` marks a path only when this run makes
 * it, so the undo never removes a path that was there before. A text that init changed in place (`CLAUDE.md` and
 * `.gitignore`) is written back as it was.
 */
export const applyInit = async (deps: Deps, plan: InitPlan): Promise<InitApplyResult> => {
  const layout = layoutOf(plan.home);
  const size = checkBlockFileSize(layout.claudeMd, plan.claudeText);
  if (!size.ok) return size;
  const staging = stagingDirOf(plan.home, deps.pid);
  const dropped = plan.gitignoreDropped ?? [];
  let shareBackup: ShareBackup | null = null;
  const touched = {
    state: false,
    coordinatorDir: false,
    claude: false,
    setupDir: false,
    setupFile: false,
    setupRolesDir: false,
    setupWorkerFile: false,
    gitignore: false,
    local: false,
    config: false,
    rootGit: false,
    /** The folders above the factory list that the write of the list can make, the deepest first. */
    listFolders: [] as readonly string[],
  };

  /** Make a folder. The result is true when this run made it, and false when the folder was there. */
  const makeFolder = async (folder: string): Promise<CliResult<boolean>> => {
    const kind = await deps.fs.stat(folder);
    if (!kind.ok) return kind;
    const made = await deps.fs.mkdir(folder);
    return made.ok ? ok(kind.value === null) : made;
  };

  /** A path that init must make is not there. A path that another program made during the run is never replaced. */
  const requireAbsent = async (path: string, name: string): Promise<CliResult<void>> => {
    const kind = await deps.fs.stat(path);
    if (!kind.ok) return kind;
    return kind.value === null ? ok(undefined) : failure(`${name} was made by another program during the run`);
  };

  /**
   * A text that init changes in place is still the text that the plan read: absent when the plan found no file, else
   * equal to it. A file that another program made or changed during the run is never replaced.
   */
  const requireUnchanged = async (path: string, planned: string | null, name: string): Promise<CliResult<void>> => {
    const kind = await deps.fs.stat(path);
    if (!kind.ok) return kind;
    let unchanged = kind.value === null && planned === null;
    if (kind.value === 'file' && planned !== null) {
      const read = await deps.fs.readTextLimited(path, maxFileBytes, 'fatal');
      if (!read.ok) return read;
      unchanged = read.value === planned;
    }
    return unchanged ? ok(undefined) : failure(`${name} was made or changed by another program during the run`);
  };

  /** Undo only what this run made. A step that fails is named in the message. */
  const rollback = async (cause: CliError): Promise<InitApplyResult> => {
    const problems: string[] = [];
    const undo = async (step: Promise<CliResult<void>>): Promise<void> => {
      const result = await step;
      if (!result.ok) problems.push(result.error.message);
    };
    for (const folder of touched.listFolders) await undo(deps.fs.removeEmptyDir(folder));
    await undo(deps.fs.remove(staging));
    if (touched.rootGit) await undo(deps.fs.remove(join(plan.home, GIT_ENTRY)));
    const restore = (path: string, text: string, previous: string | null = null) =>
      restoreFile(deps, layout.home, { path, text, previous });
    if (touched.config) await undo(restore(layout.configFile, plan.configText));
    if (touched.local) await undo(restore(layout.localConfigFile, plan.localConfigText));
    const restoredIgnore = touched.gitignore ? await restore(layout.gitignoreFile, plan.gitignoreText, plan.gitignoreOriginal) : null;
    if (restoredIgnore?.ok === false) problems.push(restoredIgnore.error.message);
    if (touched.setupWorkerFile && plan.setupWorkerText !== null) await undo(restore(layout.setupWorkerFile, plan.setupWorkerText));
    if (touched.setupRolesDir) await undo(deps.fs.removeEmptyDir(layout.setupRolesDir));
    if (touched.setupFile && plan.setupCoordinatorText !== null) await undo(restore(layout.setupCoordinatorFile, plan.setupCoordinatorText));
    if (touched.setupDir) await undo(deps.fs.removeEmptyDir(layout.setupDir));
    if (touched.claude) {
      await undo(withStateLock(deps, layout, () => restore(layout.claudeMd, plan.claudeText, plan.claudeOriginal)));
    }
    if (touched.coordinatorDir) await undo(deps.fs.removeEmptyDir(layout.coordinatorDir));
    const kept = touched.state ? await keepNewState(deps, layout) : null;
    if (kept === null) {
      for (const folder of createdFolders(plan.home, plan.createdRoot)) await undo(deps.fs.removeEmptyDir(folder));
    }
    const notes = kept === null ? [] : [kept.ok ? `The state folder is at ${kept.value}. Nothing in it was deleted.` : kept.error.message];
    if (problems.length > 0) notes.push(`These steps of the undo failed, so some changes stay: ${problems.join('; ')}.`);
    const error: CliError = {
      ...(notes.length === 0 ? { ...cause, message: `${cause.message} (nothing was changed)` } : withErrorFacts(cause, notes)),
      ...(kept?.ok === false ? { hint: kept.error.hint ?? kept.error.message } : {}),
    };
    if (kept === null) return err(error);
    if (shareBackup === null) return err({ ...error, [keptInitState]: true });
    const backup = kept.ok ? join(kept.value, relative(layout.stateDir, shareBackup.path)) : shareBackup.path;
    const saved = await deps.fs.lstat(backup);
    const path = saved.ok && saved.value === 'file' ? relative(layout.home, backup) : undefined;
    const warning = shareDropWarning(dropped, false, path);
    const drop = restoredIgnore?.ok === true && warning !== null ? `${warning} The undo restored ${files.gitignore}.` : warning;
    return err({ ...withShareDrop(error, drop), [keptInitState]: true });
  };

  // The link rule is checked once more before the first write, because the clones before this step take time.
  const plain = await requireNoRootLinks(deps, layout);
  if (!plain.ok) return plain;

  const madeState = await makeStateFolder(deps, layout, staging, plan.stateFiles);
  if (!madeState.ok) return rollback(madeState.error);
  const identity = madeState.value.committed;
  touched.state = true;

  if (!plan.received && dropped.length > 0 && plan.gitignoreOriginal !== null) {
    const saved = await backupRootGitignore(deps, layout, plan.gitignoreOriginal);
    if (!saved.ok) return rollback(saved.error);
    shareBackup = saved.value;
  }

  const coordinatorDir = await makeFolder(layout.coordinatorDir);
  if (!coordinatorDir.ok) return rollback(coordinatorDir.error);
  touched.coordinatorDir = coordinatorDir.value;
  // State staging and its first commit have ended. Check the installed ignore file under the lock before saving bases.
  const claude = await withStateLock(deps, layout, async () => {
    const unchanged = await requireUnchanged(layout.claudeMd, plan.claudeOriginal, join(dirs.coordinator, files.claudeMd));
    if (!unchanged.ok) return unchanged;
    const bases = await baseFilesFor(deps, layout, plan.templates, commands.init);
    if (!bases.ok) return bases;
    const file = { path: layout.claudeMd, text: plan.claudeText, expected: plan.claudeOriginal };
    return writeAll(deps, layout.home, [...bases.value, file], [], commands.init);
  });
  if (!claude.ok) return rollback(claude.error);
  touched.claude = true;

  // The setup texts are the texts that a person shares. A file that is there already keeps its text.
  if (plan.setupCoordinatorText !== null || plan.setupWorkerText !== null) {
    const setupDir = await makeFolder(layout.setupDir);
    if (!setupDir.ok) return rollback(setupDir.error);
    touched.setupDir = setupDir.value;
  }
  if (plan.setupCoordinatorText !== null) {
    const setup = await deps.fs.writeTextExclusive(layout.setupCoordinatorFile, plan.setupCoordinatorText, SHARED_FILE_MODE);
    if (!setup.ok) return rollback(setup.error);
    if (!setup.value) {
      return rollback(failure(`${join(dirs.setup, files.setupCoordinator)} was made by another program during the run`).error);
    }
    touched.setupFile = true;
  }
  if (plan.setupWorkerText !== null) {
    const rolesDir = await makeFolder(layout.setupRolesDir);
    if (!rolesDir.ok) return rollback(rolesDir.error);
    touched.setupRolesDir = rolesDir.value;
    const setup = await deps.fs.writeTextExclusive(layout.setupWorkerFile, plan.setupWorkerText, SHARED_FILE_MODE);
    if (!setup.ok) return rollback(setup.error);
    if (!setup.value) {
      return rollback(failure(`${join(dirs.setup, dirs.roles, files.worker)} was made by another program during the run`).error);
    }
    touched.setupWorkerFile = true;
  }

  if (!plan.received) {
    const gitignoreUnchanged = await requireUnchanged(layout.gitignoreFile, plan.gitignoreOriginal, files.gitignore);
    if (!gitignoreUnchanged.ok) return rollback(gitignoreUnchanged.error);
    const gitignore = await deps.fs.writeTextAtomic(layout.gitignoreFile, plan.gitignoreText, layout.home);
    if (!gitignore.ok) return rollback(gitignore.error);
    touched.gitignore = true;
  }

  // The local file comes before the shared file, which marks the home as a node. The local file has mode 600 from the start.
  // A local file or a shared file that is there already is never replaced, and the undo never removes it.
  const localAbsent = await requireAbsent(layout.localConfigFile, files.localConfig);
  if (!localAbsent.ok) return rollback(localAbsent.error);
  const local = await deps.fs.writeTextAtomic(layout.localConfigFile, plan.localConfigText, layout.home, localFileModes.private);
  if (!local.ok) return rollback(local.error);
  touched.local = true;

  // A received factory has its shared file and its root repo already: init never writes or removes them.
  let rootCommitted = false;
  if (!plan.received) {
    const configAbsent = await requireAbsent(layout.configFile, files.config);
    if (!configAbsent.ok) return rollback(configAbsent.error);
    const config = await deps.fs.writeTextAtomic(layout.configFile, plan.configText, layout.home);
    if (!config.ok) return rollback(config.error);
    touched.config = true;

    // A git folder that was there before the run is never removed. `initRootRepo` refuses to use it.
    const gitFolder = await deps.fs.stat(join(plan.home, GIT_ENTRY));
    if (!gitFolder.ok) return rollback(gitFolder.error);
    touched.rootGit = gitFolder.value === null;
    const madeRepo = await initRootRepo(deps, plan.home, {
      paths: sharedRootPaths,
      message: rootRepo.commitMessage,
      branch: rootRepo.branch,
    });
    if (!madeRepo.ok) return rollback(madeRepo.error);
    rootCommitted = madeRepo.value.committed;
  }

  // The entry in the factory list is the last step. When it fails, the root is not registered, so init undoes its work,
  // and also the folders of the list that the write made.
  const listFolders = await missingFolders(deps, dirname(plan.indexPath));
  if (!listFolders.ok) return rollback(listFolders.error);
  touched.listFolders = listFolders.value;
  // A root that this run makes is the own root of the user. A received factory is always received, also when an old entry
  // of the folder says own.
  const recorded = await recordNode(deps, plan.indexPath, {
    home: plan.home,
    id: plan.config.core.node.id,
    projects: plan.config.recipe.projects.map((project) => project.path),
    origin: plan.received ? 'received' : 'own',
    newRoot: !plan.received,
  });
  if (!recorded.ok) {
    return rollback(
      failure(recorded.error, `Fix the cause, then run "${commandText(commands.init)}" again. A second run works in the same folder.`)
        .error,
    );
  }

  // An entry that is saved with only its lock file left counts as written: the run keeps its work and warns.
  const listWarnings = recorded.value.warning === null ? [] : [recorded.value.warning];

  // The records come after the entry in the factory list, so a run that fails leaves no record. A record that cannot be
  // written is a warning: the run keeps its work, and the point counts as `owner`.
  const approvals = await recordApprovals(
    deps,
    plan.home,
    plan.config.core.node.id,
    plan.config.entry.approvalPoints,
    plan.approvals,
  );
  // The setup acceptance comes last for the same reason. A write that fails is a warning: the run keeps its work, and
  // `start` stops until the owner accepts the files.
  const accepted = await recordAcceptance(deps, plan.acceptance);

  return ok({
    committed: identity,
    rootCommitted,
    approval: approvals.modes,
    accepted: accepted.accepted,
    gitignoreBackup: shareBackup === null ? null : relative(layout.home, shareBackup.path),
    guardWarnings: madeState.value.warnings,
    guardDetails: madeState.value.guardDetails,
    warnings: [
      ...(identity
        ? []
        : [
            `No git identity: the first commit of ${dirs.state} was not made. ` +
              'Set user.name and user.email, then commit there.',
          ]),
      ...(rootCommitted || plan.received ? [] : [rootRepo.noIdentity]),
      ...madeState.value.warnings,
      ...listWarnings,
      ...approvals.warnings,
      ...accepted.warnings,
    ],
  });
};

/**
 * Write a setup acceptance through its writer. A write that fails gives a warning and no acceptance. An acceptance that is
 * saved with only its lock file left counts as accepted, with a warning that names the lock file.
 */
export const recordAcceptance = async (
  deps: Deps,
  acceptance: PlannedAcceptance | null,
): Promise<{ readonly accepted: boolean; readonly warnings: readonly string[] }> => {
  if (acceptance === null) return { accepted: false, warnings: [] };
  const written = await recordSetupAcceptance(deps, acceptance.input, acceptance.fromInitYes ? { fromInitYes: true } : {});
  return written.ok
    ? { accepted: true, warnings: written.value.warning === null ? [] : [written.value.warning] }
    : {
        accepted: false,
        warnings: [
          `The setup acceptance was not written (${written.error.message}). ` +
            `Run "${commandText(commands.init)}" in a terminal window to accept the files.`,
        ],
      };
};

const CONFIRM_INIT_PREFIX = `Run "${commandText(commandLines.guardConfirm)}" in your terminal window to confirm the ${roles.owner} prefix.`;
const INIT_GUARDS_STAY_ON = 'Every guard stays on.';

/** Keep the hook error and its remedy when init stops before the guard record write. */
export const withInitGuardHint = (error: CliError): CliResult<never> => err({
  ...error,
  hint: [error.hint, INIT_GUARDS_STAY_ON, CONFIRM_INIT_PREFIX, `Optional: ${guardStartWords.confirmOff}`].filter(Boolean).join(' '),
});

/** Record after all init files and hook settings are saved. A failure keeps the files and clones. */
export const recordInitGuards = async (deps: Deps, plan: InitPlan): Promise<CliResult<{
  readonly lines: CommandOutput['lines']; readonly warnings: readonly string[];
}>> => {
  const { core, entry } = plan.config;
  const localOff = guardsFor(entry).filter((guard) => isSettable(guard) && core.guards[guard.id] === guardValues.off);
  const offRemedy = guardStartWords.confirmOff;
  if (!requireGuardChannel(deps, commands.init).ok) return ok({ lines: [], warnings: [
    `No ${roles.owner} prefix record was written. ${CONFIRM_INIT_PREFIX}`,
    `${INIT_GUARDS_STAY_ON} ${offRemedy}`,
  ] });
  const written = await recordGuards(deps, {
    root: plan.home, node: core.node.id, prefix: core.owner.prefix,
    change: localOff.map((guard) => ({ guard, value: guardValues.off })),
  });
  if (!written.ok) return failure(`The files stay, but the guard record could not be written: ${written.error.message}`, `${CONFIRM_INIT_PREFIX} ${offRemedy}`);
  const off = localOff.filter(({ id }) => core.shared_guards[id] !== guardValues.on);
  return ok({
    lines: [{ level: 'text', text: guardStartWords.init(off.length, off.filter(({ harm }) => harm).length) }],
    warnings: written.value.warning === null ? [] : [written.value.warning],
  });
};

/** The projects of the command: the git work trees that the command found come first, when the home is proposed. */
const projectsOf = (deps: Deps, flagValues: readonly string[], found: readonly string[]): readonly string[] => [
  ...found,
  ...flagValues.filter((argument) => !found.includes(resolve(deps.cwd, argument))),
];

export const runInit = async (
  deps: Deps,
  options: InitOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  // The place of the factory list is checked before init writes anything.
  const indexPath = await requireIndexPath(deps);
  if (!indexPath.ok) return indexPath;
  const chosen = await chooseHome(deps, options);
  if (!chosen.ok) return chosen;
  const { home, found, skipped, truncated } = chosen.value;
  // The warning about instruction files comes before any question or change, and it never stops the command.
  await warnInstructionFiles(deps, home);
  // A factory that is there already goes its own way. With no local file, it arrived; with both config files, `init` ran
  // here before, or the folder moved.
  if (chosen.value.kind === 'received') return runReceived(deps, options, indexPath.value, home, registry);
  if (chosen.value.kind === 'both') return runExisting(deps, options, indexPath.value, home, registry);

  // A bad value must give its error before any clone runs, because a clone costs time and disk.
  const checked = await checkOptions(deps, options, home, indexPath.value, registry);
  if (!checked.ok) return checked;
  // The questions come after the checks, so a refused run asks nothing, and before the first clone.
  const asked = await askApprovals(
    deps,
    options.yes,
    checked.value.recipe.approvalPoints,
    checked.value.approvals,
  );
  if (!asked.ok) return asked;
  const answered: CheckedOptions = { ...checked.value, approvals: asked.value };

  // The clones come before the plan, because the plan reads each project. Every check of the paths of the projects
  // comes before the first clone. When a later step fails, the clones that this run made are removed again.
  // A folder that was there before the run is never removed.
  const projects = await planProjects(deps, home, projectsOf(deps, options.projects, found), commands.init);
  if (!projects.ok) return projects;
  // The hook settings come after the last write. A run that can not get the consent for them stops here, before any write.
  // A new node has the default idle compaction value, the same value that its config file gets.
  const idleCompaction = values.defaultIdleCompaction;
  const consent = await checkHookConsent(deps, home, options.yes, idleCompaction);
  if (!consent.ok) return consent;
  let madeForClear: readonly string[] = [];
  const cleared = await clearInitGuardRecord(deps, { root: home, node: checked.value.id }, files.config, async () => {
    const made = await makeRootFolders(deps, home);
    if (!made.ok) return made;
    madeForClear = made.value;
    return ok(undefined);
  });
  if (!cleared.ok) return undoClones(deps, [], madeForClear, cleared.error);
  // Make the folders before git clones, so the undo can remove them.
  const parents = madeForClear.length === 0 && projects.value.some((project) => !project.present)
    ? await makeRootFolders(deps, home) : ok(madeForClear);
  if (!parents.ok) return parents;
  const cloned = await runClones(deps, projects.value, parents.value);
  if (!cloned.ok) return cloned;
  const made = cloned.value;

  const plan = await planChecked(deps, { ...options, home }, answered, indexPath.value, projects.value, registry);
  if (!plan.ok) return undoClones(deps, made, parents.value, plan.error);
  const applied = await applyInit(deps, plan.value);
  if (!applied.ok) return undoClones(deps, made, applied.error[keptInitState] ? [] : parents.value, applied.error);
  const backupPath = async (): Promise<string | undefined> => {
    const path = applied.value.gitignoreBackup;
    if (path === null) return undefined;
    const saved = await deps.fs.lstat(join(home, path));
    return saved.ok && saved.value === 'file' ? path : undefined;
  };
  const dropped = answered.root.dropped;
  const dropWarning = async (): Promise<string | null> => shareDropWarning(dropped, false, await backupPath());
  // A repeat init can finish the hook step only. Use guard confirm and guard set for the records.
  const { guardWarnings, guardDetails } = applied.value;
  const withGuardWarnings = (error: CliError) => withErrorFacts(error, guardWarnings, guardDetails);
  const hook = await writeHookSettings(deps, plan.value.home, options.yes, idleCompaction);
  if (!hook.ok) return withInitGuardHint(withGuardWarnings(withShareDrop(hook.error, await dropWarning())));
  const guards = await recordInitGuards(deps, plan.value);
  if (!guards.ok) return err(withGuardWarnings(withShareDrop(guards.error, await dropWarning())));
  if (options.json !== true) await runHomeTrust(deps, home, plan.value.config.core.session.agent);
  const notes = truncated ? [`Only the first ${MAX_SCAN_ENTRIES} entries of ${deps.cwd} were read.`] : [];
  const warnings = [...plan.value.warnings, ...applied.value.warnings, ...hook.value.warnings, ...guards.value.warnings, ...notes];
  const saved = await backupPath();
  const withShareWarning = (showLines: boolean): readonly string[] => {
    const drop = shareDropWarning(dropped, showLines, saved);
    return drop === null ? warnings : [...warnings, drop];
  };

  const written = [
    files.config,
    files.localConfig,
    files.gitignore,
    ...(plan.value.setupCoordinatorText === null ? [] : [join(dirs.setup, files.setupCoordinator)]),
    ...(plan.value.setupWorkerText === null ? [] : [join(dirs.setup, dirs.roles, files.worker)]),
    join(dirs.coordinator, files.claudeMd),
    `${dirs.state}/`,
    ...hook.value.written,
  ];
  return ok({
    lines: [
      { level: 'text', text: `Created the ${roles.node} "${plan.value.config.core.node.id}" in ${plan.value.home}.` },
      ...written.map((name) => ({ level: 'text' as const, text: `  ${name}` })),
      ...made.map((target) => ({ level: 'text' as const, text: `Cloned into ${target}.` })),
      ...skipped.map((folder) => ({ level: 'text' as const, text: `Skipped ${folder.path}: ${folder.reason}.` })),
      ...approvalLines(plan.value.home, applied.value.approval),
      ...(plan.value.acceptance === null ? [] : acceptanceLines(plan.value.acceptance, applied.value.accepted)),
      ...guards.value.lines,
      {
        level: 'text',
        text: `Next: run "${commandText(commands.doctor)} ${flagText(flags.home)} ${plan.value.home}".`,
      },
    ],
    json: {
      schema: schemaIds.init,
      home: plan.value.home,
      nodeId: plan.value.config.core.node.id,
      files: written,
      cloned: made,
      skipped,
      committed: applied.value.committed,
      rootCommitted: applied.value.rootCommitted,
      approval: applied.value.approval,
      accepted: applied.value.accepted,
      warnings: withShareWarning(false),
    },
    warnings: [...withShareWarning(options.json !== true), ...(options.json === true ? [] : guardDetails)],
    failed: false,
  });
};
