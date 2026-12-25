import { join, resolve } from 'node:path';
import { folderNameOf } from '../board/doc-entry.js';
import { docFolderLinkRemedy, docFolderOf, factoryDocExists } from '../board/doc-folders.js';
import { docEntryOf } from '../board/edit.js';
import { readBoard, type BoardDoc } from '../board/files.js';

import { sha256Hex, linesOutsideBlocks, parseBlocks } from '../blocks/managed.js';
import {
  inspectBlocks,
  isAddedAsNewBlock,
  isBlockRecorded,
  isSafetyStop,
  malformedStep,
  NO_PENDING_FILES,
  recordedBlockNames,
  renamedFromOf,
  type BlockStatus,
} from '../blocks/status.js';
import { exitCodeOf, type CliError, type CliResult } from '../cli/errors.js';
import { visibleLine, type CommandOutput, type OutLine } from '../cli/output.js';
import { probeChildren } from '../comms/children.js';
import { fileTransport, pingFileHome, type Transport } from '../comms/transport.js';
import { agreeWithLister, trustTreeTarget } from '../comms/tree-target.js';
import { inspectConfig, localFileAccess, readNodeIdentity, wideModeNote } from '../config/load.js';
import { folderKey } from '../config/primitives.js';
import { CONFIG_SCHEMA_VERSION, fixedGuardKeyWarnings, type FactoryConfig, type LinkConfig } from '../config/schema.js';
import { withGuards, type Deps } from '../core/deps.js';
import { GIT_ENTRY, gitVersionProblem, hasCommit, hasStateIdentity, isWorkTreeRoot, requireGitAccepts } from '../core/git.js';
import { guardStorePathOf, type GuardReadState } from '../core/guard-records.js';
import { guardReadOf, guardSourceFor } from '../core/guard-source.js';
import { locateHomeFolder, type LocateOptions } from '../core/home.js';
import { goneHomes, indexPathOf, readHomeIndex } from '../core/home-index.js';
import { comparable, folderKeyOf } from '../core/paths.js';
import { instructionFileWarnings, scanInstructionFiles } from '../core/instruction-files.js';
import { effectiveModes } from '../core/owner-record.js';
import { err, ok, type Result } from '../core/result.js';
import { requireNoLinks, requireNoRootLinks } from '../core/root-paths.js';
import {
  agentVersionOf,
  isAgentNewEnough,
  isTmuxNewEnough,
  MIN_AGENT_VERSION,
  MIN_TMUX,
  onPath,
  tmuxVersionOf,
  toolNames,
} from '../core/tools.js';
import { allGuardsOn, allOn, guardOn, isGuardOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { blockRenamesOf, fileSteps } from '../migrate/files.js';
import { isRecord, type DocState } from '../migrate/inspect.js';
import { guardsFor } from '../guards/registry.js';
import {
  blockNames,
  boardWarnPercent,
  actionTreeStates,
  checkIds,
  boardKeys,

  doctorMachineCheckIds,
  commandText,
  commands,
  commandLines,
  guardDenyWords,
  guardDoctorWords,
  guardIds,
  guardRecordWords,
  guardRecords,
  guardStartWords,
  guardKeys,
  dirs,
  env,
  files,
  flags,
  flagText,
  hookNames,
  homeIndex,
  idleCompactionKeyPath,
  keys,
  lessonLimits,
  maxFileBytes,
  mergeBlockNames,
  overwriteCommand,
  places,
  program,
  roleText,
  roles,
  schemaIds,
  setupBlockNames,
  setupFileOf,
  shareListLabel,
  treeReasons,
  values,
} from '../names.js';
import { queueKeyOf, type ApprovalModes, type RecipeRegistry } from '../recipes/index.js';
import { checkProxyHealth, healthUrl, isLoopbackProxy, parseProxyUrl, proxyLabel } from '../safety/proxy.js';
import { findTokenPaths } from '../safety/secrets.js';
import { locateShareList } from '../state/files.js';
import { guardWarning } from '../state/guard.js';
import { layoutOf } from '../state/layout.js';
import { inspectState, STATE_LABEL } from '../state/load.js';
import { STATE_SCHEMA_VERSION, type NodeState } from '../state/schema.js';
import { readSetupFile, readSetupTexts } from '../state/setup-text.js';
import { blockInputOf, blockTemplatesFor, roleBlockRenames, workerFileTemplatesFor } from '../templates/index.js';
import { inputHashOf } from '../upgrade/packet-data.js';
import { openPacketRemedy, readPacketStatus, type CurrentInputs, type PacketReport } from '../upgrade/packet-status.js';
import { planBlock } from '../upgrade/plan.js';
import { resumeLine } from '../workers/launch.js';
import { listWorkerRecords, workCopyOf, workerHasId, type WorkerRecord } from '../workers/registry.js';
import { readRoleText, roleFaultRefusal, type RoleRead } from '../workers/role-text.js';
import { readHookSettings, startOverCommands, type HookSettingsRead } from '../workers/session-checks.js';
import { leftoverTempFolders, tempFolderWarning } from './init-home.js';
import { requireConfirmedPrefix } from './launch-checks.js';
import { unsharedReasonOf, unsharedWarning } from './project-url.js';
import { hasRootFailure, rootCheckResults, scanRoot } from './root-content.js';
import { registrationFault, runActionTree, treeConfigFault, withoutTreePrompt, type TreeFault, type TreeNodeResult, type TreeTarget } from './tree-run.js';

export type CheckLevel = 'ok' | 'warn' | 'fail';

export interface CheckResult {
  readonly id: string;
  readonly level: CheckLevel;
  readonly text: string;
  readonly since?: Readonly<Record<string, string | null>>;
  /** The stored packets of the node: the block, the id and the state of each one. */
  readonly packets?: readonly PacketReport[];
}

export interface DoctorOptions {
  readonly home: string | undefined;
  readonly tree?: boolean;
}

const MIN_NODE_MAJOR = 22;

const START_COMMAND = `"${commandText(commands.start)}" command`;

/** Programs that commands need. The text says which. */
const TOOLS: readonly { readonly name: string; readonly neededFor: string }[] = [
  { name: toolNames.git, neededFor: 'the state repository and the project checks' },
  { name: toolNames.tmux, neededFor: `the ${START_COMMAND}` },
  { name: toolNames.gh, neededFor: 'the GitHub commands' },
  { name: toolNames.claude, neededFor: 'the launch of sessions' },
];

const check = (id: string, level: CheckLevel, text: string): CheckResult => ({ id, level, text });

const notChecked = (id: string, reason: string): CheckResult => check(id, 'warn', `not checked: ${reason}`);

/** The file that a state that is not valid is about. The shared file is the default. */
const fileOf = (state: Exclude<DocState<unknown>, { kind: 'valid' }>): string => state.file ?? files.config;

/** True when the shared file is there and the local file is not. A command that needs both exits 2 and names `init`. */
export const isLocalFileMissing = (state: DocState<FactoryConfig>): boolean =>
  state.kind === 'missing' && state.file === files.localConfig;

export const checkConfig = (state: DocState<FactoryConfig>): CheckResult => {
  switch (state.kind) {
    case 'missing':
      return isLocalFileMissing(state)
        ? check(
            checkIds.config,
            'fail',
            `${files.localConfig} not found. Run "${commandText(commands.init)} ${flagText(flags.home)} DIR" for this ${places.folder}.`,
          )
        : check(checkIds.config, 'fail', `${files.config} not found`);
    case 'unparsable':
      return check(checkIds.config, 'fail', `${fileOf(state)} does not parse: ${state.message}`);
    case 'invalid':
      return check(checkIds.config, 'fail', `${fileOf(state)} is invalid: ${state.message}`);
    case 'unsafe':
      return check(checkIds.config, 'fail', `${state.message}.${state.hint === undefined ? '' : ` ${state.hint}`}`);
    case 'valid':
      return check(checkIds.config, 'ok', `${files.config} and ${files.localConfig} are valid`);
    case 'older':
    case 'newer':
      return check(checkIds.config, 'ok', `${fileOf(state)} parses; ${checkIds.configVersion} checks its version`);
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

export const checkConfigVersion = (state: DocState<FactoryConfig>): CheckResult => {
  switch (state.kind) {
    case 'valid':
      return check(checkIds.configVersion, 'ok', `${keys.root.schema} ${CONFIG_SCHEMA_VERSION} is current`);
    case 'older':
    case 'newer':
      return check(checkIds.configVersion, 'fail', state.message);
    case 'missing':
    case 'unparsable':
    case 'invalid':
    case 'unsafe':
      return notChecked(checkIds.configVersion, `${fileOf(state)} is not valid`);
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

/**
 * The local file: mode 600, and the owner of the process owns it. A file of another account, or one that others can
 * write, fails. A file that others can read is a warning, and doctor changes no mode: it names the command.
 */
export const checkLocalFile = async (deps: Deps, home: string): Promise<CheckResult> => {
  const access = await localFileAccess(deps, home);
  if (!access.ok) {
    const { message, hint } = access.error;
    return check(checkIds.localFile, 'fail', `${message}.${hint === undefined ? '' : ` ${hint}`}`);
  }
  switch (access.value.kind) {
    case 'absent':
      return notChecked(checkIds.localFile, `${files.localConfig} not found`);
    case 'wide':
      return check(checkIds.localFile, 'warn', wideModeNote(access.value.mode, false));
    case 'private':
      return check(checkIds.localFile, 'ok', `${files.localConfig} has no group or other access`);
    default: {
      const unreachable: never = access.value;
      return unreachable;
    }
  }
};

export const checkState = (state: DocState<NodeState>): CheckResult => {
  switch (state.kind) {
    case 'missing':
      return check(checkIds.state, 'fail', `${STATE_LABEL} not found`);
    case 'unparsable':
      return check(checkIds.state, 'fail', `${STATE_LABEL} does not parse: ${state.message}`);
    case 'invalid':
      return check(checkIds.state, 'fail', `${STATE_LABEL} is invalid: ${state.message}`);
    case 'older':
    case 'newer':
    case 'unsafe':
      return check(checkIds.state, 'fail', state.message);
    case 'valid':
      return check(checkIds.state, 'ok', `${keys.root.schema} ${STATE_SCHEMA_VERSION} is current`);
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

/**
 * The root is the top folder of a git work tree of its own, and its `.gitignore` holds the share list. A root that
 * breaks this rule is a warning: it is a layout problem and no security stop. The checks of tracked paths come later.
 */
export const checkRoot = async (deps: Deps, home: string): Promise<CheckResult> => {
  if (!(await onPath(deps, toolNames.git))) return notChecked(checkIds.root, `${toolNames.git} is missing`);
  const problems: string[] = [];
  if (!(await isWorkTreeRoot(deps, home))) {
    problems.push(`the ${places.folder} ${home} is not the top folder of a git work tree of its own. Run "git init" in it.`);
  }
  const { gitignoreFile } = layoutOf(home);
  const kind = await deps.fs.stat(gitignoreFile);
  if (!kind.ok) return notChecked(checkIds.root, kind.error.message);
  const text = kind.value === 'file' ? await deps.fs.readTextLimited(gitignoreFile, maxFileBytes) : null;
  if (text !== null && !text.ok) return notChecked(checkIds.root, text.error.message);
  const at = locateShareList(text === null ? '' : text.value);
  if (at.kind !== 'found' || !at.current) {
    problems.push(
      `${files.gitignore} has no intact ${shareListLabel}, the lines between the two marker lines. ` +
        (at.kind === 'broken'
          ? `Copy the part from the ${files.gitignore} of a new ${places.folder} that "${commandText(commands.init)}" made.`
          : `Put your own lines after the end marker, then run "${commandText(commands.upgrade)}".`),
    );
  }
  return problems.length === 0
    ? check(checkIds.root, 'ok', `the ${places.folder} is the top folder of its own git work tree and holds the ${shareListLabel}`)
    : check(checkIds.root, 'warn', problems.join(' '));
};

/** A temp folder of a stopped `init` is a warning. Nothing is removed. */
export const checkTempFolders = async (deps: Deps, home: string): Promise<CheckResult> => {
  const found = await leftoverTempFolders(deps, home);
  if (!found.ok) return notChecked(checkIds.tempFolder, found.error.message);
  return found.value.length === 0
    ? check(checkIds.tempFolder, 'ok', `no temp folder of a stopped ${commands.init} in the ${places.folder}`)
    : check(checkIds.tempFolder, 'warn', found.value.map(tempFolderWarning).join(' '));
};

/**
 * The home index lets a command find a home from a project folder. An entry whose home is gone, and a file that
 * cannot be read, are warnings. A home that the index does not list never reaches this check: the command exits 4
 * before it runs (the registration check of the lookup).
 */
export const checkIndex = async (deps: Deps): Promise<CheckResult> => {
  const path = await indexPathOf(deps);
  if (!path.ok) return check(checkIds.index, 'warn', path.error.message);
  if (path.value === null) {
    return check(checkIds.index, 'ok', `no ${places.list} is used: ${env.stateHome} and ${env.userHome} name no folder`);
  }
  const entries = await readHomeIndex(deps, path.value);
  if (!entries.ok) return check(checkIds.index, 'warn', `${path.value} cannot be read: ${entries.error}`);
  const problems: string[] = [];
  const gone = await goneHomes(deps, entries.value);
  if (gone.length > 0) {
    problems.push(
      `the ${places.list} lists ${gone.join(', ')}, with no ${files.config}. Remove the ${plural(gone.length, 'entry', 'entries')} from ${path.value}.`,
    );
  }
  if (problems.length > 0) return check(checkIds.index, 'warn', problems.join(' '));
  const count = entries.value.length;
  return check(checkIds.index, 'ok', `${count} ${plural(count, 'entry', 'entries')} in the ${places.list}, all present`);
};

/**
 * The node id against the other entries of the home index. The session names come from the node id, so two nodes with one id
 * give their sessions the same names, and the tmux session of one node stops the start of the other. It is a warning, because
 * the start already stops the second node.
 */
export const checkNodeId = async (
  deps: Deps, home: string, state: DocState<FactoryConfig>, checkedRealHome = false,
): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.nodeId, `${files.config} is not valid`);
  const id = state.value.core.node.id;
  const path = await indexPathOf(deps);
  if (!path.ok) return notChecked(checkIds.nodeId, path.error.message);
  if (path.value === null) return check(checkIds.nodeId, 'ok', `no ${places.list} is used, so no other ${roles.node} id is known`);
  const entries = await readHomeIndex(deps, path.value);
  if (!entries.ok) return notChecked(checkIds.nodeId, `${path.value} cannot be read`);
  const ownKey = checkedRealHome ? comparable(deps, home) : await folderKeyOf(deps, home);
  // Only a different entry with the same id can conflict. Do not repeat the machine scan for each node.
  const candidates = checkedRealHome
    ? entries.value.filter((entry) => entry[homeIndex.keys.id] === id && entry[homeIndex.keys.home] !== home)
    : entries.value;
  const gone = await goneHomes(deps, candidates);
  const others: string[] = [];
  for (const entry of candidates) {
    const other = entry[homeIndex.keys.home];
    if (entry[homeIndex.keys.id] !== id || gone.includes(other) || others.includes(other)) continue;
    // An entry for this folder by another path, a link or another case on macOS, is this node.
    if ((await folderKeyOf(deps, other)) !== ownKey) others.push(other);
  }
  if (others.length === 0) return check(checkIds.nodeId, 'ok', `no other ${program} in the ${places.list} has the ${roles.node} id ${id}`);
  return check(
    checkIds.nodeId,
    'warn',
    `the ${places.list} also gives the ${roles.node} id ${id} to ${others.join(', ')}. The sessions of these ${roles.node}s get the same names, ` +
      `so only one of them can run at a time. Give each ${roles.node} its own id.`,
  );
};

/** Only the local tracker works in this version of factory. */
export const checkTracker = (state: DocState<FactoryConfig>): CheckResult => {
  if (state.kind !== 'valid') return notChecked(checkIds.tracker, `${files.config} is not valid`);
  const kind = state.value.core.tracker.kind;
  const name = `${keys.root.tracker}.${keys.tracker.kind}`;
  return kind === values.trackerLocal
    ? check(checkIds.tracker, 'ok', `${name} is ${kind}`)
    : check(checkIds.tracker, 'warn', `${name} is ${kind}: its connector comes in a later version of ${program}`);
};

/**
 * Compare the idle value in each own session file with the config. The reader uses the writer's own-hook rule.
 * The worker list has at most `workerRecord.maxEntries` records, so the loop has that bound plus the coordinator.
 * A failed read never counts as a skipped file. The warning repeats no path, file value or read error.
 */
export const checkIdleCompaction = async (deps: Deps, home: string, state: DocState<FactoryConfig>): Promise<CheckResult> => {
  const id = checkIds.idleCompaction;
  if (state.kind !== 'valid') return notChecked(id, `${files.config} is not valid`);
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return failedFrom(id, listed.error);
  const wanted = state.value.core.session.idle_compaction;
  const sessions = [
    { folder: layoutOf(home).coordinatorDir, name: `the ${roles.coordinator}`, restart: commands.reboot },
    ...listed.value.workers.map((record) => ({
      folder: workCopyOf(home, record.project, record.id), name: `${roles.worker} ${record.id}`, restart: `${commands.restart} ${record.id}`,
    })),
  ];
  const gaps: string[] = [];
  for (const session of sessions) {
    const read = await readHookSettings(deps, home, session.folder);
    const found = read.ok && read.value.state === 'plain' ? read.value : null;
    if (found !== null && (!found.hasOwnHook || found.idleCompaction === wanted)) continue;
    const reason = found === null ? 'not read' : `idle value does not match ${idleCompactionKeyPath}`;
    gaps.push(`${session.name}: ${reason}. Run "${commandText(commands.upgrade)}", then "${commandText(session.restart)}".`);
  }
  return gaps.length === 0
    ? check(id, 'ok', `${idleCompactionKeyPath} is ${wanted}`)
    : check(id, 'warn', gaps.join(' '));
};

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * Ping each child once. A child that does not answer is a warning, because a node can be off. A child on a layer other
 * than the one below this node is a failure, because the config is wrong. A child that shows another id than the config
 * lists is a failure too. So is a child with the id of a worker: workers and children share one id space.
 */
export const checkChildren = (deps: Deps, home: string, state: DocState<FactoryConfig>, registry: RecipeRegistry): Promise<CheckResult> =>
  checkChildLinks(deps, home, state, fileTransport(deps, registry).ping);

const checkChildLinks = async (
  deps: Deps, home: string, state: DocState<FactoryConfig>, ping: Transport['ping'],
): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.children, `${files.config} is not valid`);
  const { children, node } = state.value.core;
  if (children.length === 0) return check(checkIds.children, 'ok', 'no child is configured');

  const needed = node.layer - 1;
  const rows = await probeChildren({ ping }, children);
  const wrong = rows.flatMap((row) =>
    row.status === 'ok' && row.layer !== needed
      ? [`wrong layer: ${row.id} is on layer ${row.layer}, but layer ${needed} is needed`]
      : [],
  );
  const sharedIds = await Promise.all(
    children.map(async (child) => ({ id: child.id, taken: await workerHasId(deps, home, state.value, child.id) })),
  );
  const overlap = sharedIds.flatMap(({ id, taken }) =>
    taken.ok && taken.value ? [`id overlap: ${id} is the id of a child and of a ${roles.worker}`] : [],
  );
  const unchecked = sharedIds.flatMap(({ id, taken }) =>
    taken.ok ? [] : [`cannot compare ${id} with the ${roles.worker} ids: ${taken.error.message}`],
  );
  const mismatch = rows.flatMap((row) => (row.status === 'mismatch' ? [`mismatch: ${row.id} (${row.reason})`] : []));
  const unknown = rows.flatMap((row) => (row.status === 'unknown' ? [`unknown: ${row.id} (${row.reason})`] : []));
  const problems = [...wrong, ...mismatch, ...overlap, ...unchecked, ...unknown];
  if (problems.length === 0) {
    return check(
      checkIds.children,
      'ok',
      `${rows.length} ${plural(rows.length, 'child answers', 'children answer')}, all on layer ${needed}`,
    );
  }
  return check(checkIds.children, wrong.length + mismatch.length + overlap.length > 0 ? 'fail' : 'warn', problems.join('; '));
};

/** A block that is not as the layer needs it, and the command that fixes it. */
interface BlockProblem {
  readonly text: string;
  readonly remedy: string;
}

const UPGRADE_REMEDY = `Run "${commandText(commands.upgrade)}".`;

/** Only an open packet can be applied. `upgrade` replaces or closes any other packet, and it makes one when there is none. */
const packetRemedy = (name: string, openPackets: ReadonlySet<string>): string =>
  openPackets.has(name) ? openPacketRemedy(name) : UPGRADE_REMEDY;

/**
 * The remedy for an edited block. The safety block is a fixed rule: the owner replaces it, and the old text stays in a
 * backup file. The text of a setup block comes from its setup file, so `upgrade` puts the file text back by itself.
 */
const editedRemedy = (name: string, openPackets: ReadonlySet<string>): string => {
  if (name === blockNames.safety) {
    return `Run "${overwriteCommand(name)}" to replace the text. It keeps the old text in a backup file.`;
  }
  if (setupBlockNames.includes(name)) {
    return (
      `Move your edit to ${setupFileOf(name)}, then run "${commandText(commands.upgrade)}". ` +
      'It puts back the text of that file and keeps the old text in a backup file.'
    );
  }
  if (mergeBlockNames.includes(name)) return packetRemedy(name, openPackets);
  return `Move your edits to the setup folder, then run "${overwriteCommand(name)}" to replace the text.`;
};

/**
 * A block that needs attention. A block under an old name does not match the current layer.
 * An edited merge target with no pending update needs no action.
 */
const describeBlockProblem = (status: BlockStatus, recorded: ReadonlySet<string> | null, openPackets: ReadonlySet<string>): BlockProblem[] => {
  if (status.kind === 'edited' && planBlock(status, false).action === 'owner-text') return [];
  const name = status.template.name;
  const where = `${status.kind}, in ${status.file}`;
  const old = renamedFromOf(status);
  if (old !== undefined) {
    const replace = status.kind === 'edited' && !mergeBlockNames.includes(name);
    const remedy = replace ? `Run "${overwriteCommand(old)}" to replace it.` : packetRemedy(name, openPackets);
    return [{ text: `${old} (${where}): the layer of this ${roles.node} needs the block ${name}`, remedy }];
  }
  switch (status.kind) {
    case 'intact':
      return status.block.body === status.template.body
        ? []
        : [{ text: `${name} (out of date, in ${status.file})`, remedy: UPGRADE_REMEDY }];
    case 'edited':
      return [{ text: `${name} (${where})`, remedy: editedRemedy(name, openPackets) }];
    case 'missing': {
      // `upgrade` adds a setup block, and a block that the state never recorded when its file is there. It never adds the
      // safety block. A block that the state records was removed.
      const upgradeAdds = setupBlockNames.includes(name) || isAddedAsNewBlock(status, isBlockRecorded(recorded, name));
      return [{ text: `${name} (${where})`, remedy: upgradeAdds ? UPGRADE_REMEDY : `Run "${overwriteCommand(name)}" to add it.` }];
    }
    case 'malformed':
      return [{ text: `${name} (${where})`, remedy: `${malformedStep(status.unread, status.file)}, then run "${commandText(commands.upgrade)}".` }];
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
};

/**
 * A safety block that is edited, missing or malformed fails the check while the guard of the safety block is on. Any other block
 * problem is a warning. `recorded` holds the names that the node state records. With null, every block counts as recorded.
 * `openPackets` holds the names of the blocks whose packet `packet apply` can use now.
 */
export const checkBlocks = (
  statuses: readonly BlockStatus[],
  recorded: ReadonlySet<string> | null = null,
  guards: GuardValues = allOn,
  openPackets: ReadonlySet<string> = new Set(),
): CheckResult => {
  const problems = statuses.flatMap((status) => describeBlockProblem(status, recorded, openPackets));
  if (problems.length === 0) {
    const verdict = statuses.some(({ kind }) => kind === 'edited') ? 'need no update' : 'are intact';
    return check(checkIds.blocks, 'ok', `${statuses.length} managed blocks ${verdict}`);
  }
  return check(
    checkIds.blocks,
    statuses.some(isSafetyStop) && isGuardOn(guards, guardIds.safetyBlock) ? 'fail' : 'warn',
    `${problems.map((problem) => problem.text).join('; ')}. ${[...new Set(problems.map((problem) => problem.remedy))].join(' ')}`,
  );
};

/** The layer of the node sets its role. `CLAUDE.md` has the safety and context blocks on every layer. */
export const checkRoles = (state: DocState<FactoryConfig>): CheckResult => {
  if (state.kind !== 'valid') return notChecked(checkIds.roles, `${files.config} is not valid`);
  const { layer } = state.value.core.node;
  const role = state.value.entry.roles.nameForLayer(layer);
  return role === null
    ? check(checkIds.roles, 'warn', `layer ${layer} has no role template: ${files.claudeMd} holds the safety and context blocks`)
    : check(checkIds.roles, 'ok', `layer ${layer} has the ${role} role template`);
};

/** A config value that looks like a token fails the check. With the guard of secrets off, the check does not run. */
export const checkSecrets = (state: DocState<FactoryConfig>, guards: GuardValues = allOn): CheckResult => {
  if (state.kind === 'missing' || state.kind === 'unparsable' || state.kind === 'unsafe') {
    return notChecked(checkIds.secrets, `${fileOf(state)} does not parse`);
  }
  if (!isGuardOn(guards, guardIds.secrets)) return check(checkIds.secrets, 'ok', guardDoctorWords.notChecked(guardIds.secrets));
  const where = `${files.config} or ${files.localConfig}`;
  const paths = findTokenPaths(state.raw);
  return paths.length === 0
    ? check(checkIds.secrets, 'ok', `no value in ${where} looks like a token`)
    : check(
        checkIds.secrets,
        'fail',
        `${paths.join(', ')} in ${where} look${paths.length === 1 ? 's' : ''} like a token. Remove it.`,
      );
};

/**
 * An instruction file of an agent in the root or in a folder above it reaches every session of the factory. It is a
 * warning only, never a failure: the file is the choice of the person who owns that folder. While folder trust is off, the check
 * does not run.
 */
export const checkInstructionFiles = async (deps: Deps, home: string): Promise<CheckResult> => {
  if (!(await guardOn(deps, guardIds.folderTrust, home))) {
    return check(checkIds.instructionFiles, 'ok', guardDoctorWords.notChecked(guardIds.folderTrust));
  }
  const lines = instructionFileWarnings(await scanInstructionFiles(deps, home));
  return lines.length === 0
    ? check(checkIds.instructionFiles, 'ok', `no agent instruction file is in the ${places.folder} or above it`)
    : check(checkIds.instructionFiles, 'warn', lines.join(' '));
};

/** A failed check from an error of a command, with its remedy line. */
const failedFrom = (id: string, error: CliError): CheckResult =>
  check(id, 'fail', `${error.message}.${error.hint === undefined ? '' : ` ${error.hint}`}`);

/** The managed blocks on disk, the names that the node state records, and the modes that the block texts use. */
interface NodeBlocks {
  readonly statuses: readonly BlockStatus[];
  readonly recorded: ReadonlySet<string> | null;
  readonly modes: ApprovalModes;
}

const readNodeBlocks = async (deps: Deps, home: string, config: FactoryConfig, guards: GuardValues): Promise<CliResult<NodeBlocks>> => {
  const setup = await readSetupTexts(deps, layoutOf(home), commands.doctor);
  if (!setup.ok) return setup;
  const modes = await effectiveModes(deps, home, config);
  const input = blockInputOf(config, setup.value, modes, guards);
  const pending = { ...NO_PENDING_FILES, renames: [...blockRenamesOf(fileSteps), ...roleBlockRenames(input.recipe, input.layer)] };
  // A node state that is not valid gives no record, and every block then counts as recorded.
  const nodeState = await inspectState(deps, home);
  const recorded = nodeState.kind === 'valid' ? recordedBlockNames(nodeState.raw, pending.renames) : null;
  return ok({ statuses: await inspectBlocks(deps, home, blockTemplatesFor(input), pending), recorded, modes });
};

/**
 * The blocks come from the config of the node and from the setup texts, so a config that is not valid gives no block
 * list. A link in the paths that the check reads fails the check, and nothing is read through it. While the guard of file and
 * link safety is off, a link there does not fail the check; the setup texts keep their own link check.
 */
export const checkNodeBlocks = async (
  deps: Deps,
  home: string,
  state: DocState<FactoryConfig>,
  guards: GuardValues = allOn,
  openPackets?: ReadonlySet<string>,
): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.blocks, `${files.config} is not valid`);
  const plain = await requireNoRootLinks(deps, layoutOf(home), { allowLinks: !isGuardOn(guards, guardIds.fileLinkSafety) });
  if (!plain.ok) return failedFrom(checkIds.blocks, plain.error);
  const blocks = await readNodeBlocks(deps, home, state.value, guards);
  if (!blocks.ok) return failedFrom(checkIds.blocks, blocks.error);
  return checkBlocks(blocks.value.statuses, blocks.value.recorded, guards, openPackets);
};

/**
 * The inputs that `upgrade` would use for a packet now. Null when one of them has no proof: `upgrade` stops at the same faults, so
 * no packet can count as open. It stops at a link and at a prefix that differs from its record too.
 */
const currentInputsOf = async (
  deps: Deps, home: string, state: DocState<FactoryConfig>, guards: GuardReadState | null,
): Promise<CurrentInputs | null> => {
  if (state.kind !== 'valid' || guards === null || !requireConfirmedPrefix(state.value, guards).ok) return null;
  if (!(await requireNoRootLinks(deps, layoutOf(home))).ok) return null;
  const read = await readNodeBlocks(deps, home, state.value, guards.values);
  if (!read.ok) return null;
  const { statuses, recorded, modes } = read.value;
  const hash = inputHashOf(state.value, modes, guards);
  if (!hash.ok) return null;
  const blocks = statuses.map((status) => planBlock(status, false, isBlockRecorded(recorded, status.template.name), guards.values));
  return { blocks, hash: hash.value };
};

/**
 * The stored packets of the edited blocks, judged with the match of `upgrade` and of `packet apply`. Each packet is a warning, because
 * a person must act on it. The check reads nothing through a link of the state folder, and it writes nothing.
 */
export const checkPackets = async (
  deps: Deps, home: string, state: DocState<FactoryConfig>, guards: GuardReadState | null,
): Promise<CheckResult> => {
  const layout = layoutOf(home);
  const plain = await requireNoLinks(deps, home, [layout.stateDir]);
  if (!plain.ok) return notChecked(checkIds.packets, plain.error.message);
  const { packets, lines } = await readPacketStatus(deps, layout, () => currentInputsOf(deps, home, state, guards));
  if (lines.length === 0) return check(checkIds.packets, 'ok', 'no block has a packet');
  return { ...check(checkIds.packets, 'warn', lines.join(' ')), ...(packets.length === 0 ? {} : { packets }) };
};

const openPacketsOf = ({ packets = [] }: CheckResult): ReadonlySet<string> =>
  new Set(packets.filter(({ state }) => state === 'open').map(({ block }) => block));

/** A rendered file, the setup file that its text comes from, and the names of both for the output. */
interface RenderedPair {
  readonly rendered: string;
  readonly renderedName: string;
  readonly setup: string;
  readonly setupName: string;
}

const renderedPairs = (home: string): readonly RenderedPair[] => {
  const layout = layoutOf(home);
  return [
    {
      rendered: layout.claudeMd,
      renderedName: join(dirs.coordinator, files.claudeMd),
      setup: layout.setupCoordinatorFile,
      setupName: join(dirs.setup, files.setupCoordinator),
    },
    {
      rendered: layout.workerMd,
      renderedName: join(dirs.state, dirs.roles, files.worker),
      setup: layout.setupWorkerFile,
      setupName: join(dirs.setup, dirs.roles, files.worker),
    },
  ];
};

/** The lines of a rendered file that no block holds and that its setup file does not hold. Null when there is no file. */
const strayLinesOf = async (deps: Deps, home: string, pair: RenderedPair): Promise<CliResult<number | null>> => {
  const kind = await deps.fs.stat(pair.rendered);
  if (!kind.ok) return kind;
  if (kind.value !== 'file') return ok(null);
  const rendered = await deps.fs.readTextLimited(pair.rendered, maxFileBytes, 'fatal');
  if (!rendered.ok) return rendered;
  const blocks = parseBlocks(rendered.value);
  // A file with broken markers is the business of the blocks check.
  if (!blocks.ok) return ok(null);
  const setup = await readSetupFile(deps, layoutOf(home), pair.setup, commands.doctor);
  if (!setup.ok) return setup;
  const known = new Set((setup.value ?? '').split('\n').map((line) => line.trim()));
  return ok(linesOutsideBlocks(rendered.value, blocks.value).filter((line) => !known.has(line)).length);
};

/**
 * Only the setup folder travels. A line that a person wrote in `coordinator/CLAUDE.md` or in the worker file, outside the
 * managed blocks, stays on this machine, unless the setup file holds it too. This is a warning. It names the count and
 * the file, never the text. While the guard of file and link safety is off, a link in the paths of the folder does not fail it.
 */
export const checkSetupText = async (deps: Deps, home: string): Promise<CheckResult> => {
  const plain = await requireNoRootLinks(deps, layoutOf(home), { allowLinks: !(await guardOn(deps, guardIds.fileLinkSafety, home)) });
  if (!plain.ok) return failedFrom(checkIds.setupText, plain.error);
  const problems: string[] = [];
  const targets: string[] = [];
  for (const pair of renderedPairs(home)) {
    const stray = await strayLinesOf(deps, home, pair);
    if (!stray.ok) return notChecked(checkIds.setupText, stray.error.message);
    if (stray.value === null || stray.value === 0) continue;
    problems.push(`${pair.renderedName} holds ${stray.value} ${plural(stray.value, 'line', 'lines')} outside its blocks that ${pair.setupName} does not hold`);
    targets.push(pair.setupName);
  }
  return problems.length === 0
    ? check(checkIds.setupText, 'ok', 'no text outside the managed blocks stays on this machine')
    : check(
        checkIds.setupText,
        'warn',
        `${problems.join('; ')}. Only the setup folder travels. Move the text to ${targets.join(' or to ')}, then run "${commandText(commands.upgrade)}".`,
      );
};

/**
 * The finding for a work copy that a launch refuses, with its one remedy. It names each hook event that lacks the own hook, from
 * the same list that the launch check reads (`requireOwnHooks`), so the check and the launch agree. Null when its hook settings
 * hold the hook of every event.
 */
const hookGapOf = (record: WorkerRecord, settings: HookSettingsRead): string | null => {
  const words = roleText.doctor;
  const resume = commandText(resumeLine(record.id));
  if (settings.state === 'link') return `${words.linkGap(record.id, settings.part)} ${words.remedies.link(record.id, resume, settings.part)}`;
  const missing = settings.state === 'not-parsed' ? hookNames.events : settings.missing;
  if (missing.length === 0) return null;
  // No own hook at all: `upgrade` leaves such a work copy as it is, because its owner said no to the hook.
  const none = missing.length === hookNames.events.length;
  const { dismiss, create } = startOverCommands(record.id, record.project);
  return `${words.gap(record.id, missing)} ${none ? words.remedies.recreate(dismiss, create) : words.remedies.upgrade(resume)}`;
};

/** The finding for a work copy whose hook settings the check cannot read, with its one remedy. */
const unreadGapOf = (record: WorkerRecord, reason: string): string =>
  `${roleText.doctor.unreadGap(record.id, reason)} ${roleText.doctor.remedies.unread(record.id)}`;

/** What the role text adds to the line of the role delivery: the level, the words about the text, and the remedy lines. */
interface RolePart {
  readonly level: CheckLevel;
  readonly role: string;
  readonly remedy: readonly string[];
}

const refusedPart = (error: CliError): RolePart => ({ level: 'fail', role: error.message, remedy: error.hint === undefined ? [] : [error.hint] });

const rolePartOf = (read: CliResult<RoleRead>): RolePart => {
  if (!read.ok) return refusedPart(read.error);
  if (read.value.kind === 'ok') return { level: 'ok', role: roleText.doctor.size(read.value.chars), remedy: [] };
  return refusedPart(roleFaultRefusal(read.value.fault, { retry: commandText(commands.doctor) }).error);
};

/**
 * The path from the setup text of the workers to their sessions, in one line: the work copies whose hook settings hold the own hook
 * of every event that a launch needs, the size of the role text against its cap, and in words where the acceptance of the setup text
 * is kept. A zero count of workers is ok, and so is a layer with no worker file. A fault of the role text fails the check. A work copy
 * that lacks the own hook of any event warns, and names the events, with the same rule as the launch. A work copy whose hook settings
 * the check cannot read warns too: that fault never hides a fault of the role text. Each finding gives one remedy. The list of the
 * workers holds at most `workerRecord.maxEntries` records, so the loop is bounded. The check reads and writes nothing else, and it
 * reads no hook settings file that is a link.
 */
export const checkRoleDelivery = async (
  deps: Deps, home: string, state: DocState<FactoryConfig>, guards?: GuardValues,
): Promise<CheckResult> => {
  const id = checkIds.roleDelivery;
  if (state.kind !== 'valid') return notChecked(id, `${files.config} is not valid`);
  const config = state.value;
  if (workerFileTemplatesFor(config, null, guards ?? allOn).length === 0) return check(id, 'ok', roleText.doctor.noWorkerFile);
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return failedFrom(id, listed.error);
  const gaps: string[] = [];
  for (const record of listed.value.workers) {
    const settings = await readHookSettings(deps, home, workCopyOf(home, record.project, record.id));
    const gap = settings.ok ? hookGapOf(record, settings.value) : unreadGapOf(record, settings.error.message);
    if (gap !== null) gaps.push(gap);
  }
  const copies = listed.value.workers.length;
  const part = rolePartOf(await readRoleText(deps, { home, config, ...(guards === undefined ? {} : { guards }) }));
  const level = part.level === 'ok' && gaps.length > 0 ? 'warn' : part.level;
  const text = [`${roleText.doctor.hooks(copies - gaps.length, copies)}; ${part.role}.`, ...part.remedy, ...gaps, roleText.doctor.acceptance];
  return check(id, level, text.join(' '));
};

export const checkProxyEnv = (deps: Deps): CheckResult => {
  const value = deps.env[env.proxyBaseUrl];
  return value === undefined || value === ''
    ? check(checkIds.proxyEnv, 'ok', `${env.proxyBaseUrl} is not set in the shell`)
    : check(checkIds.proxyEnv, 'warn', `${env.proxyBaseUrl} is set in the shell. ${program} clears it at launch.`);
};

/** The note for a proxy host that is not loopback. It names no part of the URL: the label holds the host. */
const REMOTE_PROXY_HOST = 'The host is not 127.0.0.1, ::1 or localhost. This host receives the API traffic of the sessions.';
const REMOTE_PROXY_FIX = `Use only a proxy that you control, or set ${keys.session.proxy} to ${values.noProxy} for the session.`;

/**
 * One health request for each proxy in use. The home passed the registration check of the lookup, so its config
 * counts as chosen by the user, whatever way the lookup found it. A proxy in use whose host is not loopback is a
 * warning at least: a proxy that answers is never ok then, and a proxy that is down keeps its level. While the proxy
 * guard is off, a launch sends no health request and uses the named proxy for each `on_fail` value, so a proxy that is
 * down is a warning that says so.
 */
export const checkProxies = async (
  deps: Deps,
  state: DocState<FactoryConfig>,
  guards: GuardValues = allOn,
  healthOf: typeof checkProxyHealth = checkProxyHealth,
): Promise<readonly CheckResult[]> => {
  if (state.kind !== 'valid') return [notChecked(checkIds.proxy, `${files.config} is not valid`)];
  const { core } = state.value;
  const inUse = new Set([core.session.proxy, ...Object.values(core.workers).map((worker) => worker.proxy)]);
  inUse.delete(values.noProxy);
  const used = core.proxies.filter((proxy) => inUse.has(proxy.id));
  if (used.length === 0) return [check(checkIds.proxy, 'ok', 'no proxy is in use')];

  return Promise.all(
    used.map(async (proxy): Promise<CheckResult> => {
      const id = `${checkIds.proxy}:${proxy.id}`;
      const health = await healthOf(deps, proxy);
      const remote = !isLoopbackProxy(proxy.base_url);
      if (health.up) {
        return remote
          ? check(id, 'warn', `${health.label} answers. ${REMOTE_PROXY_HOST} ${REMOTE_PROXY_FIX}`)
          : check(id, 'ok', `${health.label} answers`);
      }
      // The fix of a proxy that is down already names proxy none, so the host note adds no second fix.
      const fix = `Start the proxy, or set ${keys.session.proxy} to ${values.noProxy} for the session.`;
      const hostNote = remote ? ` ${REMOTE_PROXY_HOST}` : '';
      if (!isGuardOn(guards, guardIds.proxy)) return check(id, 'warn', `${health.label} does not answer. ${guardDoctorWords.proxyOff} ${fix}${hostNote}`);
      if (proxy.on_fail === values.onFail[1]) {
        const note = remote ? ` ${REMOTE_PROXY_HOST} ${REMOTE_PROXY_FIX}` : '';
        return check(id, 'warn', `${health.label} does not answer. ${keys.proxy.onFail} is ${proxy.on_fail}: sessions start without it.${note}`);
      }
      return check(id, 'fail', `${health.label} does not answer. ${fix}${hostNote}`);
    }),
  );
};

/** The problem of the tmux that is on PATH, or null: its version is not known, or it is older than the start command needs. */
const tmuxProblem = async (deps: Deps): Promise<string | null> => {
  const version = await tmuxVersionOf(deps);
  if (version === null) return `cannot read the version of ${toolNames.tmux}`;
  if (isTmuxNewEnough(version)) return null;
  const needed = `${MIN_TMUX.major}.${MIN_TMUX.minor}`;
  return `${toolNames.tmux} ${version.major}.${version.minor} is older than ${needed} (the ${START_COMMAND} needs ${needed} or newer)`;
};

export const checkTools = async (deps: Deps): Promise<CheckResult> => {
  const major = Number(/^v?(\d+)/.exec(deps.platform.nodeVersion)?.[1] ?? '0');
  if (major < MIN_NODE_MAJOR) {
    return check(checkIds.tools, 'fail', `Node.js ${MIN_NODE_MAJOR} or newer is needed, and this is Node.js ${major}`);
  }
  const missing: string[] = [];
  let tmuxFound = false;
  let gitFound = false;
  for (const tool of TOOLS) {
    if (!(await onPath(deps, tool.name))) missing.push(`${tool.name} (${tool.neededFor})`);
    else if (tool.name === toolNames.tmux) tmuxFound = true;
    else if (tool.name === toolNames.git) gitFound = true;
  }
  const problems = missing.length === 0 ? [] : [`missing: ${missing.join(', ')}`];
  const oldTmux = tmuxFound ? await tmuxProblem(deps) : null;
  if (oldTmux !== null) problems.push(oldTmux);
  // The state steps need git 2.26: a git that is older, or whose version is not read, is a failure and not a warning.
  const oldGit = gitFound ? await gitVersionProblem(deps) : null;
  if (oldGit !== null) problems.push(oldGit);
  if (problems.length === 0) return check(checkIds.tools, 'ok', `Node.js ${major}, git, tmux, gh and claude are available`);
  return check(checkIds.tools, oldGit === null ? 'warn' : 'fail', problems.join('; '));
};

/**
 * The version of the agent program of the config. A version below `MIN_AGENT_VERSION`, and an output that is no version, are
 * warnings. The agent program comes from the config, so a config that is not valid gives no check, and a program that is not
 * on PATH is named once by the tools check.
 */
export const checkAgentVersion = async (deps: Deps, state: DocState<FactoryConfig>): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.agentVersion, `${files.config} is not valid`);
  return checkAgentProgram(deps, state.value.core.session.agent);
};

