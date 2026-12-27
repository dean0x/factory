import { join } from 'node:path';
import { failure, safetyRefusal, usageError, withErrorFacts, type CliResult } from '../cli/errors.js';
import type { CommandOutput, OutLine } from '../cli/output.js';
import { inspectSharedConfig } from '../config/load.js';
import { renderConfig } from '../config/render.js';
import { localConfigSchema, mergeConfig, type FactoryConfig, type SharedConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { currentConfigValue } from '../core/git.js';
import { entryOfHome, readHomeIndex } from '../core/home-index.js';
import { err, ok } from '../core/result.js';
import { describeIssues } from '../core/zod.js';
import { refuse } from '../migrate/inspect.js';
import { queueKeyOf, type RecipeRegistry } from '../recipes/index.js';
import {
  commands,
  commandText,
  dirs,
  env,
  files,
  flags,
  flagText,
  keys,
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
import { readFactoryList } from './init-home.js';
import { checkHookTarget, writeHookSettings } from './init-hook.js';
import { planReceivedProjects, runClones, undoClones } from './init-clone.js';
import { rootWarnings, scanRoot } from './root-content.js';

/**
 * `init` in a folder that holds `factory.yaml` and no local file: a factory that arrived, for example with `git clone`.
 * `init` shows the findings of the root checks as warnings, and it never changes `factory.yaml`, `setup/` or the root `.gitignore`.
 *
 * `init` in a folder that holds both config files uses `checkReceivedRoot` too.
 */

/** What `checkReceivedRoot` finds in a received root, before anything is written. */
export interface ReceivedRoot {
  readonly layout: Layout;
  readonly shared: SharedConfig;
  /** The findings of the root checks, as warnings with their remedies. */
  readonly warnings: readonly string[];
}

/** On a received root, a state path in any form is an error. The folder holds the history of a node, so init never replaces it. */
const requireNoStateFolder = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const kind = await deps.fs.lstat(layout.stateDir);
  if (!kind.ok) return kind;
  return kind.value === null
    ? ok(undefined)
    : failure(
        `${dirs.state} exists in the received ${places.folder} ${layout.home}, so ${program} does not make the state folder`,
        `Move ${dirs.state} away, then run "${commandText(commands.init)}" again.`,
      );
};

/** On a root that holds both config files, the state path is a folder or it is not there. Any other form is a stop. */
const requireStateFolderOrNone = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const kind = await deps.fs.stat(layout.stateDir);
  if (!kind.ok) return kind;
  return kind.value === null || kind.value === 'dir'
    ? ok(undefined)
    : safetyRefusal(`${layout.stateDir} is not a folder`, `Move ${layout.stateDir} away, then run "${commandText(commands.init)}" again.`);
};

/**
 * The checks of a received root, which write nothing: the shared file is valid, and the state path is not there. The findings of the
 * root checks are warnings. A root that holds both config files has a state folder of its own: with `keepState`, a folder is
 * right, and a state path of any other form is a stop.
 */
export const checkReceivedRoot = async (
  deps: Deps,
  home: string,
  registry: RecipeRegistry,
  checks: { readonly keepState?: boolean } = {},
): Promise<CliResult<ReceivedRoot>> => {
  const layout = layoutOf(home);
  const shared = await inspectSharedConfig(deps, home, registry);
  if (shared.kind !== 'valid') return refuse(shared, files.config);
  const noState = checks.keepState === true ? await requireStateFolderOrNone(deps, layout) : await requireNoStateFolder(deps, layout);
  if (!noState.ok) return noState;
  return ok({ layout, shared: shared.value, warnings: rootWarnings(await scanRoot(deps, home, shared.value)) });
};

interface OwnerFields {
  readonly name: string;
  readonly github: string | undefined;
}

/** The name of the owner, and the line that tells where a name comes from that no person gave. */
export interface OwnerName {
  readonly name: string;
  readonly note: string | null;
}

