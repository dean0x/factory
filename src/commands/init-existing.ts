import { join } from 'node:path';
import { failure, safetyRefusal, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { CommandOutput, OutLine } from '../cli/output.js';
import { setApprovalText } from '../config/edit.js';
import { inspectSharedConfig, loadConfig, parseConfigTexts, readNodeIdentity, settleLocalMode } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import { ACCEPT_ANSWER, type Deps } from '../core/deps.js';
import { inFactorySession } from '../core/factory-session.js';
import { hasStateIdentity, requireGitAccepts, requireStateConfigSafe, requireStateRepoReady, requireWorkTreeTop } from '../core/git.js';
import { entryProblemOf, markerReadOf, reasonOf, rootRefusalOf } from '../core/home.js';
import { originOfHome, recordNode } from '../core/home-index.js';
import { effectiveModes } from '../core/owner-record.js';
import { guardReadOf } from '../core/guard-source.js';
import type { GuardValues } from '../guards/types.js';
import { err, ok } from '../core/result.js';
import { shownPath } from '../core/root-paths.js';
import { noLock, type CheckLock } from '../core/safe-write.js';
import { runHomeTrust } from '../launch/home-trust.js';
import {
  commands,
  commandText,
  dirs,
  files,
  flags,
  flagText,
  localFileModes,
  maxFileBytes,
  places,
  program,
  roles,
  schemaIds,
  values,
} from '../names.js';
import { ownerModes, queueKeyOf, type ApprovalModes, type ApprovalPoint, type RecipeRegistry } from '../recipes/index.js';
import { parseProxyUrl, proxyLabel } from '../safety/proxy.js';
import {
  guardBackupText,
  guardFolderLabel,
  guardPlanOf,
  guardPlanWarnings,
  guardRecoveryOf,
  installGuardWithUndo,
  type GuardChange,
  type GuardPlan,
} from '../state/guard.js';
import { stagingDirOf, stateRel, type Layout } from '../state/layout.js';
import { STATE_LABEL } from '../state/load.js';
import { beforeSaveWrite, isPartialSave, landSave, prepareSave, saveUndoCheck, undoSave, writeSave, type LocalUndo, type SaveJournal } from '../state/save.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { SetupTexts } from '../templates/types.js';
import { restoreFile, writeAll, type Written as FileWrite } from '../upgrade/apply.js';
import { renderCoordinatorText, type CoordinatorRender } from '../upgrade/render.js';
import { recordAcceptance, stateFilesOf, workerTextOf, type InitOptions, type PlannedAcceptance, type StateFile } from './init.js';
import {
  approvalLines,
  approvalsFromFlags,
  askApprovals,
  initInTerminalWindow,
  recordApprovals,
  type ApprovalChoice,
} from './init-approval.js';
import { checkHomeOutsideRoots, leftoverTempFolders, nodeExists, tempFolderWarning } from './init-home.js';
import { checkHookConsent, writeHookSettings } from './init-hook.js';
import {
  acceptanceLines,
  checkReceivedRoot,
  collectSetup,
  declinedLines,
  decideAcceptance,
  plannedAcceptance,
  renderedTexts,
  sameIdWarnings,
  valueFlagsOf,
  withFirstQuestion,
  type AcceptanceDecision,
  type CollectedSetup,
  type ReceivedRoot,
} from './init-received.js';
import { keepNewState, makeStateFolder } from './init-state.js';

/**
 * `init` in a folder that holds both config files: a factory that `init` made or registered before, or a factory whose
 * folder moved. The files of the folder hold every value, so the value flags are usage errors. The checks of the tracked
 * paths and of the ignore rules are the checks of a received factory, and they come before the first question.
 *
 * The registration has three states. `registered`: the factory list has the entry with the same node id; the owner may set
 * the approval points again. `moved`: the list has no entry; `other-id`: the entry has another node id. Both ask the owner
 * to register the folder, and write the origin `received`. The state folder has three states too: it is right, its
 * marker is missing or broken (the marker is written again and committed), or the folder is absent (it is made as a
 * received factory makes it). The two states are independent.
 */

const MARKER_COMMIT_MESSAGE = `chore: restore the ${places.marker}`;
const [OWNER_MODE, DELEGATED_MODE] = values.approvalModes;

type Registration = 'registered' | 'moved' | 'other-id';

interface Standing {
  readonly registration: Registration;
  /** Why the factory list does not count the folder, or null for a registered folder. */
  readonly reason: string | null;
}

/** How the state folder stands: nothing to do, a marker to write again, or a folder to make. */
type Repair =
  | { readonly kind: 'none' }
  /** The text of the broken marker, or null when the marker is missing. */
  | { readonly kind: 'marker'; readonly previous: string | null }
  | { readonly kind: 'folder' };

interface Checked {
  readonly root: ReceivedRoot;
  readonly config: FactoryConfig;
  readonly guards: GuardValues;
  readonly standing: Standing;
  readonly repair: Repair;
  /** A new state folder gets its guard from `makeStateFolder`. */
  readonly guard: GuardPlan;
  readonly points: readonly ApprovalPoint[];
  readonly registry: RecipeRegistry;
  readonly warnings: readonly string[];
}

const standingOf = async (deps: Deps, home: string, registry: RecipeRegistry): Promise<CliResult<Standing>> => {
  const problem = await entryProblemOf(deps, home, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry));
  if (!problem.ok) return problem;
  const found = problem.value;
  if (found === null) return ok({ registration: 'registered', reason: null });
  switch (found.kind) {
    case 'no-entry':
      return ok({ registration: 'moved', reason: reasonOf(home, found) });
    case 'other-id':
      return ok({ registration: 'other-id', reason: reasonOf(home, found) });
    default:
      return rootRefusalOf(home, found);
  }
};