const checkAgentProgram = async (deps: Deps, agent: string): Promise<CheckResult> => {
  if (!(await onPath(deps, agent))) return notChecked(checkIds.agentVersion, `${agent} is missing`);
  const version = await agentVersionOf(deps, agent);
  if (version === null) return check(checkIds.agentVersion, 'warn', `cannot read the version of ${agent}`);
  const shown = `${version.major}.${version.minor}.${version.patch}`;
  if (isAgentNewEnough(version)) return check(checkIds.agentVersion, 'ok', `${agent} ${shown} is new enough`);
  const needed = `${MIN_AGENT_VERSION.major}.${MIN_AGENT_VERSION.minor}.${MIN_AGENT_VERSION.patch}`;
  return check(
    checkIds.agentVersion,
    'warn',
    `${agent} ${shown} is older than ${needed} (the messages between sessions need ${needed} or newer)`,
  );
};

export const checkStateRepo = async (deps: Deps, home: string): Promise<CheckResult> => {
  const stateDir = layoutOf(home).stateDir;
  const repo = await deps.fs.stat(join(stateDir, '.git'));
  if (!repo.ok || repo.value === null) {
    return check(checkIds.stateRepo, 'fail', `${dirs.state} is not a git repository`);
  }
  if (!(await onPath(deps, 'git'))) {
    return check(checkIds.stateRepo, 'warn', 'git is missing: the repository cannot be checked');
  }
  const accepted = await requireGitAccepts(deps, stateDir);
  if (!accepted.ok) return check(checkIds.stateRepo, 'warn', accepted.error.message);
  const problems: string[] = [];
  if (!(await hasCommit(deps, stateDir))) problems.push('no commit yet');
  if (!(await hasStateIdentity(deps, stateDir))) problems.push('no git identity (set user.name and user.email)');
  return problems.length === 0
    ? check(checkIds.stateRepo, 'ok', `${dirs.state} is a git repository with a commit`)
    : check(checkIds.stateRepo, 'warn', `${dirs.state}: ${problems.join('; ')}`);
};