/** The name of the flag, then the one of git, then the login name. A flag with a blank value stays blank, and the settings check refuses it. */
export const ownerNameOf = async (deps: Deps, options: InitOptions): Promise<OwnerName> => {
  if (options.ownerName !== undefined) return { name: options.ownerName.trim(), note: null };
  const gitName = await currentConfigValue(deps, 'user.name');
  if (gitName !== null && gitName !== '') return { name: gitName, note: null };
  const login = [deps.env[env.loginName], deps.env[env.userName]].map((name) => name?.trim()).find((name) => name);
  const name = login ?? roles.owner;
  const source = login === undefined ? `The ${roles.owner} has no name yet, so the name is` : `The ${roles.owner} name is the login name`;
  return { name, note: `${source} "${name}". To change it, edit ${keys.root.owner}.${keys.owner.display} in ${files.localConfig}.` };
};

/** The remedy line of settings that are not valid because of the values of the flags. */
export const CHECK_FLAGS_REMEDY = `Check the flags. Then run "${commandText(commands.init)}" again.`;

/** The personal values: the flags win, then the git identity and the GitHub login. */
const ownerFieldsOf = async (deps: Deps, options: InitOptions): Promise<OwnerFields & OwnerName> => ({
  ...(await ownerNameOf(deps, options)),
  github: options.ownerGithub ?? (await detectGithubLogin(deps)),
});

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

/** What arrived, for the output: the repos with their URLs, the node id and the shared values. */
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
 * `init` for a received factory. Every check comes before the first clone and before the first write. A run that fails after
 * a clone removes the clones that it made.
 */
export const runReceived = async (
  deps: Deps,
  options: InitOptions,
  indexPath: string,
  home: string,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const applies = requireFlagsThatApply(options);
  if (!applies.ok) return applies;

  const root = await checkReceivedRoot(deps, home, registry);
  if (!root.ok) return root;
  const { shared } = root.value;
  const id = shared.core.node.id;
  const list = await readFactoryList(deps, indexPath);
  if (!list.ok) return list;
  const projects = await planReceivedProjects(deps, home, shared.recipe.projects, commands.init);
  if (!projects.ok) return projects;
  const setup = await readSetupTexts(deps, root.value.layout, commands.init);
  if (!setup.ok) return setup;

  const listing = listingOf(home, shared);
  const owner = await ownerFieldsOf(deps, options);
  // The hook settings come after the last write. The check of their target comes before the first write.
  const idleCompaction = shared.core.session.idle_compaction;
  const target = await checkHookTarget(deps, home, idleCompaction);
  if (!target.ok) return target;

  const planned = await planReceived(deps, {
    home,
    indexPath,
    root: root.value,
    owner,
    setup: setup.value,
    warnings: [
      ...root.value.warnings,
      ...(owner.note === null ? [] : [owner.note]),
      ...(await sameIdWarnings(deps, indexPath, home, id)),
      ...projects.value.warnings,
    ],
  });
  if (!planned.ok) return planned;

  const cloned = await runClones(deps, projects.value.planned, []);
  if (!cloned.ok) return cloned;
  const applied = await applyInit(deps, planned.value);
  if (!applied.ok) return undoClones(deps, cloned.value, [], applied.error);
  const hook = await writeHookSettings(deps, home, idleCompaction);
  if (!hook.ok) return err(withErrorFacts(hook.error, applied.value.warnings));

  const warnings = [...planned.value.warnings, ...applied.value.warnings];
  const written = [files.localConfig, join(dirs.coordinator, files.claudeMd), `${dirs.state}/`, ...hook.value];
  return ok({
    lines: [
      { level: 'text', text: `Registered the received ${roles.node} "${id}" in ${home}.` },
      ...listing.map((line): OutLine => ({ level: 'text', text: line })),
      ...written.map((name): OutLine => ({ level: 'text', text: `  ${name}` })),
      ...cloned.value.map(({ target }): OutLine => ({ level: 'text', text: `Cloned into ${target}.` })),
      { level: 'text', text: `Next: run "${commandText(commands.doctor)} ${flagText(flags.home)} ${home}".` },
    ],
    json: {
      schema: schemaIds.init,
      home,
      nodeId: id,
      received: true,
      files: written,
      cloned: cloned.value.map(({ target }) => target),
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
