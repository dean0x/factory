import { relative } from 'node:path';
import { sha256Hex } from '../blocks/managed.js';
import { inspectBlocks, malformedStep } from '../blocks/status.js';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import { loadConfig, settleLocalMode } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import type { GuardReadState } from '../core/guard-records.js';
import { guardReadOf } from '../core/guard-source.js';
import { warnInstructionFiles } from '../core/instruction-files.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { shellWord } from '../core/shell-word.js';
import { isTmuxNewEnough, MIN_TMUX, onPath, tmuxVersionOf, toolNames } from '../core/tools.js';
import { isGuardOn } from '../guards/effective.js';
import { requireSession } from '../launch/tmux-run.js';
import {
  blockNames,
  capitalize,
  commands,
  commandLines,
  commandText,
  dirs,
  flags,
  flagText,
  guardIds,
  mergeBlockNames,
  overwriteCommand,
  program,
  roles,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf } from '../state/layout.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import { planBlock, type BlockPlan } from '../upgrade/plan.js';
import { writeBlockPlans } from '../upgrade/render.js';
import { requireRootClean, rootNotices, scanRoot } from './root-content.js';

/**
 * The steps that come before every launch of a session, after the root checks: the tools that the launch needs, and the
 * managed blocks. `start` uses them. A command that starts a worker pane uses `prepareLaunch`, which makes
 * the same steps in the order of `start`.
 */

const MIN_TMUX_TEXT = `${MIN_TMUX.major}.${MIN_TMUX.minor}`;

/** The end of the note of a dry run of `start`, which a real run of the same command renders again. */
const RENDERED_BY_REAL_RUN = 'A real run renders it again.';

/** The tools that a launch needs. A real run also reads the version of tmux. A dry run starts no tmux command for it. */
export const toolProblems = async (deps: Deps, readVersion: boolean): Promise<readonly string[]> => {
  const problems: string[] = [];
  if (!(await onPath(deps, toolNames.tmux))) {
    problems.push(`${toolNames.tmux} is not on PATH. Install ${toolNames.tmux} ${MIN_TMUX_TEXT} or newer`);
  } else if (readVersion) {
    const version = await tmuxVersionOf(deps);
    if (version === null) {
      problems.push(`cannot read the version of ${toolNames.tmux}`);
    } else if (!isTmuxNewEnough(version)) {
      problems.push(
        `${toolNames.tmux} ${version.major}.${version.minor} is too old. ${capitalize(program)} needs ${toolNames.tmux} ${MIN_TMUX_TEXT} or newer`,
      );
    }
  }
  if (!(await onPath(deps, toolNames.claude))) problems.push(`${toolNames.claude} is not on PATH`);
  return problems;
};

/** A fault in the prefix store is exit 4 with the doctor remedy, for every guard value. */
export const prefixStoreFault = (guards: GuardReadState): CliResult<void> => {
  if (guards.fault === null) return ok(undefined);
  const hint = `Run "${commandText(commands.doctor)}" to check the guard store.`;
  return safetyRefusal(guards.fault, guards.remedy === null ? hint : `${hint} ${guards.remedy}`);
};

/**
 * A launch uses only the prefix whose exact text the owner confirmed. A store fault stops every launch: with a fault every guard is
 * on. While the guard of the safety block is off, a prefix that differs from its record is no stop. The value is true only when this
 * call compared the prefix with a record.
 */
export const requireConfirmedPrefix = (config: FactoryConfig, guards: GuardReadState): CliResult<boolean> => {
  const store = prefixStoreFault(guards);
  if (!store.ok) return store;
  if (!isGuardOn(guards.values, guardIds.safetyBlock) || guards.prefix === null) return ok(false);
  return guards.prefix.hash === sha256Hex(config.core.owner.prefix)
    ? ok(true)
    : safetyRefusal(`the ${roles.owner} prefix differs from its record`, `Run "${commandText(commandLines.guardConfirm)}" to confirm the ${roles.owner} prefix.`);
};

/** The coordinator starts in its folder. Without the folder, tmux would start the session in another one. */
export const requireCoordinatorFolder = async (deps: Deps, home: string): Promise<CliResult<void>> => {
  const kind = await deps.fs.stat(layoutOf(home).coordinatorDir);
  if (!kind.ok) return kind;
  return kind.value === 'dir'
    ? ok(undefined)
    : safetyRefusal(`the folder ${dirs.coordinator} is missing`, `Run "${overwriteCommand(blockNames.context)}" to make it with its text file.`);
};

/** The note for a block that a launch leaves as it is, or none when the block needs no note. */
const staysNote = ({ action, template: { name } }: BlockPlan): readonly string[] => {
  switch (action) {
    case 'current':
    case 'owner-text':
    case 'render':
      return [];
    case 'skip-edited': {
      const remedy = mergeBlockNames.includes(name)
        ? `Run "${commandText(commands.upgrade)}" to check for updates.`
        : `Run "${overwriteCommand(name)}" to replace it.`;
      return [`The block ${name} was edited, so it stays. ${remedy}`];
    }
    case 'skip-missing':
      return [`The block ${name} is missing. Run "${overwriteCommand(name)}" to add it.`];
    default:
      return [`The block ${name} stays. Run "${commandText(commands.upgrade)}" to update it.`];
  }
};

/**
 * The managed blocks at a launch. An intact block of the current version that differs from the text of the package is rendered again,
 * with one notice. A dry run writes nothing, and its note ends with `renderedBy`: the sentence that says which command renders the
 * block. A block that was edited, is missing or has another version stays, and a note names the command for it. A link in the path of
 * a file is a stop, and so is a file that can not be read as blocks. The value is the notes, which a real run prints as warnings.
 */