const markerRepoReady = (deps: Deps, layout: Layout) =>
  requireStateRepoReady(deps, layout.stateDir, [stateRel.nodeJson], commandText(commands.init), commands.init,
    { allowDirty: [stateRel.nodeJson] });

/** The marker path is a file or it is absent, and the marker is not from a newer version. */
const repairOf = async (deps: Deps, layout: Layout): Promise<CliResult<Repair>> => {
  const state = await deps.fs.lstat(layout.stateDir);
  if (!state.ok) return state;
  if (state.value === null) return ok({ kind: 'folder' });
  const marker = await deps.fs.lstat(layout.nodeJson);
  if (!marker.ok) return marker;
  if (marker.value !== null && marker.value !== 'file') {
    return safetyRefusal(
      `${layout.nodeJson} is not a plain file, so ${program} does not write it`,
      `Move ${layout.nodeJson} away, then run "${commandText(commands.init)}" again.`,
    );
  }
  const read = await markerReadOf(deps, layout.home);
  if (!read.ok) return read;
  const { problem, text } = read.value;
  if (problem === null) return ok({ kind: 'none' });
  if (problem.kind !== 'marker') return rootRefusalOf(layout.home, problem);
  if ((marker.value === null) !== (text === null) || (text === null && problem.reason !== 'is missing')) {
    return failure(`Cannot read the checked text of ${STATE_LABEL}.`);
  }
  const accepted = await requireGitAccepts(deps, layout.stateDir, commands.init);
  if (!accepted.ok) return accepted;
  const top = await requireWorkTreeTop(deps, layout.stateDir, dirs.state);
  if (!top.ok) return top;
  const ready = await markerRepoReady(deps, layout);
  return ready.ok ? ok({ kind: 'marker', previous: text }) : ready;
};

/** Every check that needs no answer and writes nothing. */
const checkExisting = async (
  deps: Deps,
  options: InitOptions,
  indexPath: string,
  home: string,
  registry: RecipeRegistry,
): Promise<CliResult<Checked>> => {
  if (inFactorySession(deps)) {
    return safetyRefusal(
      `"${commandText(commands.init)}" does not register or change a ${places.folder} in a ${places.session}`,
      initInTerminalWindow(),
    );
  }
  // A shared file that is not valid is the case of a node that exists: `doctor` names the problem.
  const shared = await inspectSharedConfig(deps, home, registry);
  if (shared.kind !== 'valid') return nodeExists(home);

  const root = await checkReceivedRoot(deps, home, registry, { keepState: true });
  if (!root.ok) return root;
  const config = await loadConfig(deps, home, registry);
  if (!config.ok) return config;
  const given = [
    ...valueFlagsOf(options),
    ...(options.ownerName === undefined ? [] : [flagText(flags.ownerName)]),
    ...(options.ownerGithub === undefined ? [] : [flagText(flags.ownerGithub)]),
  ];
  if (given.length > 0) {
    return usageError(
      `${given.join(', ')}: the files of the ${places.folder} ${home} hold these values`,
      `Run "${commandText(commands.init)}" again without ${given.length === 1 ? 'this flag' : 'these flags'}.`,
    );
  }
  const outside = await checkHomeOutsideRoots(deps, indexPath, home);
  if (!outside.ok) return outside;
  const leftover = await leftoverTempFolders(deps, home);
  if (!leftover.ok) return leftover;
  const standing = await standingOf(deps, home, registry);
  if (!standing.ok) return standing;
  const repair = await repairOf(deps, root.value.layout);
  if (!repair.ok) return repair;
  const guard =
    repair.value.kind === 'folder' ? ok<GuardPlan>({ action: 'current' }) : await guardPlanOf(deps, root.value.layout.stateDir, commands.init);
  if (!guard.ok) return guard;
  const guardDue = guard.value.action === 'install';
  // The guard sets a key in the git config of the state folder, so the check of that config comes before any write. The repair of
  // the marker made that check in its ready check already.
  if (guardDue && repair.value.kind === 'none') {
    const safe = await requireStateConfigSafe(deps, root.value.layout.stateDir, commands.init);
    if (!safe.ok) return safe;
  }

  return ok({
    root: root.value,
    config: config.value,
    guards: (await guardReadOf(deps, home, config.value, 'when-off')).state.values,
    standing: standing.value,
    repair: repair.value,
    guard: guard.value,
    points: config.value.entry.approvalPoints,
    registry,
    warnings: [
      ...root.value.warnings,
      ...(await sameIdWarnings(deps, indexPath, home, config.value.core.node.id)),
      ...leftover.value.map(tempFolderWarning),
      // A guard that only a person can repair is a warning: the run goes on with its other work. So are the hooks that the guard stops.
      ...(guard.value.action === 'unsupported' ? guardPlanWarnings(guard.value) : []),
    ],
  });
};

