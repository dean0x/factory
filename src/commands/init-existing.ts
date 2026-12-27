import { failure, safetyRefusal, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { CommandOutput, OutLine } from '../cli/output.js';
import { inspectSharedConfig, loadConfig } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { hasStateIdentity, requireGitAccepts, requireStateRepoReady, requireWorkTreeTop } from '../core/git.js';
import { entryOfHome, recordNode } from '../core/home-index.js';
import { err, ok } from '../core/result.js';
import { shownPath } from '../core/root-paths.js';
import { noLock, type CheckLock } from '../core/safe-write.js';
import { runHomeTrust } from '../launch/home-trust.js';
import { readFileState, refuse } from '../migrate/inspect.js';
import {
  commands,
  commandText,
  dirs,
  flags,
  flagText,
  places,
  program,
  roles,
  schemaIds,
} from '../names.js';
import { queueKeyOf, type RecipeRegistry } from '../recipes/index.js';
import { stagingDirOf, stateRel, type Layout } from '../state/layout.js';
import { parseJsonText, STATE_LABEL, STATE_SPEC } from '../state/load.js';
import { beforeSaveWrite, landSave, prepareSave, saveUndoCheck, undoSave, writeSave, type SaveJournal } from '../state/save.js';
import { readSetupTexts } from '../state/setup-text.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { SetupTexts } from '../templates/types.js';
import { stateFilesOf, workerTextOf, type InitOptions, type StateFile } from './init.js';
import { nodeExists, readFactoryList } from './init-home.js';
import { checkHookTarget, writeHookSettings } from './init-hook.js';
import {
  checkReceivedRoot,
  sameIdWarnings,
  valueFlagsOf,
  type ReceivedRoot,
} from './init-received.js';
import { keepNewState, makeStateFolder } from './init-state.js';

/**
 * `init` in a folder that holds both config files: a factory that `init` made or registered before, or a factory whose
 * folder moved. The files of the folder hold every value, so the value flags are usage errors. The findings of the root checks
 * are warnings.
 *
 * The registration has three states. `registered`: the factory list has the entry with the same node id. `moved`: the list has
 * no entry; `other-id`: the entry has another node id. `init` writes the entry of each. The state folder has three
 * states too: it is right, its marker is missing or broken (the marker is written again and committed), or the folder is absent
 * (`init` makes it, as in a received factory). The two states are independent.
 */

const MARKER_COMMIT_MESSAGE = `chore: restore the ${places.marker}`;

type Registration = 'registered' | 'moved' | 'other-id';

/** How the state folder stands: nothing to do, a marker to write again, or a folder to make. */
type Repair =
  | { readonly kind: 'none' }
  /** The text of the broken marker, or null when the marker is missing. */
  | { readonly kind: 'marker'; readonly previous: string | null }
  | { readonly kind: 'folder' };

interface Checked {
  readonly root: ReceivedRoot;
  readonly config: FactoryConfig;
  readonly registration: Registration;
  readonly repair: Repair;
  readonly warnings: readonly string[];
}

const registrationOf = async (deps: Deps, indexPath: string, home: string, id: string): Promise<CliResult<Registration>> => {
  const entries = await readFactoryList(deps, indexPath);
  if (!entries.ok) return entries;
  const entry = await entryOfHome(deps, entries.value, home);
  if (entry === null) return ok('moved');
  return ok(entry.id === id ? 'registered' : 'other-id');
};

const markerRepoReady = (deps: Deps, layout: Layout) =>
  requireStateRepoReady(deps, layout.stateDir, [stateRel.nodeJson], commands.init);

/** The marker path is a file or it is absent, and the marker is not from a newer version. */
const repairOf = async (deps: Deps, layout: Layout): Promise<CliResult<Repair>> => {
  const state = await deps.fs.stat(layout.stateDir);
  if (!state.ok) return state;
  if (state.value === null) return ok({ kind: 'folder' });
  const marker = await deps.fs.stat(layout.nodeJson);
  if (!marker.ok) return marker;
  if (marker.value !== null && marker.value !== 'file') {
    return safetyRefusal(
      `${layout.nodeJson} is not a plain file, so ${program} does not write it`,
      `Move ${layout.nodeJson} away, then run "${commandText(commands.init)}" again.`,
    );
  }
  const { state: found, text } = await readFileState(deps, layout.nodeJson, parseJsonText, STATE_SPEC);
  if (found.kind === 'valid' || found.kind === 'older') return ok({ kind: 'none' });
  if (found.kind === 'newer') {
    return safetyRefusal(`${STATE_LABEL} is from a newer version`, `Upgrade ${program}, then run "${commandText(commands.init)}" again.`);
  }
  if (found.kind === 'unsafe' || (found.kind !== 'missing' && text === null)) return refuse(found, STATE_LABEL);
  const accepted = await requireGitAccepts(deps, layout.stateDir, commands.init);
  if (!accepted.ok) return accepted;
  const top = await requireWorkTreeTop(deps, layout.stateDir, dirs.state);
  if (!top.ok) return top;
  const ready = await markerRepoReady(deps, layout);
  return ready.ok ? ok({ kind: 'marker', previous: text }) : ready;
};

/** Every check. It writes nothing. */
const checkExisting = async (
  deps: Deps,
  options: InitOptions,
  indexPath: string,
  home: string,
  registry: RecipeRegistry,
): Promise<CliResult<Checked>> => {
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
  const registration = await registrationOf(deps, indexPath, home, config.value.core.node.id);
  if (!registration.ok) return registration;
  const repair = await repairOf(deps, root.value.layout);
  if (!repair.ok) return repair;
  return ok({
    root: root.value,
    config: config.value,
    registration: registration.value,
    repair: repair.value,
    warnings: [
      ...root.value.warnings,
      ...(await sameIdWarnings(deps, indexPath, home, config.value.core.node.id)),
    ],
  });
};

/** The state files for a folder or marker repair. A marker repair records no template file version. */
const stateFilesFor = (
  config: FactoryConfig, rendered: SetupTexts, kind: 'folder' | 'marker',
): CliResult<readonly StateFile[]> => {
  const templates = blockTemplatesFor(blockInputOf(config, rendered));
  const worker = workerTextOf(templates);
  return worker.ok ? stateFilesOf(templates, worker.value, queueKeyOf(config.entry), kind) : worker;
};

const markerTextOf = (stateFiles: readonly StateFile[]): CliResult<string> => {
  const marker = stateFiles.find((file) => file.rel === stateRel.nodeJson);
  return marker === undefined ? failure(`the ${roles.node} state holds no marker`) : ok(marker.text);
};

/** What the run writes. Nothing is written before the plan is complete. */
interface Plan {
  readonly stateFiles: readonly StateFile[];
  readonly marker: string | null;
}

const planOf = (checked: Checked, setup: SetupTexts): CliResult<Plan> => {
  const { config, repair } = checked;
  let stateFiles: readonly StateFile[] = [];
  let marker: string | null = null;
  if (repair.kind !== 'none') {
    const made = stateFilesFor(config, setup, repair.kind);
    if (!made.ok) return made;
    stateFiles = made.value;
    if (repair.kind === 'marker') {
      const text = markerTextOf(made.value);
      if (!text.ok) return text;
      marker = text.value;
    }
  }
  return ok({ stateFiles, marker });
};

/** What the writes of `init` up to the marker commit made: whether the state repo holds a commit of it, and the warnings. */
interface Written {
  readonly committed: boolean;
  readonly warnings: readonly string[];
}

/**
 * Write the plan: the state folder or the marker, then the entry in the factory list, then the marker commit. A step that fails
 * undoes the steps before it. The marker commit comes after the entry in the factory list, so a run that fails keeps the list entry
 * if its write worked.
 */
const applyWrites = async (
  deps: Deps, checked: Checked, plan: Plan, indexPath: string, checkLock: CheckLock = noLock,
): Promise<CliResult<Written>> => {
  const { config, repair, root } = checked;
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
  const checkHeld = saveUndoCheck(deps, null, journal, checkLock);
  if (marker.value !== null) {
    const ready = await beforeSaveWrite(deps, marker.value, checkLock);
    if (!ready.ok) return ready;
  }

  const undoMarker = async (cause: CliError): Promise<CliResult<never>> => {
    const back = await undoSave(deps, { home: layout.home, plan: marker.value, journal, cause, checkLock });
    return err(back.error);
  };
  const abort = (cause: CliError): Promise<CliResult<never>> => marker.value === null ? rollback(cause) : undoMarker(cause);
  if (marker.value !== null) {
    const wrote = await writeSave(deps, marker.value, journal, checkLock);
    if (!wrote.ok) return abort(wrote.error);
  }

  let committed = false;
  const warnings: string[] = [];
  if (repair.kind === 'folder') {
    const staging = stagingDirOf(layout.home, deps.pid);
    undo.push(() => deps.fs.remove(staging));
    const made = await makeStateFolder(deps, layout, staging, plan.stateFiles);
    if (!made.ok) return rollback(made.error);
    newState = true;
    committed = made.value.committed;
    warnings.push(...made.value.warnings);
    if (!committed) {
      warnings.push(`No git identity: the first commit of ${dirs.state} was not made. Set user.name and user.email, then commit there.`);
    }
  }

  const held = await checkHeld();
  if (!held.ok) return abort(held.error);
  const recorded = await recordNode(deps, indexPath, {
    home: layout.home,
    id,
    projects: config.recipe.projects.map((project) => project.path),
  });
  if (!recorded.ok) {
    return abort(failure(recorded.error,
      `Fix the cause, then run "${commandText(commands.init)}" again. A second run works in the same folder.`).error);
  }
  // An entry that is saved with only its lock file left counts as written: the run keeps its work and warns.
  if (recorded.value.warning !== null) warnings.push(recorded.value.warning);

  if (marker.value !== null) {
    const land = await landSave(deps, marker.value, journal, checkLock);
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
        ]));
      }
      warnings.push(`${back.error.message} ${back.error.hint ?? ''}`.trim());
    }
  }
  return ok({ committed, warnings });
};