/**
 * The delete guard of the state repo. An off guard is a warning with the remedy, never a failure: a factory with the guard off keeps
 * working, and only the commands that change the board refuse. The state-repo check names a folder that is no repo, and a missing git.
 * With the delete guard of the node off, the line says that the check did not run, at the ok level.
 */
export const checkStateGuard = async (deps: Deps, home: string): Promise<CheckResult> => {
  const stateDir = layoutOf(home).stateDir;
  const repo = await deps.fs.stat(join(stateDir, GIT_ENTRY));
  if (!repo.ok || repo.value === null) return notChecked(checkIds.stateGuard, `${dirs.state} is not a git repository`);
  if (!(await onPath(deps, 'git'))) return notChecked(checkIds.stateGuard, 'git is missing');
  if (!(await guardOn(deps, guardIds.deleteGuard, home))) return check(checkIds.stateGuard, 'ok', guardDoctorWords.notChecked(guardIds.deleteGuard));
  const warning = await guardWarning(deps, stateDir);
  return warning === null
    ? check(checkIds.stateGuard, 'ok', `the delete guard of ${dirs.state} is on`)
    : check(checkIds.stateGuard, 'warn', warning);
};

/**
 * The size of the board, the waiting file and the decision log against the read cap. A file that reaches `boardWarnPercent` of
 * `maxFileBytes` is a warning that names it: a command refuses to read a file above the cap, and a write that would make one is
 * refused. A file that is not there is no fault. The check is a warning at most, and it writes nothing.
 */
