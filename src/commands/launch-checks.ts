import { relative } from 'node:path';
import { inspectBlocks, malformedStep } from '../blocks/status.js';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import { loadConfig, settleLocalMode } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { shellWord } from '../core/shell-word.js';
import { isTmuxNewEnough, MIN_TMUX, onPath, tmuxVersionOf, toolNames } from '../core/tools.js';
import { tmuxFolderWord } from '../launch/tmux.js';
import { requireSession } from '../launch/tmux-run.js';
import {
  blockNames,
  capitalize,
  commands,
  commandText,
  dirs,
  flags,
  flagText,
  mergeBlockNames,
  overwriteCommand,
  places,
  program,
  roles,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf } from '../state/layout.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import { planBlock, type BlockPlan } from '../upgrade/plan.js';
import { writeBlockPlans } from '../upgrade/render.js';
import { withOwnProxies } from '../workers/launch.js';
import { reportRoot, scanRoot } from './root-content.js';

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

/** Every window of a session starts in the coordinator folder, and tmux can not take each name of a folder. No call is made. */
export const requireSessionPath = (home: string): CliResult<void> => {
  const folder = layoutOf(home).coordinatorDir;
  return tmuxFolderWord(folder).ok
    ? ok(undefined)
    : safetyRefusal(
        `cannot start a session in ${folder}: the session would start in another folder`,
        `Use a ${places.folder} with no "##[" in its path. Then run "${commandText(commands.start)}" again.`,
      );
};

/** The coordinator starts in its folder. Without the folder, tmux would start the session in another one. */
export const requireCoordinatorFolder = async (deps: Deps, home: string): Promise<CliResult<void>> => {
  const named = requireSessionPath(home);
  if (!named.ok) return named;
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
 * The checks of the root and of the tools, as `start` makes them. A finding of the root checks is printed (`reportRoot`), and nothing
 * changes. The managed blocks are never rendered again here: a block that is out of
 * date gives a warning, and `start` or a `reboot` outside the session renders it.
 */
export const requireLaunchReady = async (
  deps: Deps, home: string, config: FactoryConfig,
): Promise<CliResult<readonly string[]>> => {
  const root = reportRoot(deps, await scanRoot(deps, home, config));
  if (!root.ok) return root;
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
  /** Notes for a launch that does not render the blocks. A render supplies its own notices. */
  readonly launchNotes: readonly string[];
  readonly notes: readonly string[];
}

/**
 * The checks of a command that starts a pane, up to the tmux session, in this order: the config, the local mode, the root and the
 * tools. The config that it gives names a proxy only when the local file is the own file of the user (`withOwnProxies`). A command that
 * has no session to check yet (`reboot` with no session) uses this one, and `prepareLaunch` adds the session check.
 */
export const prepareRoot = async (deps: Deps, home: string, registry: RecipeRegistry): Promise<CliResult<Prepared>> => {
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const config = loaded.value;
  const notes = await settleLocalMode(deps, home, true);
  if (!notes.ok) return notes;
  const ready = await requireLaunchReady(deps, home, config);
  if (!ready.ok) return ready;
  return ok({ config: await withOwnProxies(deps, home, config), launchNotes: ready.value, notes: notes.value });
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