/**
 * Write the plan. A state folder that was there can have another writer, so the writes up to the marker commit run inside the state
 * lock when the run writes the marker: a lock that another writer holds for the whole wait stops the run (exit 1, the message names
 * the lock) before the first write.
 */
const applyExisting = async (
  deps: Deps,
  checked: Checked,
  plan: Plan,
  indexPath: string,
): Promise<CliResult<Written>> => {
  return checked.repair.kind === 'marker'
    ? withStateLock(deps, checked.root.layout, (checkLock) => applyWrites(deps, checked, plan, indexPath, checkLock))
    : applyWrites(deps, checked, plan, indexPath);
};

const writtenNames = (repair: Repair): readonly string[] =>
  ({ none: [], marker: [STATE_LABEL], folder: [`${dirs.state}/`] })[repair.kind];

const existingOf = (registration: Registration, repair: Repair): string => {
  if (registration !== 'registered') return registration;
  return repair.kind === 'none' ? 'registered' : repair.kind;
};

/**
 * `init` for a folder that holds both config files. Every check comes before the first write. The run changes nothing else
 * than what the state of the folder needs: it never writes `factory.yaml`, the root `.gitignore`, the setup texts or the blocks of the coordinator text.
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
  const { config, root, registration } = checked.value;
  const id = config.core.node.id;
  const registered = registration === 'registered';

  const setup = await readSetupTexts(deps, root.layout, commands.init);
  if (!setup.ok) return setup;
  // The hook settings come after the last write. The check of their target comes before the first write.
  const idleCompaction = config.core.session.idle_compaction;
  const target = await checkHookTarget(deps, home, idleCompaction);
  if (!target.ok) return target;
  const plan = planOf(checked.value, setup.value);
  if (!plan.ok) return plan;

  const applied = await applyExisting(deps, checked.value, plan.value, indexPath);
  if (!applied.ok) return applied;
  // The root is registered. A failure of the hook settings leaves it, and a second run of init finishes the step.
  const hook = await writeHookSettings(deps, home, idleCompaction);
  if (!hook.ok) {
    return err(withErrorFacts(hook.error, applied.value.warnings));
  }
  if (registered && options.json !== true) await runHomeTrust(deps, home, config.core.session.agent);

  const written = [
    ...writtenNames(checked.value.repair),
    ...hook.value,
  ];
  const warnings = [...checked.value.warnings, ...applied.value.warnings];
  const headline = registered
    ? `The ${roles.node} "${id}" in ${home} is registered.`
    : `Registered the ${roles.node} "${id}" in ${home}.`;
  const lines: readonly OutLine[] = [
    { level: 'text', text: headline },
    ...written.map((name): OutLine => ({ level: 'text', text: `  ${name}` })),
    { level: 'text', text: `Next: run "${commandText(commands.doctor)} ${flagText(flags.home)} ${home}".` },
  ];
  return ok({
    lines,
    json: {
      schema: schemaIds.init,
      home,
      nodeId: id,
      existing: existingOf(registration, checked.value.repair),
      files: written,
      committed: applied.value.committed,
      rootCommitted: false,
      warnings,
    },
    warnings,
    failed: false,
  });
};