export const checkBoardSize = async (deps: Deps, home: string): Promise<CheckResult> => {
  const stateDir = layoutOf(home).stateDir;
  const near: string[] = [];
  for (const name of [files.board, files.waiting, files.decisionLog]) {
    const info = await deps.fs.statInfo(join(stateDir, name));
    if (!info.ok) return notChecked(checkIds.boardSize, `${dirs.state}/${name}: ${info.error.message}`);
    if (info.value === null || info.value.size * 100 < maxFileBytes * boardWarnPercent) continue;
    const percent = Math.floor((info.value.size * 100) / maxFileBytes);
    near.push(`${dirs.state}/${name} is ${info.value.size} bytes (${percent} percent of the cap)`);
  }
  return near.length === 0
    ? check(checkIds.boardSize, 'ok', `the board files are below ${boardWarnPercent} percent of the cap of ${maxFileBytes} bytes`)
    : check(checkIds.boardSize, 'warn', `${near.join('; ')}. A file above ${maxFileBytes} bytes cannot be read.`);
};

interface DocFolderReport {
  readonly result: CheckResult;
  readonly paths: readonly string[];
}

const storedDocTexts = (board: BoardDoc): ReadonlySet<string> => {
  const texts = new Set<string>();
  for (const { record } of board.items) {
    const stored = record[boardKeys.docs];
    if (!Array.isArray(stored)) continue;
    for (const text of stored) if (typeof text === 'string') texts.add(text);
  }
  return texts;
};

