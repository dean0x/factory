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
import { exitCodeFor, exitCodeOf, failure, safetyRefusal, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import { printable, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import { agreeWithLister, agreeWithOwner, requireTreeOutsideSession, trustTreeTarget } from '../comms/tree-target.js';
import { ACCEPT_ANSWER, withGuards, type Deps } from '../core/deps.js';
import { inFactorySession } from '../core/factory-session.js';
import { inspectConfig, loadConfig, parseConfigTexts, readNodeIdentity, settleLocalMode } from '../config/load.js';
import { ownerSchema, type CoreConfig, type FactoryConfig } from '../config/schema.js';
import { GIT_ENTRY, requireStateConfigSafe, requireStateRepoCommit } from '../core/git.js';
import { locateHomeFolder, type LocatedHome, type NodeIdReader } from '../core/home.js';
import type { ApprovalModes, RecipeRegistry } from '../recipes/index.js';
import { indexPathOf, originOfHome, recordNode, type Origin } from '../core/home-index.js';
import { effectiveModes } from '../core/owner-record.js';
import { plannedGuardState, recordExactRoot, type GuardReadState } from '../core/guard-records.js';
import { guardReadOf, guardSourceFor, type GuardRead } from '../core/guard-source.js';
import { conflictingMergedRoleGuard, requireConfirmedPrefix } from './launch-checks.js';
import { isRecord } from '../migrate/inspect.js';
import { allGuardsOn, allOn, guardSourceOf } from '../guards/effective.js';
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
  guardConfirmWords,
  guardDoctorWords,
  guardKeys,
  guardRecordWords,
  homeIndex,
  keys,
  localFileModes,
  maxFileBytes,
  overwriteCommand,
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
import { guardAffectedPaths, guardBackupText, guardFolderLabel, guardPlanWarnings, guardRecoveryOf, installGuardWithUndo } from '../state/guard.js';
import { pruneKeptTexts } from '../state/kept-texts.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { workerFileTemplatesFor } from '../templates/index.js';
import type { BlockTemplate, SetupTexts } from '../templates/types.js';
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
  closedPacketLine, dryPacketLines, packetSummaryOf, planMerge, planMerges, planPacketChanges, type CheckMergedRole, type PacketInputs,
} from '../upgrade/merge-plan.js';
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
  planStateGuard,
  refusalOf,
  settleSetupBlocks,
  type BlockPlan,
  type BoardQueueKeyPlan,
  type FilesPlan,
  type StateGuardPlan,
} from '../upgrade/plan.js';
import { applyHookSettings, hookPlanLines, planHookSettings, type KeptSettings } from '../upgrade/hook-settings.js';
import { specFor, type UpgradeSpec } from '../upgrade/spec.js';
import { checkTemplateFileBytes, planTemplateFiles, templateFileReadyHint, type TemplateFileChange } from '../upgrade/template-files.js';
import { roleTextSizeWarning } from '../workers/role-text.js';
import { acceptReason, checkRootSetup, settleSetup } from './setup-check.js';
import { registrationFault, runActionTree, treeConfigFault, treeFaultOf, withoutTreePrompt, type TreeFault, type TreeNodeResult, type TreeTarget } from './tree-run.js';

export interface UpgradeOptions {
  readonly home: string | undefined;
  readonly dryRun: boolean;
  readonly overwrite: readonly string[];
  /** Consent to settings changes and, outside a tree run, registration of an old node. */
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
  origin: Origin,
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
    origin,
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

/**
 * The origin that the upgrade asks for. A FAC-M1 folder that the list does not list is `own` only when it held no git
 * entry before the run, as every FAC-M1 home. A folder with a git entry may be a copy of another factory, so it is
 * `received`. A git entry that can not be read counts as present. A folder that the list lists keeps the origin of its
 * entry, because the list never takes `own` back from `received`.
 */
const originBeforeRun = async (deps: Deps, home: string, unregistered: boolean): Promise<Origin> => {
  if (!unregistered) return homeIndex.origins.own;
  const entry = await deps.fs.lstat(join(home, GIT_ENTRY));
  return entry.ok && entry.value === null ? homeIndex.origins.own : homeIndex.origins.received;
};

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
  readonly guardWrite: GuardWrite;
  /** One line for each packet that the run replaced or closed. */
  readonly closedLines: readonly OutLine[];
  readonly pruneLines: readonly OutLine[];
  readonly indexed: readonly OutLine[];
}

/**
 * The owner's yes for a folder that the factory list does not list. `upgrade` registers the folder at its end, so the
 * owner must say yes first: on a terminal window after a question (the default is no), or with the yes flag. A factory
 * session never says it, and a dry run writes nothing, so it asks nothing.
 */