export const renderRoleBlocks = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  dryRun: boolean,
  renderedBy: string = RENDERED_BY_REAL_RUN,
): Promise<CliResult<readonly string[]>> => {
  const layout = layoutOf(home);
  const plain = await requireNoLinks(deps, home, [layout.claudeMd, layout.workerMd]);
  if (!plain.ok) return plain;
  const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }));
  const statuses = await inspectBlocks(deps, home, templates);
  for (const status of statuses) {
    if (status.kind !== 'malformed') continue;
    const file = relative(home, status.file);
    return safetyRefusal(
      `the block ${status.template.name} in ${file} can not be read: ${status.message}`,
      `${malformedStep(status.unread, file)}, then run "${commandText(commands.doctor)}".`,
    );
  }
  const plans = statuses.map((status) => planBlock(status, false));
  const changes = plans.filter((plan) => plan.action === 'render');
  const names = `The managed block${changes.length === 1 ? '' : 's'} ${changes.map((plan) => plan.template.name).join(', ')}`;
  const notes = plans.flatMap(staysNote);
  if (dryRun) {
    return ok(changes.length === 0 ? notes : [...notes, `${names} ${changes.length === 1 ? 'is' : 'are'} out of date. ${renderedBy}`]);
  }
  for (const note of notes) deps.warn(note);
  if (changes.length === 0) return ok(notes);
  const written = await writeBlockPlans(deps, home, changes, commands.start);
  if (!written.ok) return written;
  deps.warn(`${names} ${changes.length === 1 ? 'was' : 'were'} rendered again, because the package or a setting changed the text.`);
  return ok(notes);
};

/**
 * The end of the note for a block that is out of date: a command that starts a worker does not render it. `start` does,
 * and so does `reboot` outside the session, because it starts the coordinator with the steps of `start`.
 */
const RENDERED_BY_START =
  `A command that starts a ${roles.worker} does not render it again. "${commandText(commands.start)}" does, ` +
  `and so does "${commandText(commands.reboot)}" outside the session.`;

/**
 * The checks of the root and of the tools, as `start` makes them. A failing root check is a stop (exit 4) with one remedy
 * line, a warning is printed, and nothing changes. The owner accepts a change of the setup text with `start` or `upgrade`:
 * this command asks nothing about it. The managed blocks are never rendered again here: a block that is out of
 * date gives a warning, and `start` or a `reboot` outside the session renders it.
 */
export const requireLaunchReady = async (
  deps: Deps, home: string, config: FactoryConfig, guards: GuardReadState,
): Promise<CliResult<readonly string[]>> => {
  const scan = await scanRoot(deps, home, config);
  for (const notice of rootNotices(scan)) deps.warn(notice);
  const clean = requireRootClean(scan);
  if (!clean.ok) return clean;
  const confirmed = requireConfirmedPrefix(config, guards);
  if (!confirmed.ok) return confirmed;
  const notes = await renderRoleBlocks(deps, home, config, true, RENDERED_BY_START);
  if (!notes.ok) return notes;
  const problems = await toolProblems(deps, true);
  if (problems.length > 0) {
    return failure(
      problems.join('. '),
      `Run "${commandText(commands.doctor)} ${flagText(flags.home)} ${shellWord(home)}" to check the tools.`,
    );
  }
  return notes;
};

/** The config of a factory folder that passed the checks before a launch, and the notes of the local file. */
export interface Prepared {
  readonly config: FactoryConfig;
  readonly guards: GuardReadState;
  /** The deps for every later step of the launch: they give each site the guard values of `guards`, from the one read of the checks. */
  readonly deps: Deps;
  /** Notes for a launch that does not render the blocks. A render supplies its own notices. */
  readonly launchNotes: readonly string[];
  readonly notes: readonly string[];
}

/**
 * The checks of a command that starts a pane, up to the tmux session, in this order: the warning about instruction files, the
 * config, the local mode, the root and the tools (exit 4, and nothing changes). A command that has no session to check yet
 * (`reboot` with no session) uses this one, and `prepareLaunch` adds the session check.
 */
export const prepareRoot = async (base: Deps, home: string, registry: RecipeRegistry): Promise<CliResult<Prepared>> => {
  // The warning about instruction files comes before any change or launch, and it never stops the command.
  await warnInstructionFiles(base, home);
  const loaded = await loadConfig(base, home, registry);
  if (!loaded.ok) return loaded;
  const config = loaded.value;
  const notes = await settleLocalMode(base, home, true);
  if (!notes.ok) return notes;
  // One read of the guard values serves the checks, the role text and every later step of the launch.
  const { deps, state: guards } = await guardReadOf(base, home, config, 'always');
  const ready = await requireLaunchReady(deps, home, config, guards);
  if (!ready.ok) return ready;
  return ok({ config, guards, deps, launchNotes: ready.value, notes: notes.value });
};

/**
 * Everything that a command that starts a pane checks before its own checks: the checks of `prepareRoot`, then the tmux session of
 * the node (exit 3). `again` is the command line that a person runs again after a fix.
 */
export const prepareLaunch = async (
  deps: Deps,
  home: string,
  registry: RecipeRegistry,
  again: string,
): Promise<CliResult<Prepared>> => {
  const prepared = await prepareRoot(deps, home, registry);
  if (!prepared.ok) return prepared;
  for (const note of prepared.value.launchNotes) deps.warn(note);
  const session = await requireSession(deps, prepared.value.config.core.node.id, home, again);
  return session.ok ? prepared : session;
};