/** Check names and links, not file contents. Keep the paths and the stored text out of the report in JSON. */
const storedDocFaults = async (
  deps: Deps, home: string, board: BoardDoc, roots: ReadonlyMap<string, string | null>,
): Promise<ReadonlyMap<string, CheckResult>> => {
  const faults = new Map<string, CheckResult>();
  const id = checkIds.docFolders;
  for (const text of storedDocTexts(board)) {
    const name = folderNameOf(text);
    if (name === undefined || faults.has(name)) continue;
    const root = roots.get(name);
    if (root === null) continue;
    const entry = docEntryOf(text);
    if (!entry.ok || entry.value.kind !== 'folder') {
      if (root !== undefined) faults.set(name, check(id, 'fail', `folder ${name} has a refused doc path`));
      continue;
    }
    const legacy = await factoryDocExists(deps, home, text);
    if (root === undefined) {
      if (!legacy.ok || !legacy.value) faults.set(name, check(id, 'warn', `folder ${name} is not set here`));
    } else if (!legacy.ok) faults.set(name, check(id, 'fail', `the file name for folder ${name} cannot be checked`));
    else if (legacy.value) faults.set(name, check(id, 'fail', `a doc entry for folder ${name} is not clear`));
    else {
      const linked = await requireNoLinks(deps, root, [join(root, entry.value.path)], docFolderLinkRemedy(commandLines.itemDoc));
      if (!linked.ok) faults.set(name, check(id, 'fail', `folder ${name} has a refused doc path`));
    }
  }
  return faults;
};