/** The proxy that the session of the local file uses: its id, host and port, or none. Nothing else of the URL. */
const proxyLineOf = (config: FactoryConfig): string => {
  const wanted = config.core.session.proxy;
  const proxy = config.core.proxies.find((candidate) => candidate.id === wanted);
  const base = proxy === undefined ? null : parseProxyUrl(proxy.base_url);
  return `Proxy: ${proxy !== undefined && base?.ok === true ? proxyLabel(proxy.id, base.value) : wanted}`;
};

/** The lines that the owner reads before the question to register the folder. */
const listingOf = (home: string, id: string, standing: Standing, config: FactoryConfig): readonly string[] => [
  `Folder: ${home}`,
  `${roles.node} id: ${id}`,
  `Reason: ${standing.reason ?? ''}`,
  proxyLineOf(config),
];

/** The owner agrees to register a folder that the factory list does not count. The yes flag agrees without a question. */
const askRegistration = async (asking: Deps, options: InitOptions, home: string): Promise<CliResult<void>> => {
  if (options.yes) return ok(undefined);
  if (!(asking.stdinIsTTY && asking.stdoutIsTTY)) {
    return usageError(
      `the ${places.folder} ${home} is not in the ${places.list}, and no terminal window can ask to register it`,
      `Run "${commandText(commands.init)}" in a terminal window, or pass ${flagText(flags.yes)}.`,
    );
  }
  const answer = await asking.prompt(`Register this ${places.folder} in the ${places.list}? [y/N] `);
  if (!answer.ok) return answer;
  return ACCEPT_ANSWER.test(answer.value.trim())
    ? ok(undefined)
    : usageError(
        `the ${places.folder} ${home} was not registered`,
        `Nothing was changed. Run "${commandText(commands.init)}" again to register it.`,
      );
};

/**
 * The approval points of a registered folder. A flag sets one point. In a terminal window, the owner is asked for each
 * other point, and the current mode is the default answer. A moved folder or a folder with another node id sets no point:
 * its delegations end, so a flag is a usage error there.
 */
const approvalsOf = async (
  deps: Deps,
  options: InitOptions,
  checked: Checked,
): Promise<CliResult<ApprovalChoice>> => {
  const { config, points, standing } = checked;
  const home = checked.root.layout.home;
  const current = { modes: config.core.approval, set: [] };
  if (standing.registration !== 'registered') {
    if (options.approval.length === 0) return ok(current);
    return usageError(
      `${flagText(flags.approval)}: the points are set in a second run, after the ${places.folder} is registered`,
      `Run "${commandText(commands.init)}" again without ${flagText(flags.approval)}, then once more with it.`,
    );
  }
  const flagged = await approvalsFromFlags(deps, home, options.yes, points, options.approval, config.core.approval);
  return flagged.ok ? askApprovals(deps, options.yes, points, flagged.value) : flagged;
};

/** The warning for a folder that is new to the list: each delegation of the local file ends. */
const delegationWarnings = (checked: Checked): readonly string[] => {
  const asked = checked.points.filter((point) => checked.config.core.approval[point.id] === DELEGATED_MODE);
  return checked.standing.registration === 'registered' || asked.length === 0
    ? []
    : [
        `A record of a delegation names the real path of the ${places.folder} and the ${roles.node} id, so each delegation ends. ` +
          `The local file asks for ${DELEGATED_MODE} at: ${asked.map((point) => point.id).join(', ')}. ` +
          `Each of these points counts as ${OWNER_MODE} now. ` +
          `To set a point again, run "${commandText(commands.init)}" in a terminal window outside a ${places.session}.`,
      ];
};

