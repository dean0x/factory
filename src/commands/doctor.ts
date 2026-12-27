import { join, resolve } from 'node:path';
import {
  blockRecordsOf,
  inspectBlocks,
  isAddedAsNewBlock,
  isBlockRecorded,
  malformedStep,
  NO_PENDING_FILES,
  recordedBlockNames,
  renamedFromOf,
  type BlockStatus,
} from '../blocks/status.js';
import { exitCodeOf, type CliError, type CliResult } from '../cli/errors.js';
import { type CommandOutput, type OutLine } from '../cli/output.js';
import { probeChildren } from '../comms/children.js';
import { fileTransport, pingFileHome, type Transport } from '../comms/transport.js';
import { agreeWithLister, locateTreeTarget } from '../comms/tree-target.js';
import { ignoredKeysLine } from '../config/ignored.js';
import { inspectConfig } from '../config/load.js';
import { CONFIG_SCHEMA_VERSION, type FactoryConfig, type LinkConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { hasCommit, hasStateIdentity, isWorkTreeRoot, requireGitAccepts } from '../core/git.js';
import { locateHomeFolder, locateTreeRoot } from '../core/home.js';
import { goneHomes, indexPathOf, readHomeIndex } from '../core/home-index.js';
import { isOwnLocalFile } from '../core/own-local.js';
import { comparable, folderKeyOf } from '../core/paths.js';
import { err, ok, type Result } from '../core/result.js';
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
import { blockRenamesOf, fileSteps } from '../migrate/files.js';
import type { DocState } from '../migrate/inspect.js';
import {
  boardWarnPercent,
  actionTreeStates,
  checkIds,
  doctorMachineCheckIds,
  commandText,
  commands,
  dirs,
  env,
  files,
  flags,
  flagText,
  hookNames,
  homeIndex,
  keys,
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
  treeReasons,
  values,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { checkProxyHealth, healthUrl, parseProxyUrl, proxyLabel } from '../safety/proxy.js';
import { layoutOf } from '../state/layout.js';
import { inspectState, STATE_LABEL } from '../state/load.js';
import { STATE_SCHEMA_VERSION, type NodeState } from '../state/schema.js';
import { readSetupTexts } from '../state/setup-text.js';
import { blockInputOf, blockTemplatesFor, roleBlockRenames, workerFileTemplatesFor } from '../templates/index.js';
import { planBlock } from '../upgrade/plan.js';
import { keptSetupRemedy, planTextlessSetup, textlessPlace, type TextlessSetup } from '../upgrade/retired-blocks.js';
import { resumeLine } from '../workers/launch.js';
import { listWorkerRecords, type WorkerRecord } from '../workers/registry.js';
import { readRoleText, roleFaultError, type RoleRead } from '../workers/role-text.js';
import { readWorkerHookSettings, type HookSettingsRead } from '../workers/session-checks.js';
import { rootCheckResults, scanRoot } from './root-content.js';
import { runActionTree, treeConfigFault, withoutTreePrompt, type TreeFault, type TreeNodeResult, type TreeTarget } from './tree-run.js';

export type CheckLevel = 'ok' | 'warn' | 'fail';

export interface CheckResult {
  readonly id: string;
  readonly level: CheckLevel;
  readonly text: string;
  readonly since?: Readonly<Record<string, string | null>>;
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
 * The home index lets a command find a home from a project folder. An entry whose home is gone, and a file that
 * cannot be read, are warnings.
 */
export const checkIndex = async (deps: Deps): Promise<CheckResult> => {
  const path = indexPathOf(deps);
  if (path === null) {
    return check(checkIds.index, 'ok', `no ${places.list} is used: ${env.stateHome} and ${env.userHome} name no folder`);
  }
  const entries = await readHomeIndex(deps, path);
  if (!entries.ok) return check(checkIds.index, 'warn', `${path} cannot be read: ${entries.error}`);
  const problems: string[] = [];
  const gone = await goneHomes(deps, entries.value);
  if (gone.length > 0) {
    problems.push(
      `the ${places.list} lists ${gone.join(', ')}, with no ${files.config}. Remove the ${plural(gone.length, 'entry', 'entries')} from ${path}.`,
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
  const path = indexPathOf(deps);
  if (path === null) return check(checkIds.nodeId, 'ok', `no ${places.list} is used, so no other ${roles.node} id is known`);
  const entries = await readHomeIndex(deps, path);
  if (!entries.ok) return notChecked(checkIds.nodeId, `${path} cannot be read`);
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

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * Ping each child once. A child that does not answer is a warning, because a node can be off. A child that shows another id than
 * the config lists is a failure, because no message reaches it.
 */
export const checkChildren = (deps: Deps, state: DocState<FactoryConfig>, registry: RecipeRegistry): Promise<CheckResult> =>
  checkChildLinks(state, fileTransport(deps, registry).ping);

const checkChildLinks = async (
  state: DocState<FactoryConfig>, ping: Transport['ping'],
): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.children, `${files.config} is not valid`);
  const { children } = state.value.core;
  if (children.length === 0) return check(checkIds.children, 'ok', 'no child is configured');

  const rows = await probeChildren({ ping }, children);
  const mismatch = rows.flatMap((row) => (row.status === 'mismatch' ? [`mismatch: ${row.id} (${row.reason})`] : []));
  const unknown = rows.flatMap((row) => (row.status === 'unknown' ? [`unknown: ${row.id} (${row.reason})`] : []));
  const problems = [...mismatch, ...unknown];
  if (problems.length === 0) {
    return check(checkIds.children, 'ok', `${rows.length} ${plural(rows.length, 'child answers', 'children answer')}`);
  }
  return check(checkIds.children, mismatch.length > 0 ? 'fail' : 'warn', problems.join('; '));
};

/** A block that is not as the layer needs it, and the command that fixes it. */
interface BlockProblem {
  readonly text: string;
  readonly remedy: string;
}

const UPGRADE_REMEDY = `Run "${commandText(commands.upgrade)}".`;

/** `upgrade` merges an edited role block when it can. Else it keeps the edit, and only `--overwrite` takes the new text. */
const mergeRemedy = (name: string): string =>
  `${UPGRADE_REMEDY} It combines the two texts, or it keeps your edit. To replace your edit, run "${overwriteCommand(name)}".`;

/**
 * The remedy for an edited block. The text of a setup block comes from its setup file, so `upgrade` puts the file text back by itself.
 */
const editedRemedy = (name: string): string => {
  if (setupBlockNames.includes(name)) {
    return (
      `Move your edit to ${setupFileOf(name)}, then run "${commandText(commands.upgrade)}". ` +
      'It puts back the text of that file and keeps the old text in a backup file.'
    );
  }
  if (mergeBlockNames.includes(name)) return mergeRemedy(name);
  return `Move your edits to the setup folder, then run "${overwriteCommand(name)}" to replace the text.`;
};

/**
 * A block that needs attention. A block under an old name does not match the current layer.
 * An edited merge target with no pending update needs no action.
 */
const describeBlockProblem = (status: BlockStatus, recorded: ReadonlySet<string> | null): BlockProblem[] => {
  if (status.kind === 'edited' && planBlock(status, false).action === 'owner-text') return [];
  const name = status.template.name;
  const where = `${status.kind}, in ${status.file}`;
  const old = renamedFromOf(status);
  if (old !== undefined) {
    const editRemedy = mergeBlockNames.includes(name) ? mergeRemedy(old) : `Run "${overwriteCommand(old)}" to replace it.`;
    const remedy = status.kind === 'edited' ? editRemedy : UPGRADE_REMEDY;
    return [{ text: `${old} (${where}): the layer of this ${roles.node} needs the block ${name}`, remedy }];
  }
  switch (status.kind) {
    case 'intact':
      return status.block.body === status.template.body
        ? []
        : [{ text: `${name} (out of date, in ${status.file})`, remedy: UPGRADE_REMEDY }];
    case 'edited':
      return [{ text: `${name} (${where})`, remedy: editedRemedy(name) }];
    case 'missing': {
      // `upgrade` adds a setup block, and a block that the state never recorded when its file is there. A block that the state
      // records was removed.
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

/** The setup blocks whose setup file has no text: the next `start` removes one, or a person decides about it. */
const textlessProblems = ({ removals, kept }: TextlessSetup): readonly BlockProblem[] => [
  ...removals.flatMap(({ name, block }) => (block === null
    ? []
    : [{ text: `${name} (${textlessPlace(name)})`, remedy: `Run "${commandText(commands.start)}" to remove it.` }])),
  ...kept.map((entry) => ({ text: `${entry.name} (${textlessPlace(entry.name)}, and ${entry.reason})`, remedy: keptSetupRemedy(entry.name) })),
];

/**
 * A block problem is a warning. A block that can not be read is a failure, because `start` stops there. `recorded` holds the
 * names that the node state records. With null, every block counts as recorded.
 * `textless` holds the setup blocks whose setup file has no text.
 */
export const checkBlocks = (
  statuses: readonly BlockStatus[],
  recorded: ReadonlySet<string> | null = null,
  textless: TextlessSetup = { removals: [], kept: [] },
): CheckResult => {
  const problems = [
    ...statuses.flatMap((status) => describeBlockProblem(status, recorded)),
    ...textlessProblems(textless),
  ];
  if (problems.length === 0) {
    const verdict = statuses.some(({ kind }) => kind === 'edited') ? 'need no update' : 'are intact';
    return check(checkIds.blocks, 'ok', `${statuses.length} managed blocks ${verdict}`);
  }
  return check(
    checkIds.blocks,
    statuses.some(({ kind }) => kind === 'malformed') ? 'fail' : 'warn',
    `${problems.map((problem) => problem.text).join('; ')}. ${[...new Set(problems.map((problem) => problem.remedy))].join(' ')}`,
  );
};

/** The layer of the node sets its role. `CLAUDE.md` has the context block on every layer. */
export const checkRoles = (state: DocState<FactoryConfig>): CheckResult => {
  if (state.kind !== 'valid') return notChecked(checkIds.roles, `${files.config} is not valid`);
  const { layer } = state.value.core.node;
  const role = state.value.entry.roles.nameForLayer(layer);
  return role === null
    ? check(checkIds.roles, 'warn', `layer ${layer} has no role template: ${files.claudeMd} holds the context block`)
    : check(checkIds.roles, 'ok', `layer ${layer} has the ${role} role template`);
};

/** A failed check from an error of a command, with its remedy line. */
const failedFrom = (id: string, error: CliError): CheckResult =>
  check(id, 'fail', `${error.message}.${error.hint === undefined ? '' : ` ${error.hint}`}`);

/** The managed blocks on disk and the names that the node state records. */
interface NodeBlocks {
  readonly statuses: readonly BlockStatus[];
  readonly recorded: ReadonlySet<string> | null;
  readonly textless: TextlessSetup;
}

const readNodeBlocks = async (deps: Deps, home: string, config: FactoryConfig): Promise<CliResult<NodeBlocks>> => {
  const setup = await readSetupTexts(deps, layoutOf(home), commands.doctor);
  if (!setup.ok) return setup;
  const input = blockInputOf(config, setup.value);
  const pending = { ...NO_PENDING_FILES, renames: [...blockRenamesOf(fileSteps), ...roleBlockRenames(input.recipe, input.layer)] };
  // A node state that is not valid gives no record, and every block then counts as recorded.
  const nodeState = await inspectState(deps, home);
  const raw = nodeState.kind === 'valid' ? nodeState.raw : null;
  return ok({
    statuses: await inspectBlocks(deps, home, blockTemplatesFor(input), pending),
    recorded: recordedBlockNames(raw, pending.renames),
    textless: await planTextlessSetup(deps, layoutOf(home), setup.value, blockRecordsOf(raw) ?? {}),
  });
};

/**
 * The blocks come from the config of the node and from the setup texts, so a config that is not valid gives no block
 * list.
 */
export const checkNodeBlocks = async (
  deps: Deps,
  home: string,
  state: DocState<FactoryConfig>,
): Promise<CheckResult> => {
  if (state.kind !== 'valid') return notChecked(checkIds.blocks, `${files.config} is not valid`);
  const blocks = await readNodeBlocks(deps, home, state.value);
  if (!blocks.ok) return failedFrom(checkIds.blocks, blocks.error);
  return checkBlocks(blocks.value.statuses, blocks.value.recorded, blocks.value.textless);
};

const placeOf = (record: WorkerRecord) => (record.folder === undefined ? 'work copy' : 'folder');

/**
 * The finding for a worker whose hook settings turn every hook off or lack an own hook, with its one remedy. It names each missing event, from the same
 * list that a reset reads (`requireOwnHooks`). Null when its hook settings hold the hook of every event.
 */
const hookGapOf = (record: WorkerRecord, settings: HookSettingsRead): string | null => {
  const words = roleText.doctor;
  const resume = commandText(resumeLine(record.id));
  if (settings.state === 'not-parsed') return `${words.gap(record.id, placeOf(record), hookNames.events)} ${words.remedies.broken(record.id, resume)}`;
  if (settings.hooksOff) return `${roleText.hooksOff(record.id, settings.file)} ${words.remedies.hooksOn}`;
  return settings.missing.length === 0 ? null : `${words.gap(record.id, placeOf(record), settings.missing)} ${words.remedies.resume(resume)}`;
};

/** The finding for a worker whose hook settings the check cannot read, with its one remedy. */
const unreadGapOf = (record: WorkerRecord, reason: string): string =>
  `${roleText.doctor.unreadGap(record.id, placeOf(record), reason)} ${roleText.doctor.remedies.unread(record.id)}`;

/** What the role text adds to the line of the role delivery: the level, the words about the text, and the remedy lines. */
interface RolePart {
  readonly level: CheckLevel;
  readonly role: string;
  readonly remedy: readonly string[];
}

const rolePartOf = (read: RoleRead): RolePart => {
  if (read.kind === 'ok') return { level: 'ok', role: roleText.doctor.size(read.chars), remedy: [] };
  const { message, hint } = roleFaultError(read.fault, commandText(commands.doctor)).error;
  return { level: 'fail', role: message, remedy: hint === undefined ? [] : [hint] };
};


/**
 * The path from the setup text of the workers to their sessions, in one line: the worker folders whose hook settings hold the own hook
 * of every event, and the size of the role text against its cap.
 * A zero count of workers is ok, and so is a layer with no worker file. A fault of the role text fails the check. A worker
 * whose hook settings lack the own hook of any event gives a warning that names the events. So do settings that turn every hook off. Settings that
 * the check cannot read give a warning too: that fault never hides a fault of the role text. Each finding gives one remedy. The list of the
 * workers holds at most `workerRecord.maxEntries` records, so the loop is bounded. The check reads and writes nothing else.
 */
export const checkRoleDelivery = async (
  deps: Deps, home: string, state: DocState<FactoryConfig>,
): Promise<CheckResult> => {
  const id = checkIds.roleDelivery;
  if (state.kind !== 'valid') return notChecked(id, `${files.config} is not valid`);
  const config = state.value;
  if (workerFileTemplatesFor(config, null).length === 0) return check(id, 'ok', roleText.doctor.noWorkerFile);
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return failedFrom(id, listed.error);
  const records = listed.value.workers;
  const gaps: string[] = [];
  for (const record of records) {
    const settings = await readWorkerHookSettings(deps, record);
    const gap = settings.ok ? hookGapOf(record, settings.value) : unreadGapOf(record, settings.error.message);
    if (gap !== null) gaps.push(gap);
  }
  const part = rolePartOf(await readRoleText(deps, { home, config }));
  const level = part.level === 'ok' && gaps.length > 0 ? 'warn' : part.level;
  const hooks = roleText.doctor.hooks(records.length - gaps.length, records.length, records.some((record) => record.folder !== undefined));
  const text = [`${hooks}; ${part.role}.`, ...part.remedy, ...gaps];
  return check(id, level, text.join(' '));
};

/**
 * One health request for each proxy in use. The proxies of a local file that git tracks get no request, because no session uses
 * them.
 */
export const checkProxies = async (
  deps: Deps,
  home: string,
  state: DocState<FactoryConfig>,
  healthOf: typeof checkProxyHealth = checkProxyHealth,
): Promise<readonly CheckResult[]> => {
  if (state.kind !== 'valid') return [notChecked(checkIds.proxy, `${files.config} is not valid`)];
  const { core } = state.value;
  const inUse = new Set([core.session.proxy, ...Object.values(core.workers).map((worker) => worker.proxy)]);
  inUse.delete(values.noProxy);
  const used = core.proxies.filter((proxy) => inUse.has(proxy.id));
  if (used.length === 0) return [check(checkIds.proxy, 'ok', 'no proxy is in use')];
  if (!(await isOwnLocalFile(deps, home))) {
    return [check(checkIds.proxy, 'warn', `sessions start without a proxy. A proxy counts only when git does not track ${files.localConfig}`)];
  }

  return Promise.all(
    used.map(async (proxy): Promise<CheckResult> => {
      const id = `${checkIds.proxy}:${proxy.id}`;
      const health = await healthOf(deps, proxy);
      if (health.up) return check(id, 'ok', `${health.label} answers`);
      if (proxy.on_fail === values.onFail[0]) {
        const fix = `Start the proxy, or set ${keys.session.proxy} to ${values.noProxy} for the session.`;
        return check(id, 'fail', `${health.label} does not answer. ${fix}`);
      }
      return check(id, 'warn', `${health.label} does not answer, so sessions start without it.`);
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
  for (const tool of TOOLS) {
    if (!(await onPath(deps, tool.name))) missing.push(`${tool.name} (${tool.neededFor})`);
    else if (tool.name === toolNames.tmux) tmuxFound = true;
  }
  const problems = missing.length === 0 ? [] : [`missing: ${missing.join(', ')}`];
  const oldTmux = tmuxFound ? await tmuxProblem(deps) : null;
  if (oldTmux !== null) problems.push(oldTmux);
  if (problems.length === 0) return check(checkIds.tools, 'ok', `Node.js ${major}, git, tmux, gh and claude are available`);
  return check(checkIds.tools, 'warn', problems.join('; '));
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

/** The line about the config keys that have no effect, when a file holds one. It is no failure. */
const checkIgnoredKeys = (state: DocState<FactoryConfig>): readonly CheckResult[] => {
  const line = state.kind === 'valid' ? ignoredKeysLine(state.value.ignored) : null;
  return line === null ? [] : [check(checkIds.ignoredKeys, 'warn', line)];
};

interface CheckRun {
  readonly results: readonly CheckResult[];
  readonly localMissing: boolean;
}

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
  const agents = new Map<string, Promise<CheckResult>>();
  const health = new Map<string, ReturnType<typeof checkProxyHealth>>();
  const proxies = new Map<string, CheckResult>();
  let noProxy: CheckResult | undefined;
  return {
    index: indexOf,
    tools: toolsOf,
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
      return [indexCheck, ...proxyChecks, toolsCheck, ...agentChecks];
    },
  };
};

type MachineChecks = ReturnType<typeof machineChecks>;

const runChecks = async (
  deps: Deps, home: string, registry: RecipeRegistry, config: DocState<FactoryConfig>,
  tree?: { readonly machine: MachineChecks; readonly ping: Transport['ping'] },
): Promise<CheckRun> => {
  const machine = tree?.machine;
  const state = await inspectState(deps, home);
  const rootScan = await scanRoot(deps, home, config.kind === 'valid' ? config.value : null);
  const [
    index,
    nodeId,
    blocks,
    roleDelivery,
    children,
    proxies,
    tools,
    agentVersion,
    stateRepo,
    boardSize,
    projects,
  ] = await Promise.all([
    machine?.index() ?? checkIndex(deps),
    checkNodeId(deps, home, config, tree !== undefined),
    checkNodeBlocks(deps, home, config),
    checkRoleDelivery(deps, home, config),
    checkChildLinks(config, tree?.ping ?? fileTransport(deps, registry).ping),
    checkProxies(deps, home, config, machine?.health),
    machine?.tools() ?? checkTools(deps),
    machine?.agent(config) ?? checkAgentVersion(deps, config),
    checkStateRepo(deps, home),
    checkBoardSize(deps, home),
    checkProjects(deps, home, config),
  ]);
  const results = [
    checkConfig(config),
    ...checkIgnoredKeys(config),
    checkConfigVersion(config),
    checkState(state),
    index,
    nodeId,
    blocks,
    roleDelivery,
    checkRoles(config),
    checkTracker(config),
    children,
    ...rootCheckResults(rootScan),
    ...proxies,
    tools,
    agentVersion,
    stateRepo,
    boardSize,
    projects,
  ];
  return {
    results,
    localMissing: isLocalFileMissing(config),
  };
};

const count = (results: readonly CheckResult[], level: CheckLevel): number =>
  results.filter((result) => result.level === level).length;

const doctorJson = (home: string, checks: readonly CheckResult[]) => {
  const summary = { ok: count(checks, 'ok'), warn: count(checks, 'warn'), fail: count(checks, 'fail') };
  return { schema: schemaIds.doctor, home, ok: summary.fail === 0, summary, checks };
};

const isProxyCheck = ({ id }: CheckResult): boolean => id === checkIds.proxy || id.startsWith(`${checkIds.proxy}:`);

/** Run the checks of a node with the machine probes of this run. */
const doctorNode = async (
  deps: Deps, target: TreeTarget, registry: RecipeRegistry, machine: MachineChecks,
  config: Extract<DocState<FactoryConfig>, { kind: 'valid' }>, ping: Transport['ping'],
): Promise<TreeNodeResult<ReturnType<typeof doctorJson>>> => {
  const { home } = target;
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
  const locate = (link: LinkConfig): Promise<Result<string, TreeFault>> => {
    const prior = targets.get(link);
    if (prior !== undefined) return prior;
    const pending = locateTreeTarget(deps, link, rootHome)
      .catch(() => err({ reason: treeReasons.unexpectedFailure, exitCode: exitCodeOf.failure }));
    targets.set(link, pending);
    return pending;
  };
  const pingFor = (children: readonly LinkConfig[]): Transport['ping'] => {
    const links = new Map(children.map((link) => [link.address, link]));
    return async (address) => {
      const link = links.get(address);
      if (link === undefined) return { kind: 'unknown', reason: treeReasons.addressInvalid };
      const located = await locate(link);
      if (!located.ok) return { kind: 'unknown', reason: located.error.reason };
      try {
        const answer = await pingFileHome(deps, located.value, registry);
        return answer.kind === 'known' ? answer : { kind: 'unknown', reason: treeReasons.configInvalid };
      } catch {
        return { kind: 'unknown', reason: treeReasons.unexpectedFailure };
      }
    };
  };
  return { locate, pingFor };
};

const runTreeDoctor = async (base: Deps, rootHome: string, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const deps = withoutTreePrompt(base);
  const rootConfig = await inspectConfig(deps, rootHome, registry).catch(() => null);
  const rootCore = rootConfig?.kind === 'valid' ? rootConfig.value.core : null;
  const machine = machineChecks(deps);
  const { locate, pingFor } = treeProbes(deps, rootHome, registry);
  return ok(await runActionTree(deps, {
    schema: schemaIds.doctorTree,
    root: { home: rootHome, node: rootCore?.node ?? null },
    locate,
    machine: machine.report,
    run: async (target) => {
      const { home: targetHome, lister } = target;
      let config = rootConfig;
      if (lister !== null) {
        config = await inspectConfig(deps, targetHome, registry);
      }
      if (config === null) return err({ reason: treeReasons.unexpectedFailure, exitCode: exitCodeOf.failure });
      if (config.kind !== 'valid') return err(treeConfigFault(config));
      const agreement = agreeWithLister(config.value.core.node.id, lister);
      if (!agreement.ok) return agreement;
      return ok(await doctorNode(deps, target, registry, machine, config, pingFor(config.value.core.children)));
    },
  }));
};

export const runDoctor = async (
  deps: Deps,
  options: DoctorOptions,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const tree = options.tree === true;
  const located = await (tree ? locateTreeRoot : locateHomeFolder)(deps, options.home, commands.doctor);
  if (!located.ok) return located;
  const home = located.value;

  if (tree) return runTreeDoctor(deps, home, registry);

  const config = await inspectConfig(deps, home, registry);
  const { results, localMissing } = await runChecks(deps, home, registry, config);
  const json = doctorJson(home, results);
  const { summary } = json;
  const width = Math.max(...results.map((result) => result.id.length));
  const lines: OutLine[] = [
    { level: 'text', text: `Config: ${layoutOf(home).configFile}` },
    ...results.map((result) => ({ level: result.level, text: `${result.id.padEnd(width)}  ${result.text}` })),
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
  });
};