/** Check declared folders and names used by the board. Do not open any doc. */
export const checkDocFolders = async (deps: Deps, home: string, config: DocState<FactoryConfig>): Promise<DocFolderReport | null> => {
  if (config.kind !== 'valid') return null;
  const id = checkIds.docFolders;
  const paths: string[] = [];
  const notes: CheckResult[] = [];
  const roots = new Map<string, string | null>();
  for (const [name, path] of Object.entries(config.value.core.doc_folders ?? {})) {
    const checked = await docFolderOf(deps, home, name, path);
    roots.set(name, null);
    if (!checked.ok) {
      notes.push(check(id, 'fail', checked.error.message));
      // This lookup is for display only. The refused path does not enter the map of usable roots.
      const real = await deps.fs.realpath(path);
      const detail = real.ok && real.value !== path ? ` (real path: ${visibleLine(real.value)})` : '';
      paths.push(`${name}: ${visibleLine(path)}${detail}`);
    } else if (checked.value.kind === 'missing') {
      notes.push(check(id, 'warn', `folder ${name} is missing`));
      paths.push(`${name}: ${visibleLine(path)}`);
    } else {
      const { real } = checked.value;
      roots.set(name, real);
      paths.push(`${name}: ${visibleLine(real)}`);
    }
  }
  const board = await readBoard(deps, layoutOf(home), queueKeyOf(config.value.entry));
  if (board.ok) {
    const faults = await storedDocFaults(deps, home, board.value, roots);
    for (const [name, root] of roots) {
      if (root !== null && !faults.has(name)) notes.push(check(id, 'ok', `folder ${name} is ready`));
    }
    for (const fault of faults.values()) notes.push(fault);
  } else if (roots.size > 0) notes.push(check(id, 'warn', 'cannot check the doc entries of the board'));
  if (notes.length === 0) return null;
  const worst = notes.find((note) => note.level === 'fail') ?? notes.find((note) => note.level === 'warn');
  return { result: check(id, worst?.level ?? 'ok', notes.map((note) => note.text).join('; ')), paths };
};

/** The entries of a lessons text: the lines that start with the mark of an entry. */
const lessonEntries = (text: string): number => text.split('\n').filter((line) => line.startsWith(lessonLimits.entryMark)).length;

/**
 * The lessons file of the coordinator against its limits. A missing file is no fault: there are no lessons yet. Any other file that
 * the check cannot show to be good is a failure with a short remedy: a link or another kind of path, a file above
 * `lessonLimits.maxBytes` bytes, more than `lessonLimits.maxEntries` entries, and a file that the check cannot look at or read.
 * Only the coordinator writes the file, and the check never changes it. No code enforces that single writer: the role text states it.
 */
export const checkLessons = async (deps: Deps, home: string): Promise<CheckResult> => {
  const name = `${dirs.state}/${files.lessons}`;
  const path = join(layoutOf(home).stateDir, files.lessons);
  const failed = (text: string): CheckResult => check(checkIds.lessons, 'fail', text);
  const info = await deps.fs.lstatInfo(path);
  if (!info.ok) return failed(`${name} cannot be checked: ${info.error.message}. Check the file.`);
  if (info.value === null) return check(checkIds.lessons, 'ok', 'there is no lessons file yet');
  if (info.value.kind === 'link') return failed(`${name} is a link. Replace it with a plain file.`);
  if (info.value.kind !== 'file') return failed(`${name} is not a plain file. Replace it with a plain file.`);
  if (info.value.size > lessonLimits.maxBytes) {
    return failed(`${name} is ${info.value.size} bytes, more than ${lessonLimits.maxBytes} bytes. Remove old entries.`);
  }
  const text = await deps.fs.readTextLimited(path, lessonLimits.maxBytes);
  if (!text.ok) return failed(`${name} cannot be read: ${text.error.message}`);
  const entries = lessonEntries(text.value);
  if (entries > lessonLimits.maxEntries) {
    return failed(`${name} holds ${entries} entries, more than ${lessonLimits.maxEntries}. Remove old entries.`);
  }
  return check(
    checkIds.lessons,
    'ok',
    `${name} holds ${entries} entries (at most ${lessonLimits.maxEntries}) and ${info.value.size} bytes (at most ${lessonLimits.maxBytes})`,
  );
};

export const checkProjects = async (
  deps: Deps,
  home: string,
  state: DocState<FactoryConfig>,
): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.projects, `${files.config} is not valid`);
  const projects = state.value.recipe.projects;
  const bad: string[] = [];
  for (const project of projects) {
    if (!(await isWorkTreeRoot(deps, resolve(home, project.path)))) bad.push(`${project.id} (${project.path})`);
  }
  if (projects.length === 0) return check(checkIds.projects, 'ok', 'no project is configured');
  return bad.length === 0
    ? check(checkIds.projects, 'ok', `${projects.length} project paths are git work trees`)
    : check(checkIds.projects, 'fail', `not a git work tree: ${bad.join(', ')}`);
};