const sameModes = (points: readonly ApprovalPoint[], left: ApprovalModes, right: ApprovalModes): boolean =>
  points.every((point) => left[point.id] === right[point.id]);

/** The new text of the local file, and the text that it replaces. */
interface LocalChange {
  readonly text: string;
  readonly previous: string;
}

/** The local file with the new modes, or null when no mode changes. The new files are checked as one config. */
const localChangeOf = async (
  deps: Deps,
  checked: Checked,
  modes: ApprovalModes,
): Promise<CliResult<LocalChange | null>> => {
  const { config, points, root } = checked;
  if (sameModes(points, config.core.approval, modes)) return ok(null);
  const shared = await deps.fs.readTextLimited(root.layout.configFile, maxFileBytes, 'fatal');
  if (!shared.ok) return shared;
  const local = await deps.fs.readTextLimited(root.layout.localConfigFile, maxFileBytes, 'fatal');
  if (!local.ok) return local;
  const edited = setApprovalText(local.value, modes);
  if (!edited.ok) return failure(`${files.localConfig}: ${edited.error}`);
  const parsed = parseConfigTexts(shared.value, edited.value, checked.registry);
  return parsed.ok ? ok({ text: edited.value, previous: local.value }) : parsed;
};

/** The state files for a folder or marker repair. A marker repair records no template file version. */
const stateFilesFor = (
  config: FactoryConfig, rendered: SetupTexts, points: readonly ApprovalPoint[], guards: GuardValues, kind: 'folder' | 'marker',
): CliResult<readonly StateFile[]> => {
  const templates = blockTemplatesFor(blockInputOf(config, rendered, ownerModes(points), guards));
  const worker = workerTextOf(templates);
  return worker.ok ? stateFilesOf(templates, worker.value, queueKeyOf(config.entry), kind) : worker;
};

const markerTextOf = (stateFiles: readonly StateFile[]): CliResult<string> => {
  const marker = stateFiles.find((file) => file.rel === stateRel.nodeJson);
  return marker === undefined ? failure(`the ${roles.node} state holds no marker`) : ok(marker.text);
};

/** The points whose effective mode this run changes, and the effective mode of each point before the run. */
interface ModeChange {
  readonly before: ApprovalModes;
  readonly points: readonly string[];
}

/**
 * The effective mode of a point changes when the owner sets it (a flag or an answer) to a mode other than the one that
 * counts now. A point that the owner did not set keeps its mode, because no record is written for it. A run with no such
 * point renders no text.
 */
const modeChangeOf = async (deps: Deps, checked: Checked, approvals: ApprovalChoice): Promise<ModeChange | null> => {
  const { config, points, root } = checked;
  const before = await effectiveModes(deps, root.layout.home, config);
  const changed = points
    .filter((point) => approvals.set.includes(point.id) && approvals.modes[point.id] !== before[point.id])
    .map((point) => point.id);
  return changed.length === 0 ? null : { before, points: changed };
};

/** The modes for the first render: each point that changes counts as `owner`, and every other point keeps its mode. */
const tightModes = (points: readonly ApprovalPoint[], change: ModeChange): ApprovalModes =>
  Object.fromEntries(
    points.map((point) => [point.id, change.points.includes(point.id) ? OWNER_MODE : (change.before[point.id] ?? OWNER_MODE)]),
  );

/** What the run writes. Nothing is written before the plan is complete. */
interface Plan {
  readonly local: LocalChange | null;
  readonly stateFiles: readonly StateFile[];
  readonly marker: string | null;
  readonly approvals: ApprovalChoice;
  /** The change of an effective mode, or null when the run renders no text. */
  readonly modeChange: ModeChange | null;
  readonly acceptance: PlannedAcceptance | null;
}

const planOf = async (
  deps: Deps,
  checked: Checked,
  approvals: ApprovalChoice,
  decision: AcceptanceDecision,
  setup: CollectedSetup,
): Promise<CliResult<Plan>> => {
  const { config, points, repair, root } = checked;
  const local = checked.standing.registration === 'registered' ? await localChangeOf(deps, checked, approvals.modes) : ok(null);
  if (!local.ok) return local;
  let stateFiles: readonly StateFile[] = [];
  let marker: string | null = null;
  if (repair.kind !== 'none') {
    const made = stateFilesFor(config, renderedTexts(decision, setup), points, checked.guards, repair.kind);
    if (!made.ok) return made;
    stateFiles = made.value;
    if (repair.kind === 'marker') {
      const text = markerTextOf(made.value);
      if (!text.ok) return text;
      marker = text.value;
    }
  }
  return ok({
    local: local.value,
    stateFiles,
    marker,
    approvals,
    modeChange: checked.standing.registration === 'registered' ? await modeChangeOf(deps, checked, approvals) : null,
    acceptance: plannedAcceptance(decision, { home: root.layout.home, node: config.core.node.id, setup }),
  });
};

