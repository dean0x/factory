import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  fileOfTarget,
  inspectBlocks,
  isBlockRecorded,
  recordedBlockNames,
  renamedFromOf,
  type BlockStatus,
} from '../blocks/status.js';
import { asSentence, exitCodeFor, exitCodeOf, failure, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import { printable, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import { agreeWithLister, locateTreeTarget } from '../comms/tree-target.js';
import { ACCEPT_ANSWER, type Deps } from '../core/deps.js';
import { inspectConfig, loadConfig, parseConfigTexts, readNodeIdentity, settleLocalMode } from '../config/load.js';
import { ignoredKeysLine } from '../config/ignored.js';
import type { FactoryConfig } from '../config/schema.js';
import { GIT_ENTRY, requireStateRepoCommit, type StateRepoReady } from '../core/git.js';
import { locateHomeFolder, type LocatedHome, type NodeIdReader } from '../core/home.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { indexPathOf, recordNode } from '../core/home-index.js';
import { err, ok } from '../core/result.js';
import { isSameOrInside } from '../core/paths.js';
import { requireNoRootLinks } from '../core/root-paths.js';
import { noLock, type CheckLock } from '../core/safe-write.js';
import { blockRenamesOf } from '../migrate/files.js';
import {
  actionTreeStates,
  blockMergeActions,
  blockNames,
  commands,
  commandText,
  configValueWarning,
  dirs,
  flags,
  flagText,
  keys,
  localFileModes,
  maxFileBytes,
  places,
  program,
  roles,
  rootRepo,
  schemaIds,
  stateKeys,
  stateSaveWords,
  treeReasons,
  upgradeTreeFailureReason,
} from '../names.js';
import { beforeSaveWrite, isPartialSave, landSave, prepareSave, saveUndoCheck, undoSave, type SaveJournal, type UndoInput } from '../state/save.js';
import { readGitignore, shareDropWarning } from '../state/gitignore.js';
import { pruneKeptTexts } from '../state/kept-texts.js';
import type { KeptSettings } from '../state/session-settings.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { nodeStateSchema } from '../state/schema.js';
import { readSetupTexts } from '../state/setup-text.js';
import { withStateLock } from '../state/state-lock.js';
import {
  applyMoves,
  backup,
  backupBlocks,
  blockFileTexts,
  blockVersionMismatches,
  configFileText,
  inStateRepo,
  localFileText,
  makeRootRepo,
  pruneBackups,
  readSaveText,
  stateFileText,
  writeAll,
  type BlockBackup,
  type MadeRootRepo,
  type NewFile,
} from '../upgrade/apply.js';
import {
  closedPacketLine, dryPacketLines, packetSummaryOf, planMerge, planMerges, planPacketChanges, type PacketInputs,
} from '../upgrade/merge-plan.js';
import { removeOldHook } from '../upgrade/old-hook.js';
import { fileOfRetired, keptSetupLine, planRetiredBlocks, planTextlessSetup, retiredBlockLines } from '../upgrade/retired-blocks.js';
import { stoppedRunFiles } from '../upgrade/stopped-run.js';
import {
  baseFilesFor, checkBaseFolders, checkPacketFolders, clearClosedPackets, closePacket, inputHashOf,
  packetCloseWarning, packetFileOf, packetInputsChanged, planBaseWrites, planPacketClose, preparePacketStore,
  pruneBases, skipBaseCopies, type ClosedPacketFile, type PacketClose,
} from '../upgrade/merge-store.js';
import {
  isChange,
  migratedFile,
  planBlock,
  planBlockSet,
  planBoardQueueKey,
  planFile,
  planFiles,
  planLines,
  planLocal,
  planRoot,
  planRootMoves,
  planStateGitignore,
  mergeIgnoreRuleLine,
  refusalOf,
  settleSetupBlocks,
  type BlockPlan,
  type BoardQueueKeyPlan,
  type FilesPlan,
} from '../upgrade/plan.js';
import { applyHookSettings, hookPlanLines, keptSettingsLine, planHookSettings } from '../upgrade/hook-settings.js';
import { specFor, type UpgradeSpec } from '../upgrade/spec.js';
import { checkTemplateFileBytes, planTemplateFiles, type TemplateFileChange } from '../upgrade/template-files.js';
import { workerSettingsBackupsOf } from '../workers/registry.js';
import { roleTextSizeWarning } from '../workers/role-text.js';
import { registrationFault, runActionTree, treeConfigFault, treeFaultOf, withoutTreePrompt, type TreeFault, type TreeNodeResult, type TreeTarget } from './tree-run.js';

export interface UpgradeOptions {
  readonly home: string | undefined;
  readonly dryRun: boolean;
  readonly overwrite: readonly string[];
  /** Outside a tree run: consent to the registration of an old node. A tree run accepts it with no effect. */
  readonly yes: boolean;
  readonly tree?: boolean;
}

interface UpgradeJson extends JsonDoc {
  readonly changed: boolean;
  readonly backup: string | null;
  readonly hookSettings: readonly string[];
}

interface UpgradeOutput extends CommandOutput {
  readonly json: UpgradeJson;
  readonly part?: boolean;
}

const upgradeHome = (deps: Deps, home: string | undefined, registry: RecipeRegistry, tree: boolean, checkedRealHome = false) => {
  const readIdentity: NodeIdReader = (readDeps, folder) => readNodeIdentity(readDeps, folder, registry);
  return locateHomeFolder(deps, home, readIdentity, commands.upgrade, { tree, checkedRealHome, allowUnregisteredSchema1: !tree });
};

const COMMIT_MESSAGE = 'chore: upgrade the state';
const registrationUnchanged = `This run did not change the ${program} list.`;

/**
 * Put the upgraded home in the home index, as init does, so that a command finds the home from a project folder.
 * The home is upgraded already, so a problem here is a warning and not a failure.
 */
const indexUpgraded = async (
  deps: Deps,
  home: string,
  registry: RecipeRegistry,
  tree: boolean,
  part = false,
): Promise<readonly OutLine[]> => {
  const warn = (texts: readonly string[]): readonly OutLine[] => texts.map((text) => ({ level: 'warn', text }));
  const indexPath = await indexPathOf(deps);
  if (!indexPath.ok) return warn([`The ${places.list} was not updated: ${indexPath.error.message}`]);
  const config = await loadConfig(deps, home, registry);
  if (!config.ok) return warn([`The ${places.list} was not updated: ${config.error.message}`]);
  const recorded = await recordNode(deps, indexPath.value, {
    home,
    id: config.value.core.node.id,
    projects: config.value.recipe.projects.map((project) => project.path),
  }, tree ? 'update-checked' : 'register');
  return recorded.ok
    ? warn(recorded.value.warning === null ? [] : [recorded.value.warning])
    : warn([tree || part ? recorded.error : `${recorded.error} Run "${commandText(commands.init)}" in the ${places.folder} ${home} to register it.`]);
};

/**
 * The line about the earlier conversation of the coordinator. The next start resumes that conversation, and it read the old
 * text of the coordinator block, so it must follow the new rules. A change of another block gives no line.
 */
const resumeLines = (changes: readonly BlockPlan[]): readonly OutLine[] =>
  changes.some((change) => change.template.name === blockNames.coordinator)
    ? [
        {
          level: 'text',
          text:
            `The next ${commandText(commands.start)} resumes the earlier ${roles.coordinator} conversation. ` +
            `That conversation must follow the new rules of the ${blockNames.coordinator} block.`,
        },
      ]
    : [];

/** What the steps from the ready check to the commit leave for the steps after them. */
interface Applied {
  readonly backupDir: string;
  /** The backup folder, relative to the home. */
  readonly backupPath: string;
  readonly savedBlocks: readonly BlockBackup[];
  /** The number of files that the run wrote or moved. */
  readonly count: number;
  /** True when the run committed files of the state repo. */
  readonly stateChanged: boolean;
  /** The root repo that this run made, or null. */
  readonly rootMade: MadeRootRepo | null;
  /** One line for each packet that the run replaced or closed. */
  readonly closedLines: readonly OutLine[];
  readonly pruneLines: readonly OutLine[];
  readonly indexed: readonly OutLine[];
}

/**
 * The owner's yes for a folder that the factory list does not list. `upgrade` registers the folder at its end, so the
 * owner must say yes first: on a terminal window after a question (the default is no), or with the yes flag. A dry run writes
 * nothing, so it asks nothing.
 */
const requireRegistrationConsent = async (
  deps: Deps,
  home: string,
  options: UpgradeOptions,
  registry: RecipeRegistry,
): Promise<CliResult<void>> => {
  if (options.dryRun || options.yes) return ok(undefined);
  const again = `Run "${commandText(commands.upgrade)} ${flagText(flags.home)} ${home}" in a terminal window, or add ${flagText(flags.yes)}.`;
  if (!(deps.stdinIsTTY && deps.stdoutIsTTY)) {
    return usageError(`${home} is not in the ${places.list}, and ${program} registers it only after your yes`, again);
  }
  const identity = await readNodeIdentity(deps, home, registry);
  const who = identity.ok ? ` (${roles.node} id ${identity.value.id})` : '';
  const answer = await deps.prompt(
    printable(`The ${places.list} has no entry for ${home}${who}. Upgrade it and register it? [y/N] `),
  );
  if (!answer.ok) return answer;
  return ACCEPT_ANSWER.test(answer.value.trim()) ? ok(undefined) : usageError(`${home} was not registered. Nothing changed`, again);
};

/** The line for the root repo that the run made. Git with no identity makes the repo and no commit, which is a warning. */
const rootRepoLine = (made: MadeRootRepo): OutLine =>
  made.committed
    ? { level: 'ok', text: `Made the ${places.folder} a git repo. Its first commit holds ${made.paths.join(', ')}.` }
    : { level: 'warn', text: rootRepo.noIdentity };

const prunedLines = (problems: readonly string[]): readonly OutLine[] =>
  problems.length === 0 ? [] : [{ level: 'warn', text: `Old ${dirs.backups} could not be removed: ${problems.join('; ')}.` }];

/** Read the queue key and the exact text to compare under the lock. */
const lockedBoardText = async (deps: Deps, layout: Layout, plan: BoardQueueKeyPlan): Promise<CliResult<NewFile | null>> => {
  if (plan.action !== 'rename') return ok(null);
  const again = await planBoardQueueKey(deps, layout, plan.queueKey);
  if (!again.ok) return again;
  const text = again.value.text;
  return ok(text === null ? null : { path: plan.filePath, text, expected: again.value.original });
};

const upgradeAt = async (
  deps: Deps,
  options: UpgradeOptions,
  registry: RecipeRegistry,
  upgrade: UpgradeSpec,
  { home, unregistered }: LocatedHome,
  onOpenEdit?: (notice: string) => void,
): Promise<CliResult<UpgradeOutput>> => {
  if (unregistered) {
    const consent = await requireRegistrationConsent(deps, home, options, registry);
    if (!consent.ok) return consent;
  }
  const tree = options.tree === true;
  const layout = layoutOf(home);
  // The link rule comes first, also in a dry run: no read or write below goes through a link.
  const plain = await requireNoRootLinks(deps, layout);
  if (!plain.ok) return plain;

  const config = await planFile(deps, layout.configFile, upgrade.config);
  if (!config.ok) return config;
  const local = await planLocal(deps, layout, config.value, upgrade);
  if (!local.ok) return local;
  const state = await planFile(deps, layout.nodeJson, upgrade.state);
  if (!state.ok) return state;
  const stateFiles = await planFiles(deps, layout, state.value, upgrade.files);
  if (!stateFiles.ok) return stateFiles;
  const rootMoved = await planRootMoves(deps, layout, upgrade.rootMoves);
  if (!rootMoved.ok) return rootMoved;
  // The moves outside the state folder come first. A block file is read at its old place until the move is done.
  const files: FilesPlan = { moves: [...rootMoved.value, ...stateFiles.value.moves] };
  const root = await planRoot(deps, layout);
  if (!root.ok) return root;
  const stateGitignore = await planStateGitignore(deps, layout);
  if (!stateGitignore.ok) return stateGitignore;
  const setupTexts = await readSetupTexts(deps, layout, commands.upgrade);
  if (!setupTexts.ok) return setupTexts;
  const blockSet = planBlockSet(config.value, local.value, upgrade, setupTexts.value);
  if (!blockSet.ok) return blockSet;
  const { config: parsed } = blockSet.value;
  const modeNotes = await settleLocalMode(deps, home, !options.dryRun);
  if (!modeNotes.ok) return modeNotes;

  const known = blockSet.value.templates.map((template) => template.name);
  // A block can hold an old name from an earlier run, so the old names of every step count, not those of this run only.
  const renames = [...blockRenamesOf(upgrade.files), ...blockSet.value.renames];
  const knownFiles = upgrade.templateFiles.map(({ name }) => name);
  const unknown = options.overwrite.filter((name) => !known.includes(name) && !knownFiles.includes(name) && !renames.some((rename) => rename.from === name));
  if (unknown.length > 0) {
    return usageError(`${flagText(flags.overwrite)}: unknown block ${unknown.join(', ')}`,
      `The blocks are: ${known.join(', ')}. The files are: ${knownFiles.join(', ')}.`);
  }

  // A block that gets a new name is named by its old name or its new name.
  const named = (status: BlockStatus): boolean =>
    options.overwrite.some((name) => name === status.template.name || name === renamedFromOf(status));
  const pending = { moves: files.moves, renames };
  // The state decides which missing block is new and which one the owner removed. A state that fails to migrate stops the
  // run later, when its text is made, so here it only leaves the record unknown.
  const migratedState = migratedFile(state.value, upgrade.state);
  const recorded = migratedState.ok ? recordedBlockNames(migratedState.value, renames) : null;
  const checkedState = nodeStateSchema.safeParse(migratedState.ok ? migratedState.value : null);
  const { plans: templatePlans, templateLines } = await planTemplateFiles(deps, layout, upgrade.templateFiles, {
    records: checkedState.data?.[stateKeys.blocks] ?? {}, overwrite: new Set(options.overwrite), tree,
    sourceSchema: state.value.kind === 'current' ? state.value.version : state.value.from,
  });
  const fileChanges = templatePlans.filter((plan): plan is TemplateFileChange => 'original' in plan);
  const blockPlansFor = async (): Promise<readonly BlockPlan[]> => settleSetupBlocks(
    (await inspectBlocks(deps, home, blockSet.value.templates, pending)).map((status) =>
      planBlock(status, named(status), isBlockRecorded(recorded, status.template.name)),
    ),
  );
  const blockPlans = await blockPlansFor();
  const refused = refusalOf(blockPlans);
  if (!refused.ok) return refused;
  const configText = await configFileText(deps, layout.configFile, config.value, upgrade);
  if (!configText.ok) return configText;
  const localText = localFileText(config.value, local.value, upgrade);
  if (!localText.ok) return localText;
  const packetInputsFor = (current: FactoryConfig): PacketInputs | null => {
    const hash = inputHashOf(current);
    return hash.ok ? { hash: hash.value, templates: blockSet.value.templates } : null;
  };
  // `packet apply` reads the files that this run leaves. When the run rewrites the config, a packet uses the new config.
  const planPacketInputs = (): PacketInputs | null => {
    if (tree || !blockPlans.some(({ action }) => action === 'skip-edited')) return null;
    if (configText.value === null && localText.value === null) return packetInputsFor(parsed);
    const shared = configText.value?.text ?? config.value.text;
    const own = localText.value?.text ?? (local.value.kind === 'create' ? null : local.value.text);
    if (shared === null || own === null) return null;
    const next = parseConfigTexts(shared, own, registry);
    return next.ok ? packetInputsFor(next.value) : null;
  };
  const packetInputs = planPacketInputs();
  const blocks = await planMerges(deps, layout, blockPlans, packetInputs, tree);
  const packets = tree ? ok([]) : await planPacketChanges(deps, layout, blocks);
  if (!packets.ok) return packets;
  const packetChanges = packets.value.filter(({ action }) => action !== 'open');

  // The board is read with no lock. A board with both keys, or one that can not be read, stops the run before any file changes.
  const boardKey = await planBoardQueueKey(deps, layout, blockSet.value.queueKey);
  if (!boardKey.ok) return boardKey;

  // Check the current hook settings paths before the first write. The apply step checks them again.
  const hooks = await planHookSettings(deps, home, blockSet.value.idleCompaction);
  if (!hooks.ok) return hooks;
  // Check the old hook here. Remove its setting only after the state changes succeed.
  const oldHook = await removeOldHook(deps, layout.stateDir, false);
  const oldHookDue = oldHook?.level === 'text';

  const changes = blocks.filter(isChange);
  const records = checkedState.data?.[stateKeys.blocks] ?? {};
  const retiredPlan = await planRetiredBlocks(deps, layout, records, files.moves);
  if (!retiredPlan.ok) return retiredPlan;
  const textless = await planTextlessSetup(deps, layout, setupTexts.value, records, files.moves);
  const retired = [...retiredPlan.value, ...textless.removals];
  const preview = await blockFileTexts(deps, home, changes, files.moves, commands.upgrade, undefined, retired);
  if (!preview.ok) return preview;
  const stopped = await stoppedRunFiles(deps, layout, state.value.text, blockSet.value.templates, templatePlans);
  if (!stopped.ok) return stopped;
  const stateChanges =
    config.value.kind === 'migrate' ||
    local.value.kind !== 'current' ||
    state.value.kind === 'migrate' ||
    files.moves.length > 0 ||
    stateGitignore.value.action !== 'current' ||
    boardKey.value.action !== 'current' ||
    root.value.gitignore.action !== 'current' ||
    root.value.repo ||
    changes.length > 0 || retired.length > 0 || stopped.value.length > 0 || fileChanges.length > 0 || packetChanges.length > 0;
  // The setting of the old Git hook is inside the git folder, so its removal needs no backup and no commit.
  const otherChanges = stateChanges || hooks.value.length > 0 || (tree && modeNotes.value.length > 0);
  const changed = otherChanges || oldHookDue;

  // The new texts come from pure functions. The dry run makes them too, so that it reports what the real run refuses.
  // With a retired block, the record also gets the version of each block that a stopped run wrote before the record.
  const written = retiredPlan.value.length === 0 ? [] : blocks.filter(({ action }) => action === 'current').map(({ template }) => template);
  const stateText = stateFileText(state.value, upgrade, changes, [...written, ...fileChanges.map(({ template }) => template)], retired);
  if (!stateText.ok) return stateText;
  const valueFiles = [
    ...(configText.value?.path === 'value' ? [upgrade.config.spec.file] : []),
    ...(localText.value?.path === 'value' && local.value.kind === 'migrate' ? [upgrade.local.spec.file] : []),
  ];
  const valueLines = (backupPath?: string): OutLine[] => valueFiles.map((file) => ({
    level: 'warn',
    text: `${file}: ${configValueWarning}${backupPath === undefined ? '' : ` The backup is in ${backupPath}.`}`,
  }));
  // A role text above the cap is a warning only: the run writes its files, and no worker starts until the text is shorter.
  const roleSizeWarning = roleTextSizeWarning(blockSet.value.templates, commandText(commands.upgrade));
  const roleSizeWarnings = roleSizeWarning === null ? [] : [roleSizeWarning];

  const ignored = ignoredKeysLine(parsed.ignored);
  const stoppedPaths = stopped.value.map(({ path }) => relative(home, path)).join(', ');
  const lines: OutLine[] = [
    ...planLines(config.value, local.value, state.value, files, templatePlans, stateGitignore.value, boardKey.value,
      root.value, blocks, upgrade, !tree, options.dryRun),
    ...retiredBlockLines(retired),
    ...textless.kept.map((block): OutLine => ({ level: 'warn', text: keptSetupLine(block) })),
    ...(stoppedPaths === '' ? [] : [{ level: 'text' as const, text: `commit the files of an upgrade that stopped: ${stoppedPaths}` }]),
    ...(options.dryRun ? dryPacketLines(packetChanges) : []),
    ...resumeLines(changes),
    ...(ignored === null ? [] : [{ level: 'text' as const, text: ignored }]),
    ...modeNotes.value.map((text): OutLine => ({ level: 'warn', text })),
    ...roleSizeWarnings.map((text): OutLine => ({ level: 'warn', text })),
  ];
  const warnings = lines.filter((line) => line.level === 'warn').map((line) => line.text);
  const skips = templatePlans.flatMap((plan) => plan.action === 'skip' ? [plan.line] : []);
  const keeps = templatePlans.flatMap((plan) => plan.action === 'keep' ? [plan.line] : []);
  const summary = {
    config: { from: config.value.kind === 'current' ? config.value.version : config.value.from, to: upgrade.config.spec.supported },
    local: {
      from: local.value.kind === 'current' ? local.value.version : local.value.kind === 'create' ? null : local.value.from,
      to: upgrade.local.spec.supported,
    },
    state: { from: state.value.kind === 'current' ? state.value.version : state.value.from, to: upgrade.state.spec.supported },
    moves: files.moves.map((move) => ({ from: move.from, to: move.to })),
    replaces: templatePlans.filter((plan) => 'original' in plan || plan.action === 'keep').map((plan) => ({
      path: join(dirs.state, plan.template.path), action: plan.action,
      ...(plan.action === 'conflict' ? { skipped: plan.skipped } : {}),
    })),
    stateGitignore: stateGitignore.value.action,
    boardQueueKey: boardKey.value.action,
    gitignore: root.value.gitignore.action,
    ...(root.value.gitignore.dropped.length === 0 ? {} : { droppedShareLines: root.value.gitignore.dropped.length }),
    rootRepo: root.value.repo,
    ...(packets.value.length === 0 ? {} : { packets: packets.value.map(packetSummaryOf) }),
    blocks: [
      ...blocks.map((plan) => ({
        name: plan.template.name,
        action: plan.action,
        from: plan.from,
        to: plan.template.version,
        renamedFrom: renamedFromOf(plan.status) ?? null,
      })),
      ...retired.map(({ name, block }) => ({ name, action: 'remove', from: block?.version ?? null, to: null, renamedFrom: null })),
    ],
  };
  const done = (
    extra: readonly OutLine[],
    backupPath: string | null,
    committed: boolean,
    blockBackups: readonly BlockBackup[] = [],
    hookSettings: readonly string[] = [],
    stop?: CliError,
    changesStay = otherChanges,
  ): CliResult<UpgradeOutput> =>
    ok({
      lines: tree ? [...lines.filter((line) => line.level === 'warn'), ...extra]
        : [...lines, ...extra].filter((line) => !skips.includes(line) && !templateNotes.includes(line)),
      json: {
        schema: schemaIds.upgrade,
        home,
        dryRun: options.dryRun,
        changed: changesStay || (options.dryRun ? oldHookDue : oldHookRemoved),
        ...summary,
        ...(skips.length + keeps.length + templateNotes.length === 0 ? {} : { warnings: [...skips, ...keeps, ...templateNotes].map(({ text }) => text) }),
        ...(keptSettings.length === 0 ? {} : { hookSettingsBackups: keptSettings.map(({ path }) => path) }),
        backup: backupPath,
        blockBackups: blockBackups.map((saved) => saved.path),
        committed,
        hookSettings,
      },
      warnings: [...warnings, ...extra.filter((line) => line.level === 'warn').map((line) => line.text)],
      failed: stop !== undefined,
      ...(stop === undefined ? {} : { exitCode: exitCodeFor(stop), part: isPartialSave(stop) }),
    });

  const writtenSettings: string[] = [];
  const keptSettings: KeptSettings[] = [];
  let templateNotes: readonly OutLine[] = [];
  const noteSettingsWrite = (file: string, kept: KeptSettings | null): void => {
    writtenSettings.push(file);
    if (kept !== null) keptSettings.push(kept);
  };

  let oldHookRemoved = false;
  const oldHookLines = async (): Promise<readonly OutLine[]> => {
    const line = oldHookDue && !options.dryRun ? await removeOldHook(deps, layout.stateDir, true) : oldHook;
    oldHookRemoved ||= line?.level === 'ok';
    return line === null ? [] : [line];
  };

  if (!changed) return done([...await oldHookLines(), ...(tree ? [] : [{ level: 'text' as const, text: 'Nothing to upgrade.' }])], null, false);
  // These are the files that the upgrade can change in the repo: the commit holds those and no other file.
  const touched = inStateRepo(layout, [
    ...files.moves.flatMap((move) => [move.fromPath, move.toPath]),
    ...fileChanges.map(({ template }) => join(layout.stateDir, template.path)),
    ...(stateGitignore.value.text === null ? [] : [stateGitignore.value.filePath]),
    ...(boardKey.value.text === null ? [] : [boardKey.value.filePath]),
    ...(stateText.value === null ? [] : [layout.nodeJson]),
    ...changes.map((change) => fileOfTarget(layout, change.template.target)),
    ...retired.flatMap(({ name, block }) => (block === null ? [] : [fileOfRetired(layout, name)])),
    ...stopped.value.map(({ path }) => path),
  ]);

  const stateMoves = files.moves.flatMap(({ fromPath, toPath }) => inStateRepo(layout, [fromPath, toPath]).length === 2
    ? [{ from: relative(layout.stateDir, fromPath), to: relative(layout.stateDir, toPath) }] : []);
  /** The checks of the state repo before the first write. A dry run makes them too. */
  const checkStateRepo = async (notice?: (text: string) => void): Promise<CliResult<StateRepoReady | null>> => {
    if (touched.length === 0) return ok(null);
    const ready = await requireStateRepoCommit(deps, layout.stateDir, touched, commands.upgrade, { folderMoves: stateMoves });
    if (!ready.ok) return ready;
    const checked = await checkTemplateFileBytes(deps, layout, fileChanges, ready.value, options.overwrite, notice);
    return checked.ok ? ready : checked;
  };

  if (options.dryRun) {
    const checked = await checkStateRepo();
    const stop = checked.ok ? undefined : checked.error;
    templateNotes = templateLines();
    const dryLines = [...valueLines(), ...templateNotes, ...await oldHookLines(), ...hookPlanLines(hooks.value),
      ...(stop === undefined ? [] : [{ level: 'warn' as const, fullWidth: true,
        text: `${asSentence(stop.message)} A real run stops here.${stop.hint === undefined ? '' : ` ${stop.hint}`}` }]),
      { level: 'text' as const, text: 'Dry run: no file was changed.' }];
    return done(dryLines, null, false, [], hooks.value.map((change) => change.file), stop);
  }

  if (!stateChanges) {
    // Only settings change. Keep each replaced status line without a full state backup or commit.
    const hookLines = await oldHookLines();
    const applied = await applyHookSettings(deps, hooks.value, noteSettingsWrite);
    if (!applied.ok) {
      const facts = [...hookLines, ...keptSettings.map(keptSettingsLine)];
      if (tree) return done(facts, null, false, [], writtenSettings, applied.error);
      return err(withErrorFacts(applied.error, facts.map(({ text }) => text)));
    }
    const kept = keptSettings.map(({ path }) => path);
    const pruneLines = kept.length === 0 ? [] : prunedLines(await pruneKeptTexts(deps, home, kept, () => workerSettingsBackupsOf(deps, home)));
    return done([...hookLines, ...applied.value.lines, ...pruneLines], null, false, [], applied.value.changed);
  }

  const templateWrites = fileChanges.filter(({ original, text }) => original !== text).map(({ template, original, text }) => ({
    path: join(layout.stateDir, template.path), text, expected: original,
  }));
  const rootIgnore = root.value.gitignore;
  // Private packet writes also need the lock, even when the state commit has no paths.
  const needsLock = touched.length > 0 || preview.value.length > 0 || files.moves.length > 0 || rootIgnore.text !== null ||
    packetChanges.length > 0;
  const verifyPackets = async (): Promise<CliResult<void>> => {
    if (packets.value.length === 0) return ok(undefined);
    for (const [path, expected] of [[layout.configFile, config.value.text],
      [layout.localConfigFile, local.value.kind === 'create' ? null : local.value.text]] as const) {
      const read = await deps.fs.openChecked(path, { uid: null, maxBytes: maxFileBytes, access: 'content', decode: 'fatal' });
      if (!read.ok || (read.value.state === 'absent' ? expected !== null
        : read.value.state !== 'opened' || read.value.text !== expected)) return packetInputsChanged();
    }
    // Both config files still match. Read the blocks and packets again under the lock.
    const freshPlans = await blockPlansFor();
    const allowed = refusalOf(freshPlans);
    if (!allowed.ok) return allowed;
    const freshBlocks = await planMerges(deps, layout, freshPlans, packetInputs, false);
    const freshPackets = await planPacketChanges(deps, layout, freshBlocks);
    if (!freshPackets.ok) return freshPackets;
    return isDeepStrictEqual(freshPackets.value, packets.value) ? ok(undefined) : packetInputsChanged();
  };
  const applyChanges = async (checkLock: CheckLock = noLock): Promise<CliResult<Applied | UpgradeOutput>> => {
    const ready = await checkStateRepo(onOpenEdit);
    if (!ready.ok) return ready;

    // The paths are checked once more before the first write, because a path can change while the command plans.
    const stillPlain = await requireNoRootLinks(deps, layout);
    if (!stillPlain.ok) return stillPlain;
    if (rootIgnore.text !== null) {
      const label = relative(home, rootIgnore.filePath);
      const current = await readGitignore(deps, rootIgnore.filePath, label, commands.upgrade, 'fatal');
      if (!current.ok) return current;
      if (current.value !== rootIgnore.original) return failure(`${label} changed during the run. Run "${commandText(commands.upgrade)}" again`);
    }
    // The board is read again here, inside the lock. A refusal of the board comes before the backup, so it changes no file.
    const boardText = await lockedBoardText(deps, layout, boardKey.value);
    if (!boardText.ok) return boardText;
    const ignore = stateGitignore.value;
    if (ignore.text !== null || changes.length > 0 || packetChanges.length > 0) {
      const current = await planStateGitignore(deps, layout);
      if (!current.ok) return current;
      if (current.value.original !== ignore.original) {
        return failure(`${relative(home, ignore.filePath)} changed during the run. Run "${commandText(commands.upgrade)}" again`);
      }
    }
    const verified = await verifyPackets();
    if (!verified.ok) return verified;
    // Read move sources before the backup. Compare the same text at the destination before each write.
    const blockTexts = await blockFileTexts(deps, home, changes, files.moves, commands.upgrade, async (plan, block) => {
      const { status } = plan;
      if (status.kind !== 'edited') return undefined;
      const locked = await planMerge(deps, layout, { ...plan, action: 'skip-edited', status: { ...status, block } });
      return locked.action === blockMergeActions.merge ? locked.merged : undefined;
    }, retired);
    if (!blockTexts.ok) return blockTexts;
    const folders = await checkBaseFolders(deps, layout);
    if (!folders.ok) return folders;
    const packetFolders = await checkPacketFolders(deps, layout);
    if (!packetFolders.ok) return packetFolders;
    const closes: PacketClose[] = [];
    for (const change of packetChanges) {
      if (!('old' in change)) continue;
      const close = await planPacketClose(deps, layout, change.old);
      if (!close.ok) return close;
      closes.push(close.value);
    }
    const baseWrites = await planBaseWrites(deps, layout, changes.map(({ template }) => template), commands.upgrade);
    if (!baseWrites.ok) return baseWrites;
    const newFiles: NewFile[] = [
      ...(ignore.text === null ? [] : [{ path: ignore.filePath, text: ignore.text, expected: ignore.original }]),
      ...blockTexts.value,
      ...templateWrites,
      ...(stateText.value === null ? [] : [{ path: layout.nodeJson, text: stateText.value, expected: state.value.text }]),
      ...(boardText.value === null ? [] : [boardText.value]),
      ...(rootIgnore.text === null ? [] : [{ path: rootIgnore.filePath, text: rootIgnore.text, expected: rootIgnore.original }]),
      // The local file comes before the shared file, which is the last to change. A run that stops between the two leaves
      // the old shared file with all its keys.
      ...(localText.value === null
        ? []
        : [{ path: layout.localConfigFile, text: localText.value.text, mode: localFileModes.private,
            expected: local.value.kind === 'create' ? null : local.value.text }]),
      ...(configText.value === null ? [] : [{ path: layout.configFile, text: configText.value.text, expected: config.value.text }]),
    ];
    const plannedFiles = [...stopped.value.filter(({ path }) => !newFiles.some((file) => file.path === path)), ...newFiles];
    const stateFiles = plannedFiles.flatMap((file) => inStateRepo(layout, [file.path])
      .map((path) => ({ ...file, path, expected: file.expected ?? null })));
    const prepared = ready.value !== null && stateFiles.length + stateMoves.length > 0
      ? await prepareSave(deps, { stateDir: layout.stateDir, ready: ready.value, files: stateFiles, moves: stateMoves,
          command: commands.upgrade, message: COMMIT_MESSAGE }, checkLock)
      : ok(null);
    if (!prepared.ok) return prepared;
    const plan = prepared.value;
    const journal: SaveJournal = { written: [], moved: [] };
    const check = saveUndoCheck(deps, plan, journal, checkLock);
    const checkHeld = saveUndoCheck(deps, null, journal, checkLock);
    const { written, moved } = journal;
    const backupDir = await backup(deps, home, skipBaseCopies(baseWrites.value));
    if (!backupDir.ok) return backupDir;
    const backupPath = relative(home, backupDir.value);
    // The old text of a block that this run replaces is kept before the first write. A stop here changed no file.
    const withBackup = (error: CliError): CliResult<never> => err(withErrorFacts(error, [`The backup is in ${backupPath}.`]));
    const savedBlocks = await backupBlocks(deps, home, changes, commands.upgrade, retired);
    if (!savedBlocks.ok) {
      return tree ? done([{ level: 'ok', text: `The backup is in ${backupPath}.` }], backupPath, false, [], [], savedBlocks.error, false) : withBackup(savedBlocks.error);
    }

    const held = await checkLock();
    if (!held.ok) {
      const error = withErrorFacts(held.error, [registrationUnchanged]);
      return tree ? done([{ level: 'warn', text: error.message }, { level: 'ok', text: `The backup is in ${backupPath}.` }],
        backupPath, false, savedBlocks.value, [], error, false) : withBackup(error);
    }
    const failed = (error: CliError, extra: readonly OutLine[] = [], committed = false, changesStay = true): CliResult<UpgradeOutput> => {
      const details = [...(changesStay ? templateLines(backupPath) : []), ...extra];
      const next: OutLine[] = changesStay && error.hint !== undefined ? [{ level: 'warn', text: error.hint }] : [];
      if (!tree) return err(withErrorFacts(error, details.map(({ text }) => text)));
      return done([{ level: 'ok', text: `The backup is in ${backupPath}.` }, { level: 'warn', text: error.message }, ...details, ...next],
        backupPath, committed, savedBlocks.value, [], error, changesStay);
    };

    let rootMade: MadeRootRepo | null = null;
    const gitPath = join(home, GIT_ENTRY);
    const packetWrites = packetChanges.flatMap((change) => change.action === 'write' || change.action === 'replace'
      ? [packetFileOf(layout, change.packet)] : []);
    let baseFiles: readonly NewFile[] = [];
    const repairedPaths: string[] = [];
    const holds = async (path: string, next: { readonly text: string | null } | null): Promise<boolean> => {
      const now = next === null ? null : await readSaveText(deps, home, path);
      return now?.ok === true && now.value === next?.text;
    };
    const registerNotes = async (): Promise<readonly OutLine[]> =>
      unregistered && await holds(layout.configFile, configText.value) && await holds(layout.localConfigFile, localText.value)
        ? [{ level: 'warn', text: `Use "${commandText(commands.init)}" to add this folder to the ${program} list.` }] : [];
    const abort = async (cause: CliError, land?: UndoInput['land']): Promise<CliResult<UpgradeOutput>> => {
      const back = await undoSave(deps, { home, plan, journal, cause, checkLock, ...(land === undefined ? {} : { land }),
        restoredText: 'The files covered by the undo are as they were.',
        extraFiles: [...plannedFiles, ...packetWrites, ...baseFiles].flatMap((file) =>
          file.expected === undefined ? [] : [{ ...file, expected: file.expected }]),
        extraMoves: [...files.moves.filter(({ fromPath }) => !stateMoves.some(({ from }) => join(layout.stateDir, from) === fromPath))
          .map(({ fromPath, toPath }) => ({ from: fromPath, to: toPath })),
          ...moved.filter(({ from }) => isSameOrInside(layout.mergeDir, from))],
        backups: [{ path: backupPath, contents: 'the files from before the upgrade' },
          ...savedBlocks.value.map(({ path, block }) => ({ path, contents: `the old text of block ${block}` }))],
        local: rootMade === null ? [] : [{ restore: async (allowed) => {
          const held = await allowed();
          return held.ok ? deps.fs.remove(gitPath) : held;
        }, inspect: async () => {
          const entry = await deps.fs.lstat(gitPath);
          return [{ path: gitPath, state: !entry.ok ? 'other' : entry.value === null ? 'old' : 'new' }];
        } }],
      });
      const notes: OutLine[] = repairedPaths.map((path) => ({ level: 'warn', text: `${path} stays.` }));
      const configStays = await holds(layout.configFile, configText.value);
      if (back.lockLost || (configStays && !(await checkLock()).ok)) {
        notes.push({ level: 'warn', text: registrationUnchanged }, ...(back.kind === 'part' ? [] : await registerNotes()));
      } else if (configStays) {
        notes.push(...await indexUpgraded(deps, home, registry, tree, back.kind === 'part'));
      }
      const localNow = await readSaveText(deps, home, layout.localConfigFile);
      if (local.value.kind === 'create' && await holds(layout.configFile, config.value) && localNow.ok && localNow.value !== null) {
        notes.push({ level: 'warn', text: `${relative(home, layout.localConfigFile)} stays. Keep your edits in it. Move it away to complete the old config pair.` });
      }
      if (back.kind === 'part') {
        for (const text of await blockVersionMismatches(deps, layout, upgrade, changes)) notes.push({ level: 'warn', text });
      }
      return failed(back.error, notes, false, back.kind !== 'restored');
    };

    const checked = await beforeSaveWrite(deps, plan, checkHeld);
    if (!checked.ok) return abort(checked.error);
    if (ignore.text !== null) {
      const saved = await writeAll(deps, home, [{ path: ignore.filePath, text: ignore.text, expected: ignore.original }], written, commands.upgrade, checkHeld);
      if (!saved.ok) return abort(saved.error);
    }
    const closedFiles: ClosedPacketFile[] = [];
    if (packetChanges.length > 0) {
      const ready = await preparePacketStore(deps, layout, closes.length > 0);
      if (!ready.ok) return abort(ready.error);
      for (const close of closes) {
        const closed = await closePacket(deps, layout, close, moved, commands.upgrade, undefined, check);
        if (!closed.ok) return abort(closed.error);
        closedFiles.push(...closed.value);
      }
    }
    const bases = await baseFilesFor(deps, layout, changes.map(({ template }) => template), commands.upgrade, repairedPaths);
    if (!bases.ok) return abort(bases.error);

    baseFiles = bases.value;
    const movedFiles = await applyMoves(deps, files.moves, moved, commands.upgrade, check);
    if (!movedFiles.ok) return abort(movedFiles.error);

    const wrote = await writeAll(deps, home, [...packetWrites, ...baseFiles, ...plannedFiles.filter(({ path }) => path !== ignore.filePath)], written, commands.upgrade, checkHeld);
    if (!wrote.ok) return abort(wrote.error);

    if (root.value.repo) {
      const held = await checkHeld();
      if (!held.ok) return abort(held.error);
      const madeRepo = await makeRootRepo(deps, home, check);
      if (!madeRepo.ok) return abort(madeRepo.error);
      rootMade = madeRepo.value;
    }

    const land = plan === null ? null : await landSave(deps, plan, journal, checkLock);
    if (land !== null && land.kind !== 'saved') return abort(land.cause, land);
    const stateChanged = land?.committed ?? false;
    const finished = async (): Promise<CliResult<UpgradeOutput>> => failed(failure(
      `The upgrade files stay. ${stateChanged ? 'The state commit is saved. ' : ''}${registrationUnchanged} The backup is in ${backupPath}. ${stateSaveWords.waitForLock}`,
    ).error, await registerNotes(), stateChanged);
    if (!(await checkHeld()).ok) return finished();
    const cleared = closedFiles.length > 0 ? await clearClosedPackets(deps, layout, closedFiles, commands.upgrade, checkHeld) : ok(undefined);
    if (!(await checkHeld()).ok) return finished();
    const pruned = needsLock ? await pruneBases(deps, layout) : ok(undefined);
    if (!(await checkHeld()).ok) return finished();
    const indexed = await indexUpgraded(deps, home, registry, tree);
    return ok({
      backupDir: backupDir.value,
      backupPath,
      savedBlocks: savedBlocks.value,
      count: new Set([
        ...written.filter(({ path }) => !isSameOrInside(layout.mergeBasesDir, path)).map(({ path }) => path),
        ...moved.map(({ from }) => from),
      ]).size,
      stateChanged,
      rootMade,
      indexed,
      closedLines: closes.map((close) => closedPacketLine(layout, close, packetChanges, backupPath)),
      pruneLines: [
        ...(land?.warnings ?? []).map((text): OutLine => ({ level: 'warn', text })),
        ...(cleared.ok ? [] : [{ level: 'warn' as const, text: packetCloseWarning(backupPath) }]),
        ...(pruned.ok ? [] : [{ level: 'warn' as const, text: `Old merge bases could not be removed: ${printable(pruned.error.message)}.` }]),
      ],
    });
  };
  const applied = needsLock ? await withStateLock(deps, layout, applyChanges) : await applyChanges();
  if (!applied.ok) return applied;
  if (!('backupDir' in applied.value)) return ok(applied.value);
  const { backupDir, backupPath, savedBlocks, count, stateChanged, rootMade, closedLines, pruneLines, indexed } = applied.value;

  const oldBackups = await pruneBackups(deps, home, backupDir);
  templateNotes = templateLines(backupPath);
  const keptLines: readonly OutLine[] = [
    ...savedBlocks.map((saved): OutLine => ({ level: 'ok', text: `Kept the old text of block ${saved.block} in ${saved.path}.` })),
    ...closedLines,
    ...templateNotes,
  ];
  const hookLines = await oldHookLines();
  // The hook settings come last: the state is upgraded and registered by now, and a stop here names what is left to do.
  const hookApplied = await applyHookSettings(deps, hooks.value, noteSettingsWrite);
  if (!hookApplied.ok) {
    const stateFact = `The state upgrade is done${stateChanged ? ' and committed' : ''}. The backup is in ${backupPath}.`;
    if (tree) {
      const facts: OutLine[] = [{ level: 'ok', text: stateFact }, ...hookLines];
      facts.push(...valueLines(backupPath), ...keptLines, ...keptSettings.map(keptSettingsLine), ...pruneLines, ...indexed);
      return done(facts, backupPath, stateChanged, savedBlocks, writtenSettings, hookApplied.error);
    }
    // Keep counts in the error. Only the local renderer shows the affected paths and lines.
    const drop = shareDropWarning(rootIgnore.dropped, false);
    const details = shareDropWarning(rootIgnore.dropped, true);
    const facts = [stateFact, ...(drop === null ? [] : [drop]),
      ...[...valueLines(backupPath), ...hookLines, ...keptLines, ...keptSettings.map(keptSettingsLine), ...pruneLines].map(({ text }) => text)];
    return err(withErrorFacts(hookApplied.error, facts, details === null ? [] : [details]));
  }
  const oldTexts = await pruneKeptTexts(deps, home, [
    ...savedBlocks.map(({ path }) => path), ...keptSettings.map(({ path }) => path),
  ], () => workerSettingsBackupsOf(deps, home));
  return done(
    [
      ...valueLines(backupPath),
      ...hookLines,
      ...keptLines,
      ...(rootMade === null ? [] : [rootRepoLine(rootMade)]),
      { level: 'ok', text: `Changed ${count} ${count === 1 ? 'file' : 'files'}. The backup is in ${backupPath}.` },
      ...prunedLines([...oldBackups, ...oldTexts]),
      ...pruneLines,
      ...indexed,
      ...hookApplied.value.lines,
    ],
    backupPath,
    stateChanged,
    savedBlocks,
    hookApplied.value.changed,
  );
};

const upgradeFault = (error: CliError): TreeFault => {
  const line = mergeIgnoreRuleLine in error ? error[mergeIgnoreRuleLine] : undefined;
  if (typeof line === 'number') return treeFaultOf(error, upgradeTreeFailureReason(line));
  return treeFaultOf(error, treeReasons.upgradeFailed);
};

/** Keep completed writes in the row, also when a later step failed. */
const upgradeRow = (
  { json, lines }: UpgradeOutput, node: TreeNodeResult<UpgradeJson>[typeof keys.root.node], dryRun: boolean,
  notices: readonly OutLine[],
): TreeNodeResult<UpgradeJson> => ({
  node,
  children: null,
  state: json.changed ? actionTreeStates.changed : actionTreeStates.unchanged,
  exitCode: 0,
  result: json,
  counts: dryRun && json.changed ? 'dry run' : '',
  lines: [
    ...json.hookSettings.map((file): OutLine => ({ level: 'text', text: `Claude settings: ${file}` })),
    ...lines,
    ...notices,
  ],
});

/** Check current children before the upgrade. For older children, check the id first, then full agreement after migration. */
const upgradeNode = async (
  deps: Deps,
  target: TreeTarget,
  located: LocatedHome,
  options: UpgradeOptions,
  registry: RecipeRegistry,
  upgrade: UpgradeSpec,
) => {
  const { home, lister } = target;
  const identity = await readNodeIdentity(deps, home, registry);
  if (!identity.ok) return err({ reason: treeReasons.configInvalid, exitCode: exitCodeOf.failure });
  if (lister !== null && identity.value.id !== lister.listedId) {
    return err({ reason: treeReasons.otherId, exitCode: exitCodeOf.safety });
  }
  const before = await inspectConfig(deps, home, registry);
  if (before.kind !== 'valid' && before.kind !== 'older') return err(treeConfigFault(before));
  if (lister !== null && before.kind === 'valid') {
    const agreement = agreeWithLister(before.value.core, lister);
    if (!agreement.ok) return agreement;
  }

  const notices: OutLine[] = [];
  const nodeDeps = withoutTreePrompt(deps, (text) => {
    for (const line of text.split('\n')) notices.push({ level: 'warn', text: line });
  });
  const upgraded = await upgradeAt(nodeDeps, options, registry, upgrade, located,
    (text) => notices.push({ level: 'warn', text, fullWidth: true }));
  if (!upgraded.ok) return err({ ...upgradeFault(upgraded.error), lines: notices });
  const { exitCode } = upgraded.value;
  const node = before.kind === 'valid' ? before.value.core.node : { id: identity.value.id, layer: null };
  const action = upgradeRow(upgraded.value, node, options.dryRun, notices);
  const stopped = ({ reason, exitCode: code }: TreeFault) => ok({
    ...action, reason, exitCode: code,
    state: code === exitCodeOf.safety ? actionTreeStates.refused : actionTreeStates.fail,
  });
  if (exitCode !== undefined) return stopped({ reason: upgraded.value.part === true ? treeReasons.upgradePart : treeReasons.upgradeFailed, exitCode });
  if (options.dryRun && before.kind === 'older') return ok(action);

  const after = await loadConfig(deps, home, registry);
  if (!after.ok) return stopped(treeFaultOf(after.error, treeReasons.configInvalid));
  const { core } = after.value;
  if (before.kind === 'older' && lister !== null) {
    const agreement = agreeWithLister(core, lister);
    if (!agreement.ok) return stopped(agreement.error);
  }
  return ok({ ...action, node: core.node, children: core.children });
};

const runTreeUpgrade = async (
  base: Deps, options: UpgradeOptions, registry: RecipeRegistry, upgrade: UpgradeSpec,
): Promise<CliResult<CommandOutput>> => {
  if (options.overwrite.length > 0) return usageError(treeReasons.overwriteUsage);
  const deps = withoutTreePrompt(base);
  const start = await upgradeHome(deps, options.home, registry, true);
  if (!start.ok) return start;
  const { home } = start.value;
  const identity = await readNodeIdentity(deps, home, registry).catch(() => null);
  return ok(await runActionTree(deps, {
    schema: schemaIds.upgradeTree,
    root: { home, node: identity?.ok === true ? { id: identity.value.id, layer: null } : null },
    locate: (link) => locateTreeTarget(deps, link, home),
    run: async (target) => {
      const found = target.lister === null ? start : await upgradeHome(deps, target.home, registry, true, true);
      if (!found.ok) return err(registrationFault(found.error));
      return upgradeNode(deps, target, found.value, options, registry, upgrade);
    },
  }));
};

export const runUpgrade = async (
  deps: Deps,
  options: UpgradeOptions,
  registry: RecipeRegistry,
  upgrade: UpgradeSpec = specFor(registry),
): Promise<CliResult<CommandOutput>> => {
  if (options.tree === true) return runTreeUpgrade(deps, options, registry, upgrade);
  const located = await upgradeHome(deps, options.home, registry, false);
  return located.ok ? upgradeAt(deps, options, registry, upgrade, located.value) : located;
};