/**
 * A project with no URL that a host serves works on this machine, but the factory can not be shared with its repo.
 * This is a warning for each such project, never an error. The fix names the local source when the local file has one.
 */
export const checkProjectUrls = (state: DocState<FactoryConfig>): readonly CheckResult[] => {
  if (state.kind !== 'valid') return [notChecked(checkIds.projectUrls, `${files.config} is not valid`)];
  const { projects } = state.value.recipe;
  const sources = new Map(Object.entries(state.value.core.sources).map(([path, source]) => [folderKey(path), source]));
  const warnings = projects.flatMap((project) => {
    const reason = unsharedReasonOf(project);
    const text = reason === null ? null : unsharedWarning(project.id, reason, sources.get(folderKey(project.path)));
    return text === null ? [] : [check(`${checkIds.projectUrls}:${project.id}`, 'warn', text)];
  });
  if (warnings.length > 0) return warnings;
  const count = projects.length;
  const text =
    count === 0
      ? 'no project is configured'
      : `${count} ${plural(count, 'project has a URL', 'projects have a URL')} that can be shared`;
  return [check(checkIds.projectUrls, 'ok', text)];
};

/** One guard diagnosis uses the same state as the block and role checks. The worst fault sets its level. */
const checkGuards = async (
  deps: Deps, home: string, config: DocState<FactoryConfig>, state: GuardReadState | null,
): Promise<CheckResult> => {
  const id = checkIds.guards;
  if (config.kind !== 'valid' || state === null) return notChecked(id, `${files.config} is not valid`);
  const definitions = guardsFor(config.value.entry);
  const off = definitions.filter((guard) => state.values[guard.id] === 'off');
  const parts = [guardStartWords.off(off.length), guardStartWords.harm(off.filter((guard) => guard.harm).length),
    ...state.loosened.filter((part) => !definitions.some((guard) => guard.id === part))];
  const warnings: string[] = [];
  const failures: string[] = [];
  if (isRecord(config.raw) && !Object.hasOwn(config.raw, guardKeys.local)) parts.push(guardDoctorWords.noKey);
  const settable = definitions.filter((guard) => !guard.fixed);
  const unmatched = new Set(state.unmatched);
  if (unmatched.size > 0 && settable.every(({ id }) => unmatched.has(id) && config.value.core.guards[id] === 'off')) {
    const note = guardStartWords.unmatchedOff(unmatched.size);
    warnings.push(state.fault === null && state.proof === null ? `${note} ${guardStartWords.confirmOff}` : note);
  } else {
    for (const guard of unmatched) warnings.push(`${guardStartWords.unmatched(guard)}: run "${commandText(commandLines.guardSet)} ${guard} on"`);
  }
  warnings.push(...fixedGuardKeyWarnings(config.value));
  const path = guardStorePathOf(deps, home).path ?? files.guardRecords;
  if (state.recordCount !== null) {
    parts.push(guardDoctorWords.recordCount(state.recordCount));
    if (state.recordCount >= guardRecords.warnRecords) {
      const full = state.recordCount >= guardRecords.maxRecords;
      const notice = full ? guardDoctorWords.atCap : guardDoctorWords.nearCap;
      (full ? failures : warnings).push(`${notice} ${path}: ${guardRecordWords.unreadableRemedy}`);
    }
  }
  if (state.proof !== null) warnings.push(state.proof);
  if (state.fault !== null) {
    failures.push(`${path}: ${state.fault}${state.remedy === null ? '' : `; ${state.remedy}`}`);
  } else if (state.prefix === null) {
    warnings.push(`${guardStartWords.noPrefixRecord}; run "${commandText(commandLines.guardConfirm)}"`);
  } else if (state.prefix.hash !== sha256Hex(config.value.core.owner.prefix)) {
    failures.push(`${guardStartWords.prefixMismatch}; run "${commandText(commandLines.guardConfirm)}"`);
  }
  const listed = await listWorkerRecords(deps, home);
  const folders = [layoutOf(home).coordinatorDir, ...(listed.ok ? listed.value.workers.map((record) => workCopyOf(home, record.project, record.id)) : [])];
  const skipped = new Set<string>();
  let missing = false;
  for (const folder of folders) {
    const settings = await readHookSettings(deps, home, folder);
    if (!settings.ok || settings.value.state !== 'plain') missing = true;
    else {
      missing ||= settings.value.missingDeny.length > 0;
      for (const path of settings.value.skipped) skipped.add(path);
    }
  }
  if (missing) warnings.push(`${guardDenyWords.missing} ${guardDenyWords.remedy}`);
  for (const path of skipped) warnings.push(`no exact Edit rule for ${path}`);
  let level: CheckLevel = 'ok';
  if (warnings.length > 0) level = 'warn';
  if (failures.length > 0) level = 'fail';
  return { id, level, text: [...parts, ...warnings, ...failures].join('; '),
    since: Object.fromEntries(off.map((guard) => [guard.id, state.since[guard.id] ?? null])) };
};

interface CheckRun {
  readonly results: readonly CheckResult[];
  readonly docFolderPaths: readonly string[];

  readonly localMissing: boolean;
  /** True when the local file is a link, of another account, or open to write: a security stop. */
  readonly localUnsafe: boolean;
}

/**
 * A failed root check sends no proxy health request: the proxy line says why. The root checks run first, because a
 * request to a proxy is a step toward a launch that the failure forbids.
 */
const skippedProxyCheck = (): CheckResult =>
  notChecked(checkIds.proxy, `a check of the ${places.folder} failed, so no health check went to a proxy`);

type ProxyTarget = Parameters<typeof checkProxyHealth>[1];
const healthKey = (proxy: ProxyTarget): string => {
  const url = parseProxyUrl(proxy.base_url);
  return url.ok ? healthUrl(url.value, proxy.health) : proxy.id;
};
const levelRank: Readonly<Record<CheckLevel, number>> = { ok: 0, warn: 1, fail: 2 };

/** Keep the probe separate from its policy. A proxy id and its policy can differ from one node to another. */
const machineChecks = (deps: Deps) => {
  let index: Promise<CheckResult> | undefined;
  let tools: Promise<CheckResult> | undefined;
  const indexOf = () => (index ??= checkIndex(deps));
  const toolsOf = () => (tools ??= checkTools(deps));
  const proxyEnv = checkProxyEnv(deps);
  const agents = new Map<string, Promise<CheckResult>>();
  const health = new Map<string, ReturnType<typeof checkProxyHealth>>();
  const proxies = new Map<string, CheckResult>();
  let noProxy: CheckResult | undefined;
  return {
    index: indexOf,
    tools: toolsOf,
    proxyEnv,
    agent: (config: DocState<FactoryConfig>) => {
      if (config.kind !== 'valid') return checkAgentVersion(deps, config);
      const name = config.value.core.session.agent;
      const prior = agents.get(name);
      if (prior !== undefined) return prior;
      const pending = checkAgentProgram(deps, name);
      agents.set(name, pending);
      return pending;
    },
    health: async (_nodeDeps: Deps, proxy: ProxyTarget) => {
      const key = healthKey(proxy);
      let pending = health.get(key);
      if (pending === undefined) {
        pending = checkProxyHealth(deps, proxy);
        health.set(key, pending);
      }
      const answer = await pending;
      const url = parseProxyUrl(proxy.base_url);
      return { ...answer, label: url.ok ? proxyLabel(proxy.id, url.value) : proxy.id };
    },
    recordProxies: ({ core }: FactoryConfig, checks: readonly CheckResult[]) => {
      const used = new Map(core.proxies.map((proxy) => [`${checkIds.proxy}:${proxy.id}`, proxy]));
      for (const result of checks) {
        if (result.id === checkIds.proxy) {
          if (noProxy === undefined || levelRank[noProxy.level] < levelRank[result.level]) noProxy = result;
          continue;
        }
        const proxy = used.get(result.id);
        if (proxy === undefined) continue;
        const key = healthKey(proxy);
        const prior = proxies.get(key);
        if (prior === undefined || levelRank[prior.level] < levelRank[result.level]) proxies.set(key, result);
      }
    },
    report: async (): Promise<readonly CheckResult[]> => {
      const [indexCheck, toolsCheck, agentChecks] = await Promise.all([indexOf(), toolsOf(), Promise.all(agents.values())]);
      const proxyChecks = proxies.size === 0 && noProxy !== undefined ? [noProxy] : proxies.values();
      return [indexCheck, proxyEnv, ...proxyChecks, toolsCheck, ...agentChecks];
    },
  };
};

type MachineChecks = ReturnType<typeof machineChecks>;