/** What the render of the coordinator text left after the run. */
interface TextOutcome {
  /** True when a render wrote the coordinator file. */
  readonly wrote: boolean;
  /** True when the text names the modes that count. False when a block stays as it was, or a render failed. */
  readonly current: boolean;
}

interface Applied {
  readonly committed: boolean;
  /** True when the run wrote the delete guard into the state repo that was there. */
  readonly guarded: boolean;
  readonly guardDetails: readonly string[];
  readonly warnings: readonly string[];
  readonly accepted: boolean;
  readonly approval: ApprovalModes;
  /** The result of the render of the coordinator text, or null when no mode changed and the run rendered nothing. */
  readonly text: TextOutcome | null;
}

const COORDINATOR_PATH = join(dirs.coordinator, files.claudeMd);

/** The warnings of the renders of the coordinator text. A block that stays as it was is named once, from the last render. */
const renderWarnings = (home: string, tightened: CliResult<CoordinatorRender>, settled: CliResult<CoordinatorRender> | null): readonly string[] => {
  const runs = settled === null ? [tightened] : [tightened, settled];
  const partial = runs.find((run) => !run.ok && isPartialSave(run.error));
  if (partial?.ok === false) return [`${partial.error.message} ${partial.error.hint ?? ''}`.trim()];
  const upgrade = `Run "${commandText(commands.upgrade)} ${flagText(flags.home)} ${home}"`;
  const failed = runs.flatMap((run) =>
    run.ok ? [] : [`The text in ${COORDINATOR_PATH} was not rendered again (${run.error.message}). ${upgrade} to render it again.`],
  );
  const kept =
    settled?.ok === true && settled.value.kept.length > 0
      ? [`${COORDINATOR_PATH} holds blocks that ${program} does not change here: ${settled.value.kept.join(', ')}. ${upgrade} to see why.`]
      : [];
  return [...new Set([...failed, ...kept])];
};