const requireRegistrationConsent = async (
  deps: Deps,
  home: string,
  options: UpgradeOptions,
  registry: RecipeRegistry,
): Promise<CliResult<void>> => {
  if (inFactorySession(deps)) {
    return safetyRefusal(
      `${home} is not in the ${places.list}, and a ${places.session} can not register it`,
      `Run "${commandText(commands.upgrade)} ${flagText(flags.home)} ${home}" in a terminal window outside a ${places.session}.`,
    );
  }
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

/**
 * The check before the guard write, when the plan says to write it. The write sets a key in the git config of the state folder, so
 * the check of that config (`requireStateConfigSafe`) comes first. A refusal is exit 4 and changes no file.
 */
const requireGuardWritable = async (deps: Deps, stateDir: string, plan: StateGuardPlan): Promise<CliResult<void>> =>
  plan.action === 'install' ? requireStateConfigSafe(deps, stateDir, commands.upgrade) : ok(undefined);

interface GuardWrite {
  readonly plan: StateGuardPlan;
  readonly notes: readonly string[];
  /** The old guard folder in the backups folder, or null when the run kept none. */
  readonly saved: string | null;
}

/** Report a write only when the folder still matches the plan. */
const writeGuard = async (deps: Deps, stateDir: string, plan: StateGuardPlan, check?: CheckLock): Promise<CliResult<GuardWrite>> => {
  if (plan.action !== 'install') return ok({ plan, notes: [], saved: null });
  const installed = await installGuardWithUndo(deps, stateDir, plan.expected, commands.upgrade, check);
  if (!installed.ok) return installed;
  if ('action' in installed.value) return ok({ plan: installed.value, notes: guardPlanWarnings(installed.value, false), saved: installed.value.saved ?? null });
  const kept = await installed.value.keep();
  const notes = kept.ok ? [] : [kept.error.message];
  return ok({ plan, notes, saved: installed.value.saved });
};

const guardWriteLines = ({ plan, notes, saved }: GuardWrite, showNames: boolean, stays = false): readonly OutLine[] => {
  const lines = notes.map((text): OutLine => ({ level: 'warn', text }));
  if (plan.action === 'install') {
    lines.unshift(...guardPlanWarnings(plan, showNames).map((text): OutLine => ({ level: 'warn', text })));
    lines.push({ level: 'ok', text: `Wrote the delete guard in ${guardFolderLabel}.${stays ? ' It stays.' : ''}` });
  }
  if (saved !== null) lines.push({ level: 'ok', text: guardBackupText(saved) });
  return lines;
};

const prunedLines = (problems: readonly string[]): readonly OutLine[] =>
  problems.length === 0 ? [] : [{ level: 'warn', text: `Old ${dirs.backups} could not be removed: ${problems.join('; ')}.` }];

const guardFailureLines = (write: GuardWrite): readonly OutLine[] => guardWriteLines(write, false, true);

const pathDetailsOf = ({ plan }: GuardWrite): readonly string[] =>
  plan.action === 'install' ? guardPlanWarnings(plan, true) : [];

/** Read the queue key and the exact text to compare under the lock. */
const lockedBoardText = async (deps: Deps, layout: Layout, plan: BoardQueueKeyPlan): Promise<CliResult<NewFile | null>> => {
  if (plan.action !== 'rename') return ok(null);
  const again = await planBoardQueueKey(deps, layout, plan.queueKey);
  if (!again.ok) return again;
  const text = again.value.text;
  return ok(text === null ? null : { path: plan.filePath, text, expected: again.value.original });
};

interface UpgradeGuardRead {
  readonly read: GuardRead;
  /** The lines of a guard record that the run wrote again with the exact letter case of the factory folder, or none. */
  readonly lines: readonly OutLine[];
  /** The cause of a letter case write that failed, or null when the run wrote the record, had nothing to write, or tried no write. */
  readonly cause: string | null;
}

/**
 * The one guard read of the upgrade. When the only record of the node names the factory folder in other letter case, a real run
 * writes it again with the exact root (`recordExactRoot`) and reads the values again, so the off values of the record count. A dry
 * run, a refusal of the owner channel, a stored root of another folder and a failed write keep the read and its stop. A failed
 * write also keeps its cause for that stop. The write comes before the prefix gate, because that gate stops the run on the letter
 * case fault.
 */
const upgradeGuardRead = async (deps: Deps, home: string, config: FactoryConfig, dryRun: boolean): Promise<UpgradeGuardRead> => {
  const read = await guardReadOf(deps, home, config, 'always');
  if (dryRun || read.state.proof !== null || read.state.fault !== guardRecordWords.caseMismatch) return { read, lines: [], cause: null };
  const rewritten = await recordExactRoot(deps, { root: home, node: config.core.node.id });
  if (!rewritten.ok) return { read, lines: [], cause: rewritten.error.message };
  if (rewritten.value === null) return { read, lines: [], cause: null };
  const { warning } = rewritten.value;
  return {
    // Deps with no read of the command line read the store again, with the proof of an off value.
    read: await guardReadOf(withGuards(deps, allGuardsOn), home, config, 'always'),
    lines: [{ level: 'ok', text: guardRecordWords.caseRewritten }, ...(warning === null ? [] : [{ level: 'warn' as const, text: warning }])],
    cause: null,
  };
};

/** The stop of the prefix gate, with the cause of a failed letter case write when the run tried one. The kind and the remedy stay. */
const withWriteCause = (stop: CliError, cause: string | null): CliResult<never> =>
  err(cause === null ? stop : { ...stop, message: `${stop.message} ${guardRecordWords.caseNotRewritten(cause)}` });

const NO_SETUP_TEXTS: SetupTexts = { coordinator: null, worker: null };

/** The warnings of the setup accept step. */
interface AcceptedSetup {
  readonly warnings: readonly string[];
}

interface PlannedSetup {
  readonly texts: SetupTexts;
  readonly accept: () => Promise<CliResult<AcceptedSetup>>;
}

/** Read the setup once. Defer consent and its write until the prefix gate passes, with the same checked bytes. */
const plannedSetupTexts = async (
  deps: Deps,
  home: string,
  unregistered: boolean,
  options: UpgradeOptions,
  registry: RecipeRegistry,
): Promise<CliResult<PlannedSetup>> => {
  const identity = await readNodeIdentity(deps, home, registry);
  if (!identity.ok) return ok({ texts: NO_SETUP_TEXTS, accept: async () => ok({ warnings: [] }) });
  const node = identity.value.id;
  const received = !unregistered && (await originOfHome(deps, home)) === homeIndex.origins.received;
  const check = await checkRootSetup(deps, { home, node, received });
  return ok({
    texts: check.kind === 'empty' || check.kind === 'unusable' ? NO_SETUP_TEXTS : check.setup.texts,
    accept: async () => {
      const settled = await settleSetup(deps, { home, node, check, dryRun: options.dryRun, reason: acceptReason(commands.upgrade) });
      if (settled.ok) return ok({ warnings: settled.value.warnings });
      if (options.tree === true && check.kind === 'changed') return safetyRefusal(treeReasons.setupConsent, treeReasons.setupConsent);
      if (options.tree === true && check.kind === 'unaccepted') return safetyRefusal(treeReasons.setupFirstConsent, treeReasons.setupFirstConsent);
      return settled;
    },
  });
};

const upgradeAt = async (
  base: Deps,
  options: UpgradeOptions,
  registry: RecipeRegistry,
  upgrade: UpgradeSpec,
  { home, unregistered }: LocatedHome,
  onOpenEdit?: (notice: string) => void,
): Promise<CliResult<UpgradeOutput>> => {
  if (unregistered) {
    const consent = await requireRegistrationConsent(base, home, options, registry);
    if (!consent.ok) return consent;
  }
  const tree = options.tree === true;
  const origin = await originBeforeRun(base, home, unregistered);
  const layout = layoutOf(home);
  // The link rule comes first, also in a dry run: no read or write below goes through a link.
  const plain = await requireNoRootLinks(base, layout);
  if (!plain.ok) return plain;
  const setupPlan = await plannedSetupTexts(base, home, unregistered, options, registry);
  if (!setupPlan.ok) return setupPlan;

  const config = await planFile(base, layout.configFile, upgrade.config);
  if (!config.ok) return config;
  const local = await planLocal(base, layout, config.value, upgrade);
  if (!local.ok) return local;
  const state = await planFile(base, layout.nodeJson, upgrade.state);
  if (!state.ok) return state;
  const stateFiles = await planFiles(base, layout, state.value, upgrade.files);
  if (!stateFiles.ok) return stateFiles;
  const rootMoved = await planRootMoves(base, layout, upgrade.rootMoves);
  if (!rootMoved.ok) return rootMoved;
  // The moves outside the state folder come first. A block file is read at its old place until the move is done.
  const files: FilesPlan = { moves: [...rootMoved.value, ...stateFiles.value.moves] };
  const root = await planRoot(base, layout);
  if (!root.ok) return root;
  const stateGitignore = await planStateGitignore(base, layout);
  if (!stateGitignore.ok) return stateGitignore;
  let allOnPackage: readonly BlockTemplate[] | undefined;
  // One read of the guard values serves the approval modes, the render, the prefix gate and every later step of the run. An off
  // value counts only from the config on disk that loads now, never from the config after the migrations.
  const guardRead: { value: UpgradeGuardRead | null } = { value: null };
  const guardReadFor = async (parsed: FactoryConfig): Promise<GuardRead> =>
    (guardRead.value ??= await upgradeGuardRead(base, home, parsed, options.dryRun)).read;
  const prefix: { result: CliResult<boolean> | null } = { result: null };
  const role: { config?: FactoryConfig; modes?: ApprovalModes; check?: CheckMergedRole } = {};
  const blockSet = await planBlockSet(
    config.value, local.value, upgrade, setupPlan.value.texts,
    async (parsed) => {
      const modes = await effectiveModes((await guardReadFor(parsed)).deps, home, parsed);
      role.modes = modes;
      return modes;
    },
    async (parsed) => {
      allOnPackage = workerFileTemplatesFor(parsed, null, allOn);
      const guards = (await guardReadFor(parsed)).state;
      prefix.result = requireConfirmedPrefix(parsed, guards);
      role.config = parsed;
      role.check = (name, body) => conflictingMergedRoleGuard(parsed, role.modes ?? parsed.core.approval, guards, name, body);
      return guards.values;
    },
  );
  if (!blockSet.ok) return blockSet;
  // The same guard read supplies the render and the gate, before acceptance writes or mode changes.
  if (prefix.result === null) return failure(guardConfirmWords.checkIncomplete);
  if (!prefix.result.ok) return withWriteCause(prefix.result.error, guardRead.value?.cause ?? null);
  const deps = guardRead.value?.read.deps ?? withGuards(base, allGuardsOn);
  const recordLines = guardRead.value?.lines ?? [];
  const setup = await setupPlan.value.accept();
  if (!setup.ok) return setup;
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
  const versions = migratedState.ok && isRecord(migratedState.value) ? migratedState.value[stateKeys.blocks] : null;
  const records = Object.fromEntries(isRecord(versions) ? Object.entries(versions).filter(
    (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isSafeInteger(entry[1]) && entry[1] >= 1,
  ) : []);
  const { plans: templatePlans, templateLines } = await planTemplateFiles(deps, layout, upgrade.templateFiles, {
    records, overwrite: new Set(options.overwrite), tree,
    sourceSchema: state.value.kind === 'current' ? state.value.version : state.value.from,
  });
  const fileChanges = templatePlans.filter((plan): plan is TemplateFileChange => 'original' in plan);
  const guards = guardRead.value?.read.state.values ?? allOn;
  const blockPlansFor = async (): Promise<readonly BlockPlan[]> => settleSetupBlocks(
    (await inspectBlocks(deps, home, blockSet.value.templates, pending)).map((status) =>
      planBlock(status, named(status), isBlockRecorded(recorded, status.template.name), guards),
    ),
  );
  const blockPlans = await blockPlansFor();
  const refused = refusalOf(blockPlans);
  if (!refused.ok) return refused;
  const checkRole = role.check ?? null;
  const guardState = guardRead.value?.read.state;
  const configText = await configFileText(deps, layout.configFile, config.value, upgrade);
  if (!configText.ok) return configText;
  const localText = localFileText(config.value, local.value, upgrade);
  if (!localText.ok) return localText;
  const rewritesConfig = configText.value !== null || localText.value !== null;
  const packetInputsFor = async (current: FactoryConfig, guards: GuardReadState, modes: ApprovalModes): Promise<PacketInputs | null> => {
    const set = rewritesConfig
      ? await planBlockSet(config.value, local.value, upgrade, setupPlan.value.texts, async () => modes, async () => guards.values)
      : blockSet;
    const hash = inputHashOf(current, modes, guards);
    return set.ok && hash.ok && requireConfirmedPrefix(current, guards).ok
      ? { hash: hash.value, ownerPrefix: current.core.owner.prefix, templates: set.value.templates } : null;
  };
  // `packet apply` reads the files that this run leaves. When the run rewrites the config, a packet uses the new config and its off
  // guards. Every other step of the run keeps the guard values that it read first.
  const readPacketInputs = async (): Promise<PacketInputs | null> => {
    if (role.config === undefined) return null;
    if (!rewritesConfig) {
      const { state: fresh } = await guardReadOf(withGuards(deps, allGuardsOn), home, role.config, 'always');
      return packetInputsFor(role.config, fresh, await effectiveModes(deps, home, role.config));
    }
    const shared = configText.value?.text ?? config.value.text;
    const own = localText.value?.text ?? (local.value.kind === 'create' ? null : local.value.text);
    if (shared === null || own === null) return null;
    const next = parseConfigTexts(shared, own, registry);
    if (!next.ok) return null;
    const planned = await plannedGuardState(deps, home, next.value);
    const guarded = withGuards(deps, guardSourceOf({ home, values: planned.values, state: planned }));
    return packetInputsFor(next.value, planned, await effectiveModes(guarded, home, next.value));
  };
  const planPacketInputs = async (): Promise<PacketInputs | null> => {
    if (tree || !blockPlans.some(({ action }) => action === 'skip-edited')) return null;
    if (rewritesConfig) return readPacketInputs();
    return role.config === undefined || guardState === undefined ? null
      : packetInputsFor(role.config, guardState, role.modes ?? role.config.core.approval);
  };
  const packetInputs = await planPacketInputs();
  const blocks = await planMerges(deps, layout, blockPlans, checkRole, packetInputs, tree);
  const packets = tree ? ok([]) : await planPacketChanges(deps, layout, blocks);
  if (!packets.ok) return packets;
  const packetChanges = packets.value.filter(({ action }) => action !== 'open');

  // The board is read with no lock. A board with both keys, or one that can not be read, stops the run before any file changes.
  const boardKey = await planBoardQueueKey(deps, layout, blockSet.value.queueKey);
  if (!boardKey.ok) return boardKey;

  // Check the current hook settings paths before the first write. The apply step checks them again.
  const hooks = await planHookSettings(deps, home, options.yes, blockSet.value.idleCompaction);
  if (!hooks.ok) return hooks;
  if (tree && !options.dryRun && !options.yes && hooks.value.length > 0) {
    return safetyRefusal(treeReasons.settingsConsent, treeReasons.settingsConsent);
  }
  // The guard is read last among the plans: it runs git, and a plan that stops the command runs no git command.
  const guard = await planStateGuard(deps, layout);
  if (!guard.ok) return guard;

  const changes = blocks.filter(isChange);
  const preview = await blockFileTexts(deps, home, changes, files.moves);
  if (!preview.ok) return preview;
  const stateChanges =
    config.value.kind === 'migrate' ||
    local.value.kind !== 'current' ||
    state.value.kind === 'migrate' ||
    files.moves.length > 0 ||
    stateGitignore.value.action !== 'current' ||
    boardKey.value.action !== 'current' ||
    root.value.gitignore.action !== 'current' ||
    root.value.repo ||
    changes.length > 0 || fileChanges.length > 0 || packetChanges.length > 0;
  // The guard is written inside the git folder, so it is no change of the saved state: it needs no backup and no commit.
  const otherChanges = stateChanges || hooks.value.length > 0 || recordLines.length > 0 || (tree && modeNotes.value.length > 0);
  const changed = otherChanges || guard.value.action === 'install';

  // The new texts come from pure functions. The dry run makes them too, so that it reports what the real run refuses.
  const stateText = stateFileText(state.value, upgrade, changes, fileChanges.map(({ template }) => template));
  if (!stateText.ok) return stateText;
  const valueFiles = [
    ...(configText.value?.path === 'value' ? [upgrade.config.spec.file] : []),
    ...(localText.value?.path === 'value' && local.value.kind === 'migrate' ? [upgrade.local.spec.file] : []),
  ];
  const valueLines = (backupPath?: string): OutLine[] => valueFiles.map((file) => ({
    level: 'warn',
    text: `${file}: ${configValueWarning}${backupPath === undefined ? '' : ` The backup is in ${backupPath}.`}`,
  }));
  let localNotices: readonly string[] = [];
  if (localText.value !== null && upgrade.local.notices !== undefined) {
    const raw = local.value.kind === 'create'
      ? migratedFile(config.value, upgrade.config)
      : migratedFile(local.value, upgrade.local);
    if (!raw.ok) return raw;
    localNotices = upgrade.local.notices(local.value.kind === 'create' ? upgrade.localPartOf(raw.value) : raw.value);
  }
  let configNotices: readonly string[] = [];
  if (configText.value !== null && upgrade.config.notices !== undefined) {
    const raw = migratedFile(config.value, upgrade.config);
    if (!raw.ok) return raw;
    configNotices = upgrade.config.notices(raw.value);
  }

  // A role text above the cap is a warning only: the run writes its files, and a worker refuses the text until it is shorter.
  const roleSizeWarning = roleTextSizeWarning(blockSet.value.templates, commandText(commands.upgrade), allOnPackage);
  const roleSizeWarnings = roleSizeWarning === null ? [] : [roleSizeWarning];

  const guardRaw = local.value.kind === 'create' ? config.value.raw : local.value.raw;
  const noGuardKey = isRecord(guardRaw) && !Object.hasOwn(guardRaw, guardKeys.local);
  const lines: OutLine[] = [
    ...(options.dryRun && noGuardKey ? [{ level: 'ok' as const, text: guardDoctorWords.noKey }] : []),
    ...recordLines,
    ...planLines(config.value, local.value, state.value, files, templatePlans, stateGitignore.value, boardKey.value,
      guard.value, root.value, blocks, upgrade, !tree, options.dryRun),
    ...(options.dryRun ? dryPacketLines(packetChanges) : []),
    ...resumeLines(changes),
    ...[...localNotices, ...configNotices].map((text): OutLine => ({ level: 'ok', text })),
    ...modeNotes.value.map((text): OutLine => ({ level: 'warn', text })),
    ...setup.value.warnings.map((text): OutLine => ({ level: 'warn', text })),
    ...roleSizeWarnings.map((text): OutLine => ({ level: 'warn', text })),
  ];
  const warnings = lines.filter((line) => line.level === 'warn').map((line) => line.text);
  const skips = templatePlans.flatMap((plan) => plan.action === 'skip' ? [plan.line] : []);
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
    blocks: blocks.map((plan) => ({
      name: plan.template.name,
      action: plan.action,
      from: plan.from,
      to: plan.template.version,
      renamedFrom: renamedFromOf(plan.status) ?? null,
    })),
  };
  const done = (
    extra: readonly OutLine[],
    backupPath: string | null,
    committed: boolean,
    blockBackups: readonly BlockBackup[] = [],
    hookSettings: readonly string[] = [],
    hookFailure?: CliError,
    guardPlan = guard.value,
    changesStay = otherChanges,
    templateNotes: readonly OutLine[] = [],
  ): CliResult<UpgradeOutput> =>
    ok({
      lines: tree ? [...lines.filter((line) => line.level === 'warn'), ...extra]
        : [...lines, ...extra].filter((line) => !skips.includes(line) && !templateNotes.includes(line)),
      json: {
        schema: schemaIds.upgrade,
        home,
        dryRun: options.dryRun,
        changed: changesStay || guardPlan.action === 'install',
        ...summary,
        ...(skips.length + templateNotes.length === 0 ? {} : { warnings: [...skips, ...templateNotes].map(({ text }) => text) }),
        stateGuard: guardPlan.action,
        ...(guardAffectedPaths(guardPlan) === 0 ? {} : { stateGuardAffectedPaths: guardAffectedPaths(guardPlan) }),
        ...(guardSaved === null ? {} : { stateGuardBackup: guardSaved }),
        ...(keptSettings.length === 0 ? {} : { hookSettingsBackups: keptSettings.map(({ path }) => path) }),
        backup: backupPath,
        blockBackups: blockBackups.map((saved) => saved.path),
        committed,
        hookSettings,
      },
      warnings: [...warnings, ...extra.filter((line) => line.level === 'warn').map((line) => line.text)],
      failed: hookFailure !== undefined,
      ...(hookFailure === undefined ? {} : { exitCode: exitCodeFor(hookFailure), part: isPartialSave(hookFailure) }),
    });

  const writtenSettings: string[] = [];
  const keptSettings: KeptSettings[] = [];
  let guardSaved: string | null = null;
  const noteSettingsWrite = (file: string, kept: KeptSettings | null): void => {
    writtenSettings.push(file);
    if (kept !== null) keptSettings.push(kept);
  };

  if (!changed) return done(tree ? [] : [{ level: 'text', text: 'Nothing to upgrade.' }], null, false);
  if (options.dryRun) {
    const templateNotes = templateLines();
    const dryLines = [...valueLines(), ...templateNotes, ...hookPlanLines(hooks.value, { yes: options.yes, tree }),
      { level: 'text' as const, text: 'Dry run: no file was changed.' }];
    return done(dryLines, null, false, [], hooks.value.map((change) => change.file), undefined, guard.value, otherChanges, templateNotes);
  }

  const guardFailed = (error: CliError, backupPath: string | null): CliResult<UpgradeOutput> => {
    const backupLine = backupPath === null ? [] : [`The backup is in ${backupPath}.`];
    if (!tree) return err(withErrorFacts(error, backupLine));
    const why = guardRecoveryOf(error) ?? 'The delete guard was not installed.';
    const lines = [why, ...backupLine].map((text): OutLine => ({ level: 'warn', text }));
    return done(lines, backupPath, false, [], [], error, { action: 'unsupported', why, remedy: '' }, false);
  };

  if (!stateChanges) {
    // Only the guard and the hook settings change: the run makes no backup and no commit. A refusal of the guard check changes no file.
    const writable = await requireGuardWritable(deps, layout.stateDir, guard.value);
    if (!writable.ok) return writable;
    const guarded = await writeGuard(deps, layout.stateDir, guard.value);
    if (!guarded.ok) return guardFailed(guarded.error, null);
    guardSaved = guarded.value.saved;
    const applied = await applyHookSettings(deps, hooks.value, options.yes, noteSettingsWrite);
    if (!applied.ok) {
      const facts = [...guardFailureLines(guarded.value), ...keptSettings.map(({ line }) => line)];
      if (tree) return done(facts, null, false, [], writtenSettings, applied.error, guarded.value.plan);
      return err(withErrorFacts(applied.error, facts.map(({ text }) => text), pathDetailsOf(guarded.value)));
    }
    const kept = [...(guardSaved === null ? [] : [guardSaved]), ...keptSettings.map(({ path }) => path)];
    const pruneLines = kept.length === 0 ? [] : prunedLines(await pruneKeptTexts(deps, home, kept));
    return done([...guardWriteLines(guarded.value, !tree), ...applied.value.lines, ...pruneLines], null, false, [], applied.value.changed, undefined, guarded.value.plan);
  }

  const templateWrites = fileChanges.filter(({ original, text }) => original !== text).map(({ template, original, text }) => ({
    path: join(layout.stateDir, template.path), text, expected: original,
  }));
  // These are the files that the upgrade can change in the repo: the commit holds those and no other file.
  const touched = inStateRepo(layout, [
    ...files.moves.flatMap((move) => [move.fromPath, move.toPath]),
    ...fileChanges.map(({ template }) => join(layout.stateDir, template.path)),
    ...(stateGitignore.value.text === null ? [] : [stateGitignore.value.filePath]),
    ...(boardKey.value.text === null ? [] : [boardKey.value.filePath]),
    ...(stateText.value === null ? [] : [layout.nodeJson]),
    ...changes.map((change) => fileOfTarget(layout, change.template.target)),
  ]);

  const stateMoves = files.moves.flatMap(({ fromPath, toPath }) => inStateRepo(layout, [fromPath, toPath]).length === 2
    ? [{ from: relative(layout.stateDir, fromPath), to: relative(layout.stateDir, toPath) }] : []);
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
    // With no packet inputs, this run writes no packet. It can only close one.
    if (packetInputs !== null && (await readPacketInputs())?.hash !== packetInputs.hash) return packetInputsChanged();
    const freshPlans = await blockPlansFor();
    const allowed = refusalOf(freshPlans);
    if (!allowed.ok) return allowed;
    const freshBlocks = await planMerges(deps, layout, freshPlans, checkRole, packetInputs, false);
    const freshPackets = await planPacketChanges(deps, layout, freshBlocks);
    if (!freshPackets.ok) return freshPackets;
    return isDeepStrictEqual(freshPackets.value, packets.value) ? ok(undefined) : packetInputsChanged();
  };
  const applyChanges = async (checkLock: CheckLock = noLock): Promise<CliResult<Applied | UpgradeOutput>> => {
    const editHint = templateFileReadyHint(layout.stateDir, upgrade.templateFiles);
    let templateHint: string | undefined;
    const ready = touched.length > 0
      ? await requireStateRepoCommit(deps, layout.stateDir, touched, 'the upgrade', commands.upgrade, {
          folderMoves: stateMoves, dirtyHint: (entries) => (templateHint = editHint(entries)),
        })
      : ok(null);
    if (!ready.ok) {
      if (templateHint !== undefined) onOpenEdit?.(`${ready.error.message}. ${templateHint}`);
      return ready;
    }
    if (ready.value !== null) {
      const checked = await checkTemplateFileBytes(deps, layout, fileChanges, ready.value, onOpenEdit);
      if (!checked.ok) return checked;
    } else {
      const writable = await requireGuardWritable(deps, layout.stateDir, guard.value);
      if (!writable.ok) return writable;
    }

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
      const locked = await planMerge(deps, layout, { ...plan, action: 'skip-edited', status: { ...status, block } }, checkRole);
      return locked.action === blockMergeActions.merge ? locked.merged : undefined;
    });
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
    const plannedFiles: NewFile[] = [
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
    const savedBlocks = await backupBlocks(deps, home, changes);
    if (!savedBlocks.ok) {
      return tree ? done([{ level: 'ok', text: `The backup is in ${backupPath}.` }], backupPath, false, [], [], savedBlocks.error,
        { action: 'current' }, false) : withBackup(savedBlocks.error);
    }

    // The guard comes after every check that can refuse the run, so a refusal changes nothing (not the guard folder and not the
    // setting). It comes before the first file change, so the commit of this run runs with the guard in place. A later stop
    // leaves the guard as written, and the failure text says so.
    const held = await checkLock();
    if (!held.ok) {
      const error = withErrorFacts(held.error, [registrationUnchanged]);
      return tree ? done([{ level: 'warn', text: error.message }, { level: 'ok', text: `The backup is in ${backupPath}.` }],
        backupPath, false, savedBlocks.value, [], error, { action: 'current' }, false) : withBackup(error);
    }
    const guarded = await writeGuard(deps, layout.stateDir, guard.value, check);
    if (!guarded.ok) return guardFailed(journal.stop?.lockLost === true
      ? withErrorFacts(guarded.error, [journal.stop.error.message, registrationUnchanged]) : guarded.error, backupPath);
    const guardWrite = guarded.value;
    guardSaved = guardWrite.saved;
    const afterGuard = (error: CliError, extra: readonly OutLine[] = [], committed = false, changesStay = true): CliResult<UpgradeOutput> => {
      const { plan } = guardWrite;
      const details = [...guardFailureLines(isPartialSave(error) && plan.action === 'unsupported'
        ? { ...guardWrite, notes: [`The delete guard was not written: ${plan.why}.`] } : guardWrite),
        ...(changesStay ? templateLines(backupPath) : []), ...extra];
      const next: OutLine[] = changesStay && error.hint !== undefined ? [{ level: 'warn', text: error.hint }] : [];
      if (!tree) return err(withErrorFacts(error, details.map(({ text }) => text), pathDetailsOf(guardWrite)));
      return done([{ level: 'ok', text: `The backup is in ${backupPath}.` }, { level: 'warn', text: error.message }, ...details, ...next],
        backupPath, committed, savedBlocks.value, [], error, guardWrite.plan, changesStay);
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
        notes.push(...await indexUpgraded(deps, home, origin, registry, tree, back.kind === 'part'));
      }
      const localNow = await readSaveText(deps, home, layout.localConfigFile);
      if (local.value.kind === 'create' && await holds(layout.configFile, config.value) && localNow.ok && localNow.value !== null) {
        notes.push({ level: 'warn', text: `${relative(home, layout.localConfigFile)} stays. Keep your edits in it. Move it away to complete the old config pair.` });
      }
      if (back.kind === 'part') {
        for (const text of await blockVersionMismatches(deps, layout, upgrade, changes)) notes.push({ level: 'warn', text });
      }
      return afterGuard(back.error, notes, false, back.kind !== 'restored');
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
    const finished = async (): Promise<CliResult<UpgradeOutput>> => afterGuard(failure(
      `The upgrade files stay. ${stateChanged ? 'The state commit is saved. ' : ''}${registrationUnchanged} The backup is in ${backupPath}. ${stateSaveWords.waitForLock}`,
    ).error, await registerNotes(), stateChanged);
    if (!(await checkHeld()).ok) return finished();
    const cleared = closedFiles.length > 0 ? await clearClosedPackets(deps, layout, closedFiles, commands.upgrade, checkHeld) : ok(undefined);
    if (!(await checkHeld()).ok) return finished();
    const pruned = needsLock ? await pruneBases(deps, layout) : ok(undefined);
    if (!(await checkHeld()).ok) return finished();
    const indexed = await indexUpgraded(deps, home, origin, registry, tree);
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
      guardWrite,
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
  if (!('guardWrite' in applied.value)) return ok(applied.value);
  const { backupDir, backupPath, savedBlocks, count, stateChanged, rootMade, guardWrite, closedLines, pruneLines, indexed } = applied.value;
  const guardLines = guardWriteLines(guardWrite, !tree);

  const oldBackups = await pruneBackups(deps, home, backupDir);
  const templateNotes = templateLines(backupPath);
  const keptLines: readonly OutLine[] = [
    ...savedBlocks.map((saved): OutLine => ({ level: 'ok', text: `Kept the old text of block ${saved.block} in ${saved.path}.` })),
    ...closedLines,
    ...templateNotes,
  ];
  // The hook settings come last: the state is upgraded and registered by now, and a stop here names what is left to do.
  const hookApplied = await applyHookSettings(deps, hooks.value, options.yes, noteSettingsWrite);
  if (!hookApplied.ok) {
    const stateFact = `The state upgrade is done${stateChanged ? ' and committed' : ''}. The backup is in ${backupPath}.`;
    if (tree) {
      const facts: OutLine[] = [{ level: 'ok', text: stateFact }, ...guardFailureLines(guardWrite)];
      facts.push(...valueLines(backupPath), ...keptLines, ...keptSettings.map(({ line }) => line), ...pruneLines, ...indexed);
      return done(facts, backupPath, stateChanged, savedBlocks, writtenSettings, hookApplied.error, guardWrite.plan);
    }
    // Keep counts in the error. Only the local renderer shows the affected paths and lines.
    const drop = shareDropWarning(rootIgnore.dropped, false);
    const details = shareDropWarning(rootIgnore.dropped, true);
    const facts = [stateFact, ...(drop === null ? [] : [drop]),
      ...[...valueLines(backupPath), ...guardFailureLines(guardWrite), ...keptLines, ...keptSettings.map(({ line }) => line), ...pruneLines].map(({ text }) => text)];
    return err(withErrorFacts(hookApplied.error, facts, [...pathDetailsOf(guardWrite), ...(details === null ? [] : [details])]));
  }
  const oldTexts = await pruneKeptTexts(deps, home, [
    ...savedBlocks.map(({ path }) => path), ...(guardWrite.saved === null ? [] : [guardWrite.saved]), ...keptSettings.map(({ path }) => path),
  ]);
  return done(
    [
      ...valueLines(backupPath),
      ...guardLines,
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
    undefined,
    guardWrite.plan,
    otherChanges,
    templateNotes,
  );
};

const upgradeFault = (error: CliError): TreeFault => {
  const line = mergeIgnoreRuleLine in error ? error[mergeIgnoreRuleLine] : undefined;
  if (typeof line === 'number') return treeFaultOf(error, upgradeTreeFailureReason(line));
  const { message } = error;
  switch (message) {
    case treeReasons.settingsConsent:
    case treeReasons.setupConsent:
    case treeReasons.setupFirstConsent:
      return treeFaultOf(error, message);
    default:
      return treeFaultOf(error, treeReasons.upgradeFailed);
  }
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

/** Check current children before the upgrade. For older children, check id and owner first, then full agreement after migration. */
const upgradeNode = async (
  deps: Deps,
  target: TreeTarget,
  located: LocatedHome,
  root: Pick<CoreConfig, typeof keys.root.owner> | null,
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
  if (lister !== null && root === null) return err({ reason: treeReasons.unexpectedFailure, exitCode: exitCodeOf.failure });
  const before = await inspectConfig(deps, home, registry);
  if (before.kind !== 'valid' && before.kind !== 'older') return err(treeConfigFault(before));
  if (lister !== null && root !== null) {
    if (before.kind === 'valid') {
      const agreement = await agreeWithLister(deps, before.value.core, lister, root);
      if (!agreement.ok) return agreement;
    } else {
      const owner = ownerSchema.safeParse(isRecord(before.raw) ? before.raw[keys.root.owner] : undefined);
      if (!owner.success) return err({ reason: treeReasons.configInvalid, exitCode: exitCodeOf.failure });
      const agreement = agreeWithOwner(owner.data, root.owner);
      if (!agreement.ok) return agreement;
    }
  }

  const guards = guardSourceFor(deps, home, registry, commands.upgrade, { tree: true, checkedRealHome: true });
  const notices: OutLine[] = [];
  const nodeDeps = withoutTreePrompt(deps, (text) => {
    for (const line of text.split('\n')) notices.push({ level: 'warn', text: line });
  });
  const upgraded = await upgradeAt(withGuards(nodeDeps, guards), options, registry, upgrade, located,
    (text) => notices.push({ level: 'warn', text, fullWidth: true }));
  if (!upgraded.ok) return err({ ...upgradeFault(upgraded.error), lines: notices });
  const { exitCode } = upgraded.value;
  const node = before.kind === 'valid' ? before.value.core.node : { id: identity.value.id, layer: null };
  const action = upgradeRow(upgraded.value, node, options.dryRun, notices);
  const stopped = ({ reason, exitCode: code }: TreeFault) => ok({
    action: {
      ...action, reason, exitCode: code,
      state: code === exitCodeOf.safety ? actionTreeStates.refused : actionTreeStates.fail,
    },
    core: null,
  });
  if (exitCode !== undefined) return stopped({ reason: upgraded.value.part === true ? treeReasons.upgradePart : treeReasons.upgradeFailed, exitCode });
  if (options.dryRun && before.kind === 'older') return ok({ action, core: null });

  const after = await loadConfig(deps, home, registry);
  if (!after.ok) return stopped(treeFaultOf(after.error, treeReasons.configInvalid));
  const { core } = after.value;
  if (before.kind === 'older' && lister !== null && root !== null) {
    const agreement = await agreeWithLister(deps, core, lister, root);
    if (!agreement.ok) return stopped(agreement.error);
  }
  return ok({ action: { ...action, node: core.node, children: core.children }, core });
};

const runTreeUpgrade = async (
  base: Deps, options: UpgradeOptions, registry: RecipeRegistry, upgrade: UpgradeSpec,
): Promise<CliResult<CommandOutput>> => {
  const outside = requireTreeOutsideSession(base);
  if (!outside.ok) return outside;
  if (options.overwrite.length > 0) return usageError(treeReasons.overwriteUsage);
  const deps = withoutTreePrompt(base);
  const start = await upgradeHome(deps, options.home, registry, true);
  if (!start.ok) return start;
  const { home } = start.value;
  const identity = await readNodeIdentity(deps, home, registry).catch(() => null);
  let root: Pick<CoreConfig, typeof keys.root.owner> | null = null;
  return ok(await runActionTree(deps, {
    schema: schemaIds.upgradeTree,
    root: { home, node: identity?.ok === true ? { id: identity.value.id, layer: null } : null },
    trust: (link) => trustTreeTarget(deps, link, home),
    run: async (target) => {
      const found = target.lister === null ? start : await upgradeHome(deps, target.home, registry, true, true);
      if (!found.ok) return err(registrationFault(found.error));
      const upgraded = await upgradeNode(deps, target, found.value, root, options, registry, upgrade);
      if (!upgraded.ok) return upgraded;
      if (target.lister === null) root = upgraded.value.core;
      return ok(upgraded.value.action);
    },
  }));
};

export const runUpgrade = async (
  base: Deps,
  options: UpgradeOptions,
  registry: RecipeRegistry,
  upgrade: UpgradeSpec = specFor(registry),
): Promise<CliResult<CommandOutput>> => {
  if (options.tree === true) return runTreeUpgrade(base, options, registry, upgrade);
  // The safety rules are a security boundary, so only the owner replaces the block, outside a session, also with yes.
  if (inFactorySession(base) && options.overwrite.includes(blockNames.safety)) {
    return safetyRefusal(
      `a ${places.session} can not replace the ${blockNames.safety} block`,
      `Run "${overwriteCommand(blockNames.safety)}" in a terminal window outside a ${places.session}.`,
    );
  }
  const located = await upgradeHome(base, options.home, registry, false);
  return located.ok ? upgradeAt(base, options, registry, upgrade, located.value) : located;
};