const runChecks = async (
  base: Deps, home: string, registry: RecipeRegistry, config: DocState<FactoryConfig>,
  tree?: { readonly machine: MachineChecks; readonly ping: Transport['ping'] },
): Promise<CheckRun> => {
  const machine = tree?.machine;
  const read = config.kind === 'valid' ? await guardReadOf(base, home, config.value, 'always') : null;
  const guards = read?.state ?? null;
  // Every check acts on the guard values that the report shows: one read gives both. A config that does not load keeps every guard on.
  const deps = read?.deps ?? withGuards(base, allGuardsOn);
  const state = await inspectState(deps, home);
  const rootScan = await scanRoot(deps, home, config.kind === 'valid' ? config.value : null);
  const packets = await checkPackets(deps, home, config, guards);
  const [
    root,
    tempFolder,
    index,
    nodeId,
    blocks,
    setupText,
    roleDelivery,
    idleCompaction,
    children,
    instructionFileCheck,
    proxies,
    tools,
    agentVersion,
    stateRepo,
    stateGuard,
    boardSize,
    docFolders,

    lessons,
    projects,
    localFile,
  ] = await Promise.all([
    checkRoot(deps, home),
    checkTempFolders(deps, home),
    machine?.index() ?? checkIndex(deps),
    checkNodeId(deps, home, config, tree !== undefined),
    checkNodeBlocks(deps, home, config, guards?.values, openPacketsOf(packets)),
    checkSetupText(deps, home),
    checkRoleDelivery(deps, home, config, guards?.values),
    checkIdleCompaction(deps, home, config),
    checkChildLinks(deps, home, config, tree?.ping ?? fileTransport(deps, registry).ping),
    checkInstructionFiles(deps, home),
    hasRootFailure(rootScan) ? Promise.resolve([skippedProxyCheck()]) : checkProxies(deps, config, guards?.values, machine?.health),
    machine?.tools() ?? checkTools(deps),
    machine?.agent(config) ?? checkAgentVersion(deps, config),
    checkStateRepo(deps, home),
    checkStateGuard(deps, home),
    checkBoardSize(deps, home),
    checkDocFolders(deps, home, config),

    checkLessons(deps, home),
    checkProjects(deps, home, config),
    checkLocalFile(deps, home),
  ]);
  const results = [
    checkConfig(config),
    await checkGuards(deps, home, config, guards),
    checkConfigVersion(config),
    localFile,
    checkState(state),
    root,
    tempFolder,
    index,
    nodeId,
    blocks,
    packets,
    setupText,
    roleDelivery,
    checkRoles(config),
    checkTracker(config),
    idleCompaction,
    children,
    checkSecrets(config, guards?.values),
    ...rootCheckResults(rootScan),
    instructionFileCheck,
    machine?.proxyEnv ?? checkProxyEnv(deps),
    ...proxies,
    tools,
    agentVersion,
    stateRepo,
    stateGuard,
    boardSize,
    ...(docFolders === null ? [] : [docFolders.result]),
    lessons,
    projects,
    ...checkProjectUrls(config),
  ];
  return {
    results,
    docFolderPaths: docFolders?.paths ?? [],

    localMissing: isLocalFileMissing(config),
    localUnsafe: config.kind === 'unsafe' && config.file === files.localConfig,
  };
};

const count = (results: readonly CheckResult[], level: CheckLevel): number =>
  results.filter((result) => result.level === level).length;

const doctorJson = (home: string, checks: readonly CheckResult[]) => {
  const summary = { ok: count(checks, 'ok'), warn: count(checks, 'warn'), fail: count(checks, 'fail') };
  return { schema: schemaIds.doctor, home, ok: summary.fail === 0, summary, checks };
};

const findDoctorHome = (deps: Deps, home: string | undefined, registry: RecipeRegistry, options: LocateOptions) =>
  locateHomeFolder(deps, home, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry), commands.doctor, options);

const isProxyCheck = ({ id }: CheckResult): boolean => id === checkIds.proxy || id.startsWith(`${checkIds.proxy}:`);
const CHILD_LOCATION = { tree: true, checkedRealHome: true } as const;

/** Run the checks of a registered node with its own guard read and the machine probes of this run. */
const doctorNode = async (
  base: Deps, target: TreeTarget, registry: RecipeRegistry, machine: MachineChecks,
  config: Extract<DocState<FactoryConfig>, { kind: 'valid' }>, ping: Transport['ping'],
): Promise<TreeNodeResult<ReturnType<typeof doctorJson>>> => {
  const { home } = target;
  const deps = withGuards(base, guardSourceFor(base, home, registry, commands.doctor, CHILD_LOCATION));
  const { results } = await runChecks(deps, home, registry, config, { machine, ping });
  const proxyChecks = results.filter(isProxyCheck);
  machine.recordProxies(config.value, proxyChecks);
  const result = doctorJson(home, results.filter((check) => !isProxyCheck(check) && !doctorMachineCheckIds.has(check.id)));
  const checks = [...result.checks, ...proxyChecks];
  let state: 'ok' | 'warn' | 'fail' = actionTreeStates.ok;
  if (checks.some((check) => check.level === 'warn')) state = actionTreeStates.warn;
  if (checks.some((check) => check.level === 'fail')) state = actionTreeStates.fail;
  const { summary } = result;
  // A child check can fail because of the child. Let the walk give that child its own row.
  const ownFailure = checks.some((check) => check.id !== checkIds.children && check.level === 'fail');
  const { node, children } = config.value.core;
  return {
    node,
    children: ownFailure && children.length > 0 ? null : children,
    state,
    exitCode: state === actionTreeStates.fail ? exitCodeOf.failure : 0,
    result,
    counts: `${summary.ok} ok, ${summary.warn} warn, ${summary.fail} fail`,
    lines: result.checks.flatMap(({ id, level, text }) => level === 'ok' ? [] : [{ level, text: `${id}  ${text}` }]),
  };
};

/** The child probe and the walk share one path resolution for each link. */
const treeProbes = (deps: Deps, rootHome: string, registry: RecipeRegistry) => {
  const targets = new WeakMap<LinkConfig, Promise<Result<string, TreeFault>>>();
  const trust = (link: LinkConfig): Promise<Result<string, TreeFault>> => {
    const prior = targets.get(link);
    if (prior !== undefined) return prior;
    const pending = trustTreeTarget(deps, link, rootHome)
      .catch(() => err({ reason: treeReasons.unexpectedFailure, exitCode: exitCodeOf.failure }));
    targets.set(link, pending);
    return pending;
  };
  const pingFor = (children: readonly LinkConfig[]): Transport['ping'] => {
    const links = new Map(children.map((link) => [link.address, link]));
    return async (address) => {
      const link = links.get(address);
      if (link === undefined) return { kind: 'unknown', reason: treeReasons.addressInvalid };
      const trusted = await trust(link);
      if (!trusted.ok) return { kind: 'unknown', reason: trusted.error.reason };
      try {
        const answer = await pingFileHome(deps, trusted.value, registry);
        return answer.kind === 'known' ? answer : { kind: 'unknown', reason: treeReasons.configInvalid };
      } catch {
        return { kind: 'unknown', reason: treeReasons.unexpectedFailure };
      }
    };
  };
  return { trust, pingFor };
};

const runTreeDoctor = async (base: Deps, rootHome: string, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const deps = withoutTreePrompt(base);
  const rootConfig = await inspectConfig(deps, rootHome, registry).catch(() => null);
  const rootCore = rootConfig?.kind === 'valid' ? rootConfig.value.core : null;
  const machine = machineChecks(deps);
  const { trust, pingFor } = treeProbes(deps, rootHome, registry);
  return ok(await runActionTree(deps, {
    schema: schemaIds.doctorTree,
    root: { home: rootHome, node: rootCore?.node ?? null },
    trust,
    machine: machine.report,
    run: async (target) => {
      const { home: targetHome, lister } = target;
      let config = rootConfig;
      if (lister !== null) {
        const located = await findDoctorHome(deps, targetHome, registry, CHILD_LOCATION);
        if (!located.ok) return err(registrationFault(located.error));
        config = await inspectConfig(deps, targetHome, registry);
      }
      if (config === null) return err({ reason: treeReasons.unexpectedFailure, exitCode: exitCodeOf.failure });
      if (config.kind !== 'valid') return err(treeConfigFault(config));
      if (lister !== null && rootCore !== null) {
        const agreement = await agreeWithLister(deps, config.value.core, lister, rootCore);
        if (!agreement.ok) return agreement;
      }
      return ok(await doctorNode(deps, target, registry, machine, config, pingFor(config.value.core.children)));
    },
  }));
};

export const runDoctor = async (
  deps: Deps,
  options: DoctorOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const location = options.tree === true ? { tree: true } : {};
  const located = await findDoctorHome(deps, options.home, registry, location);
  if (!located.ok) return located;
  const home = located.value.home;

  if (options.tree === true) return runTreeDoctor(deps, home, registry);

  const config = await inspectConfig(deps, home, registry);
  const { results, docFolderPaths, localMissing, localUnsafe } = await runChecks(deps, home, registry, config);
  const json = doctorJson(home, results);
  const { summary } = json;
  const width = Math.max(...results.map((result) => result.id.length));
  const lines: OutLine[] = [
    { level: 'text', text: `Config: ${layoutOf(home).configFile}` },
    ...results.map((result) => ({ level: result.level, text: `${result.id.padEnd(width)}  ${result.text}` })),
    ...docFolderPaths.map((text) => ({ level: 'text' as const, text })),

    {
      level: 'text',
      text: `${summary.ok} ok, ${summary.warn} warnings, ${summary.fail} failures`,
    },
  ];
  return ok({
    lines,
    json,
    warnings: [],
    failed: summary.fail > 0,
    // The check names `init`: the person has to run it, so this is a usage problem and not a failed check of a good setup.
    ...(localMissing ? { exitCode: exitCodeOf.usage } : {}),
    // A local file that others can write, that another account owns, or that is a link breaks the security rule.
    ...(localUnsafe && !localMissing ? { exitCode: exitCodeOf.safety } : {}),
  });
};