/** After a part of a render, no other warning gives a next step that writes or commits. */
const withoutNextStep = (text: string): string => text.replace(/ (?:Run "|Set user\.name )[^\n]*$/, '');

/** What the writes of `init` up to the marker commit made: whether the state repo holds a commit of it, and the warnings. */
interface Written {
  readonly committed: boolean;
  readonly guarded: boolean;
  readonly guardDetails: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Write the plan: the local file, the state folder or the marker, the delete guard of a state repo that was there, then the
 * entry in the factory list, then the marker commit. A step that fails undoes the steps before it, the guard included: the old
 * setting and the old guard folder (or none) come back. The marker commit comes after the entry in the factory list, so a run
 * that fails keeps the list entry if its write worked.
 */
const applyWrites = async (
  deps: Deps, checked: Checked, plan: Plan, indexPath: string, checkLock: CheckLock = noLock,
): Promise<CliResult<Written>> => {
  const { config, repair, root, standing } = checked;
  const { layout } = root;
  const id = config.core.node.id;
  const undo: (() => Promise<CliResult<void>>)[] = [];
  let newState = false;
  const rollback = async (cause: CliError): Promise<CliResult<never>> => {
    const problems: string[] = [];
    for (const step of [...undo].reverse()) {
      const result = await step();
      if (!result.ok) problems.push(result.error.message);
    }
    const kept = newState ? await keepNewState(deps, layout) : null;
    const notes = kept === null ? [] : [kept.ok ? `The state folder is at ${kept.value}. Nothing in it was deleted.` : kept.error.message];
    if (problems.length > 0) notes.push(`These steps of the undo failed, so some changes stay: ${problems.join('; ')}.`);
    return err({
      ...(notes.length === 0 ? { ...cause, message: `${cause.message} (nothing was changed)` } : withErrorFacts(cause, notes)),
      ...(kept?.ok === false ? { hint: kept.error.hint ?? kept.error.message } : {}),
    });
  };

  const marker = await (async () => {
    if (repair.kind !== 'marker' || plan.marker === null) return ok(null);
    const ready = await markerRepoReady(deps, layout);
    if (!ready.ok) return ready;
    const identity = await hasStateIdentity(deps, layout.stateDir);
    return prepareSave(deps, {
      stateDir: layout.stateDir, ready: ready.value, message: MARKER_COMMIT_MESSAGE, command: commands.init,
      files: [{ path: stateRel.nodeJson, text: plan.marker, expected: repair.previous }],
      ...(identity ? {} : { buildCommit: false }),
    }, checkLock);
  })();
  if (!marker.ok) return marker;
  const journal: SaveJournal = { written: [], moved: [] };
  const check = saveUndoCheck(deps, marker.value, journal, checkLock);
  const checkHeld = saveUndoCheck(deps, null, journal, checkLock);
  if (marker.value !== null) {
    const ready = await beforeSaveWrite(deps, marker.value, checkLock);
    if (!ready.ok) return ready;
  }

  const modeNotes = await settleLocalMode(deps, layout.home, true);
  if (!modeNotes.ok) return modeNotes;

  const updates = plan.local === null ? [] : [{ path: layout.localConfigFile, text: plan.local.text,
    expected: plan.local.previous, mode: localFileModes.private }];
  const written: FileWrite[] = [];
  let guard: GuardChange | null = null;
  let guardFault = false;
  const undoMarker = async (cause: CliError): Promise<CliResult<never>> => {
    journal.written.unshift(...written);
    let restored = false;
    const local: LocalUndo[] = guard === null && !guardFault ? [] : [{
      restore: async (allowed) => {
        const undone = await guard?.undo(allowed) ?? ok(undefined);
        restored = undone.ok && !guardFault;
        return undone;
      },
      inspect: async () => {
        const path = join(layout.home, guardFolderLabel);
        return [{ path, state: restored ? 'old' : 'other', ...(restored ? { restored: true } : {}) }];
      },
    }];
    const back = await undoSave(deps, { home: layout.home, plan: marker.value, journal, cause, checkLock, local, extraFiles: updates });
    return err(back.error);
  };
  const abort = (cause: CliError): Promise<CliResult<never>> => marker.value === null ? rollback(cause) : undoMarker(cause);
  const saved = await writeAll(deps, layout.home, updates, written, commands.init);
  for (const file of written) undo.push(() => restoreFile(deps, layout.home, file));
  if (!saved.ok) return rollback(saved.error);
  if (marker.value !== null) {
    const wrote = await writeSave(deps, marker.value, journal, checkLock);
    if (!wrote.ok) return abort(wrote.error);
  }

  let committed = false;
  const warnings: string[] = [...modeNotes.value];
  const guardDetails: string[] = [];
  if (repair.kind === 'folder') {
    const staging = stagingDirOf(layout.home, deps.pid);
    undo.push(() => deps.fs.remove(staging));
    const made = await makeStateFolder(deps, layout, staging, plan.stateFiles);
    if (!made.ok) return rollback(made.error);
    newState = true;
    committed = made.value.committed;
    warnings.push(...made.value.warnings);
    guardDetails.push(...made.value.guardDetails);
    if (!committed) {
      warnings.push(`No git identity: the first commit of ${dirs.state} was not made. Set user.name and user.email, then commit there.`);
    }
  }

  if (checked.guard.action === 'install') {
    const held = await check();
    if (!held.ok) return abort(held.error);
    const installed = await installGuardWithUndo(deps, layout.stateDir, checked.guard.expected, commands.init, check);
    if (!installed.ok) {
      guardFault = guardRecoveryOf(installed.error) !== null;
      return abort(installed.error);
    }
    if ('action' in installed.value) {
      warnings.push(...guardPlanWarnings(installed.value));
    } else {
      guard = installed.value;
      undo.push(guard.undo);
      warnings.push(...guardPlanWarnings(checked.guard, false));
      if (guard.saved !== null) warnings.push(guardBackupText(guard.saved));
      guardDetails.push(...guardPlanWarnings(checked.guard, true));
    }
  }

  const held = await checkHeld();
  if (!held.ok) return abort(held.error);
  const recorded = await recordNode(deps, indexPath, {
    home: layout.home,
    id,
    projects: config.recipe.projects.map((project) => project.path),
    // A folder that the list did not count is received, whatever its old entry says.
    origin: standing.registration === 'registered' ? 'own' : 'received',
  });
  if (!recorded.ok) {
    return abort(failure(recorded.error,
      `Fix the cause, then run "${commandText(commands.init)}" again. A second run works in the same folder.`).error);
  }
  // An entry that is saved with only its lock file left counts as written: the run keeps its work and warns.
  if (recorded.value.warning !== null) warnings.push(recorded.value.warning);
  const kept = await guard?.keep();
  if (kept?.ok === false) warnings.push(kept.error.message);

  if (marker.value !== null) {
    const stopped = journal.stop;
    const land = stopped === undefined ? await landSave(deps, marker.value, journal, checkLock) : {
      kind: 'keep' as const, cause: stopped.error, lockFile: null, submitted: new Map(), keptIndex: [],
      headMoved: stopped.headMoved, lockLost: stopped.lockLost,
    };
    if (land.kind === 'saved') {
      committed = land.committed;
      warnings.push(...land.warnings);
      if (marker.value.buildCommit === false && marker.value.entries.size !== 0) {
        warnings.push(`No git identity: ${STATE_LABEL} was not committed. Set user.name and user.email, then commit there.`);
      }
    } else {
      const back = await undoSave(deps, { home: layout.home, journal, cause: land.cause, checkLock, land,
        plan: { ...marker.value, stopsCommand: !land.headMoved || land.lockLost },
        restoredText: `${STATE_LABEL} is back as it was.`,
      });
      if (back.kind !== 'stays' || !back.headMoved || back.lockLost) {
        return err(withErrorFacts(back.error, [
          `The entry in the ${places.list} ${shownPath(indexPath)} stays.`,
          ...(written.length > 0 || modeNotes.value.length > 0 ? [`${files.localConfig} stays.`] : []),
          ...(guard === null ? [] : [`${guardFolderLabel} stays.`]),
          ...(guard?.saved == null ? [] : [guardBackupText(guard.saved)]),
          ...(kept?.ok === false ? [kept.error.message.replace(stopped?.error.message ?? '', '').trim()] : []),
        ]));
      }
      warnings.push(`${back.error.message} ${back.error.hint ?? ''}`.trim());
    }
  }
  return ok({ committed, guarded: guard !== null, warnings, guardDetails });
};

/**
 * Write the plan, then the approval records, the setup acceptance and the render of the coordinator text. A state folder that
 * was there can have another writer, so the writes up to the marker commit run inside the state lock when the run writes the
 * marker: a lock that another writer holds for the whole wait stops the run (exit 1, the message names the lock) before the
 * first write. The renders take the lock themselves, so they come after it is let go. A record or an acceptance that fails is
 * a warning.
 */
const applyExisting = async (
  deps: Deps,
  checked: Checked,
  plan: Plan,
  indexPath: string,
): Promise<CliResult<Applied>> => {
  const { config, points, root, standing } = checked;
  const { layout } = root;
  const id = config.core.node.id;
  const wrote =
    checked.repair.kind === 'marker'
      ? await withStateLock(deps, layout, (checkLock) => applyWrites(deps, checked, plan, indexPath, checkLock))
      : await applyWrites(deps, checked, plan, indexPath);
  if (!wrote.ok) return wrote;
  const { committed, guarded, warnings, guardDetails } = wrote.value;
  // The text of the coordinator follows a changed mode, and it fails closed. The first render comes before any record is
  // written, and it counts each changed point as `owner`. The second render comes after the records and follows the modes
  // that count, so a point whose record failed stays `owner`. A run that changes no mode renders nothing.
  const change = plan.modeChange;
  const tightened =
    change === null ? null : await renderCoordinatorText(deps, layout.home, config, tightModes(points, change), commands.init, checked.guards);
  const records =
    standing.registration === 'registered'
      ? await recordApprovals(deps, layout.home, id, points, plan.approvals)
      : { modes: plan.approvals.modes, warnings: [] };
  // The mode that counts for each point comes from the records, so a delegation that no record backs counts as `owner`.
  const approval = await effectiveModes(deps, layout.home, {
    ...config,
    core: { ...config.core, approval: plan.approvals.modes },
  });
  const settled = change === null || (tightened?.ok === false && isPartialSave(tightened.error))
    ? null : await renderCoordinatorText(deps, layout.home, config, approval, commands.init, checked.guards);
  const accepted = await recordAcceptance(deps, plan.acceptance);
  const others = [...warnings, ...records.warnings, ...accepted.warnings];
  const part = [tightened, settled].some((run) => run?.ok === false && isPartialSave(run.error));
  return ok({
    committed,
    guarded,
    guardDetails,
    accepted: accepted.accepted,
    approval,
    text:
      tightened === null
        ? null
        : {
            wrote: [tightened, settled].some((run) => run?.ok === true && run.value.wrote),
            current: tightened.ok && settled?.ok === true && settled.value.kept.length === 0,
          },
    warnings: [
      ...(part ? others.map(withoutNextStep) : others),
      ...(tightened === null ? [] : renderWarnings(layout.home, tightened, settled)),
    ],
  });
};

const writtenNames = (plan: Plan, repair: Repair, text: TextOutcome | null, guarded: boolean): readonly string[] => {
  const names = { none: [], marker: [STATE_LABEL], folder: [`${dirs.state}/`] };
  return [
    ...(plan.local === null ? [] : [files.localConfig]),
    ...(text?.wrote === true ? [COORDINATOR_PATH] : []),
    ...names[repair.kind],
    ...(guarded ? [guardFolderLabel] : []),
  ];
};

const existingOf = (standing: Standing, repair: Repair): string => {
  if (standing.registration !== 'registered') return standing.registration;
  return repair.kind === 'none' ? 'registered' : repair.kind;
};

/**
 * `init` for a folder that holds both config files. Every check comes before the first question, and every question comes
 * before the first write. The run changes nothing else than what the state of the folder needs: it never writes
 * `factory.yaml`, the root `.gitignore` or the setup texts. It renders the blocks of the coordinator text again only when
 * the owner changes the effective mode of a point.
 */
export const runExisting = async (
  deps: Deps,
  options: InitOptions,
  indexPath: string,
  home: string,
  registry: RecipeRegistry,
): Promise<CliResult<CommandOutput>> => {
  const checked = await checkExisting(deps, options, indexPath, home, registry);
  if (!checked.ok) return checked;
  const { config, root, standing } = checked.value;
  const id = config.core.node.id;
  const received = standing.registration !== 'registered';

  const setup = await collectSetup(deps, home, root.set, commands.init);
  if (!setup.ok) return setup;
  const listing = received ? listingOf(home, id, standing, config) : [];
  const asking = received ? withFirstQuestion(deps, listing.join('\n')) : deps;
  if (received) {
    const agreed = await askRegistration(asking, options, home);
    if (!agreed.ok) return agreed;
  }
  const approvals = await approvalsOf(deps, options, checked.value);
  if (!approvals.ok) return approvals;
  const decision = await decideAcceptance(asking, { home, node: id, yes: options.yes, setup: setup.value });
  if (!decision.ok) return decision;
  // The hook settings come after the last write. The check of their target and of the consent comes before the first write.
  const idleCompaction = config.core.session.idle_compaction;
  const consent = await checkHookConsent(deps, home, options.yes, idleCompaction);
  if (!consent.ok) return consent;
  const plan = await planOf(deps, checked.value, approvals.value, decision.value, setup.value);
  if (!plan.ok) return plan;

  const applied = await applyExisting(deps, checked.value, plan.value, indexPath);
  if (!applied.ok) return applied;
  // The root is registered. A failure of the hook settings leaves it, and a second run of init finishes the step.
  const hook = await writeHookSettings(deps, home, options.yes, idleCompaction);
  if (!hook.ok) {
    const stays = applied.value.guarded ? [`Wrote the delete guard in ${guardFolderLabel}. It stays.`] : [];
    return err(withErrorFacts(hook.error, [...stays, ...applied.value.warnings], applied.value.guardDetails));
  }
  if (!received && options.json !== true && (await originOfHome(deps, home)) === 'own') {
    await runHomeTrust(deps, home, config.core.session.agent);
  }

  const written = [
    ...writtenNames(plan.value, checked.value.repair, applied.value.text, applied.value.guarded),
    ...hook.value.written,
  ];
  const warnings = [...checked.value.warnings, ...delegationWarnings(checked.value), ...applied.value.warnings, ...hook.value.warnings];
  const headline = received
    ? `Registered the ${roles.node} "${id}" in ${home}.`
    : `The ${roles.node} "${id}" in ${home} is registered.`;
  const lines: readonly OutLine[] = [
    { level: 'text', text: headline },
    ...listing.map((line): OutLine => ({ level: 'text', text: line })),
    ...written.map((name): OutLine => ({ level: 'text', text: `  ${name}` })),
    ...(received ? [] : approvalLines(home, applied.value.approval, applied.value.text?.current === true)),
    ...(plan.value.acceptance === null ? [] : acceptanceLines(plan.value.acceptance, applied.value.accepted)),
    ...(decision.value.kind === 'declined' ? declinedLines() : []),
    { level: 'text', text: `Next: run "${commandText(commands.doctor)} ${flagText(flags.home)} ${home}".` },
  ];
  return ok({
    lines,
    json: {
      schema: schemaIds.init,
      home,
      nodeId: id,
      existing: existingOf(standing, checked.value.repair),
      files: written,
      committed: applied.value.committed,
      rootCommitted: false,
      approval: applied.value.approval,
      accepted: applied.value.accepted,
      warnings,
    },
    warnings: [...warnings, ...(options.json === true ? [] : applied.value.guardDetails)],
    failed: false,
  });
};
