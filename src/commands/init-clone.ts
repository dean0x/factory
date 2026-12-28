import { basename, join, resolve } from 'node:path';
import { failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import {
  classifyOrigin,
  parseCloneUrl,
  withoutUserPart,
  type FileUrl,
  type OriginClass,
  type RemoteUrl,
} from '../core/clone-url.js';
import type { Deps } from '../core/deps.js';
import { cloneIsUnchanged, gitClone, isWorkTreeRoot, originUrlOf } from '../core/git.js';
import { comparable, missingFolders, realPathOf } from '../core/paths.js';
import { describeProjectPathIssue, projectPathIssue } from '../core/project-path.js';
import { err, ok } from '../core/result.js';
import { commandText, program, type CommandName } from '../names.js';

export const MAX_PROJECTS = 100;

/** A project of the command, planned before any clone. */
export interface PlannedProject {
  /** The path of the project: the name of its folder in the root. */
  readonly name: string;
  /** The folder of the project in the root. */
  readonly target: string;
  /** What git clones from: a URL, or a folder of this machine. */
  readonly from: string;
  /** True when the folder is a clone of the repo already, so no clone runs. */
  readonly present: boolean;
  /** How the origin of the repo is sorted. The url of the project and its local source follow from it. */
  readonly origin: OriginClass;
  /** The folder of this machine that the clone starts from. It is null for a URL, and for a folder that is in the root. */
  readonly oldFolder: string | null;
}

/** The last sentence of a remedy line of the project rules. It names the command that ran, so a person need not guess it. */
const runAgain = (command: CommandName): string => `Then run "${commandText(command)}" again.`;

/**
 * The project path rule (design 4.3): the name of the folder is one name that the root does not keep for itself.
 * A name that breaks the rule is a usage error (exit 2), before any clone.
 */
const checkProjectName = (name: string, command: CommandName): CliResult<void> => {
  const issue = projectPathIssue(name);
  if (issue === null) return ok(undefined);
  return usageError(
    `the project folder name "${name}" ${describeProjectPathIssue(issue)}`,
    `Use one folder name that is not reserved: rename the repo or the folder. ${runAgain(command)}`,
  );
};

/** True when `target` is a work tree whose origin is the repo of `from`. The user part of a URL does not count. */
const isPresentClone = async (deps: Deps, from: string, target: string): Promise<boolean> => {
  const kind = await deps.fs.stat(target);
  if (!kind.ok || kind.value !== 'dir' || !(await isWorkTreeRoot(deps, target))) return false;
  const origin = await originUrlOf(deps, target);
  return origin !== null && withoutUserPart(origin) === withoutUserPart(from);
};

/** The count of the projects of one command: the repos that it found and the values of the project flag. */
export const checkProjectCount = (count: number, command: CommandName): CliResult<void> =>
  count > MAX_PROJECTS
    ? usageError(
        `at most ${MAX_PROJECTS} projects are allowed`,
        `Remove projects until ${MAX_PROJECTS} or fewer remain. ${runAgain(command)}`,
      )
    : ok(undefined);

/** The plan of a project that a URL names. The origin of the clone is the URL. */
const planUrlProject = async (
  deps: Deps,
  home: string,
  { url, name }: RemoteUrl | FileUrl,
  command: CommandName,
): Promise<CliResult<PlannedProject>> => {
  const named = checkProjectName(name, command);
  if (!named.ok) return named;
  const target = join(home, name);
  const present = await isPresentClone(deps, url, target);
  return ok({ name, target, from: url, present, origin: classifyOrigin(url), oldFolder: null });
};

/**
 * The plan of a project that is a work tree of this machine. The clone starts from the origin of the work tree. A work tree with no
 * origin, or with a path as its origin, is cloned from its folder. A work tree that is the folder in the root already is not cloned.
 */
const planLocalProject = async (
  deps: Deps,
  home: string,
  argument: string,
  command: CommandName,
): Promise<CliResult<PlannedProject>> => {
  const absolute = resolve(deps.cwd, argument);
  if (!(await isWorkTreeRoot(deps, absolute))) {
    return usageError(
      `${argument} is not the top folder of a git work tree`,
      `Name the top folder of a git work tree, or use a repo URL. ${runAgain(command)}`,
    );
  }
  const real = await realPathOf(deps, absolute);
  if (!real.ok) return real;
  const originUrl = await originUrlOf(deps, absolute);
  const origin = classifyOrigin(originUrl);
  const name = origin.kind === 'other' ? basename(real.value) : origin.name;
  const named = checkProjectName(name, command);
  if (!named.ok) return named;
  const from = originUrl === null || origin.kind === 'other' ? real.value : originUrl;
  const target = join(home, name);

  const targetReal = await realPathOf(deps, target);
  if (!targetReal.ok) return targetReal;
  if (comparable(deps, targetReal.value) === comparable(deps, real.value)) {
    return ok({ name, target, from, present: true, origin, oldFolder: null });
  }
  const present = await isPresentClone(deps, from, target);
  return ok({ name, target, from, present, origin, oldFolder: real.value });
};

/**
 * Decide, with no write, what each project of the command is and where its folder is: `<root>/<name>`. A project is a URL
 * or a git work tree of this machine. A target that is a clone of the same repo is reused. This function writes nothing. `command` is
 * the command that runs: the remedy line of a refused project names it.
 */
export const planProjects = async (
  deps: Deps,
  home: string,
  projects: readonly string[],
  command: CommandName,
): Promise<CliResult<readonly PlannedProject[]>> => {
  const counted = checkProjectCount(projects.length, command);
  if (!counted.ok) return counted;
  const root = resolve(deps.cwd, home);
  const planned: PlannedProject[] = [];
  for (const argument of projects) {
    const parsed = parseCloneUrl(argument);
    const project =
      parsed.kind === 'local'
        ? await planLocalProject(deps, root, argument, command)
        : await planUrlProject(deps, root, parsed, command);
    if (!project.ok) return project;
    planned.push(project.value);
  }
  return ok(planned);
};

/** A project as `factory.yaml` lists it. */
export interface ListedProject {
  readonly id: string;
  /** The name of the folder of the project in the root. */
  readonly path: string;
  readonly url?: string | undefined;
}

/** What `init` does with the projects of a received factory. */
export interface ReceivedProjects {
  /** The projects that `init` clones, or reuses when the folder is a clone of the repo already. */
  readonly planned: readonly PlannedProject[];
  /** One warning for each project that `init` does not clone, with the folder to fill. */
  readonly warnings: readonly string[];
}

const notClonedWarning = (project: ListedProject, target: string, why: string): string =>
  `The project ${project.id} ${why}, so ${program} does not clone it. Put a clone of its repo into ${target}.`;

/** True when the folder of a file URL is on this machine. */
const sourceIsHere = async (deps: Deps, path: string): Promise<CliResult<boolean>> => {
  const kind = await deps.fs.stat(path);
  return kind.ok ? ok(kind.value === 'dir') : kind;
};

/**
 * Decide, with no write, what `init` does with each project of a received factory. The folder of a project is
 * `<root>/<path>`. A project with the URL of a host is cloned, when its folder is not a clone of the repo already. A project with a
 * file URL is cloned when its folder is missing and the source is on this machine. For each other project
 * with no folder, a warning names the folder to fill. This function writes nothing.
 */
export const planReceivedProjects = async (
  deps: Deps,
  home: string,
  projects: readonly ListedProject[],
  command: CommandName,
): Promise<CliResult<ReceivedProjects>> => {
  const counted = checkProjectCount(projects.length, command);
  if (!counted.ok) return counted;
  const root = resolve(deps.cwd, home);
  const planned: PlannedProject[] = [];
  const warnings: string[] = [];
  for (const project of projects) {
    const target = join(root, project.path);
    const plan = (url: string, present: boolean): void => {
      planned.push({ name: project.path, target, from: url, present, origin: classifyOrigin(url), oldFolder: null });
    };
    const parsed = project.url === undefined ? null : parseCloneUrl(project.url);
    if (parsed?.kind === 'remote') {
      plan(parsed.url, await isPresentClone(deps, parsed.url, target));
      continue;
    }
    const kind = await deps.fs.stat(target);
    if (!kind.ok) return kind;
    if (kind.value !== null) continue;
    const source = parsed?.kind === 'file' ? parsed : null;
    const here = source === null ? ok(false) : await sourceIsHere(deps, source.path);
    if (!here.ok) return here;
    if (source !== null && here.value) plan(source.url, false);
    else warnings.push(notClonedWarning(project, target, parsed === null ? 'has no URL' : 'has a URL that works on one machine only'));
  }
  return ok({ planned, warnings });
};

/** The paths that a removal step removed, and the paths that it could not remove, each with its reason. */
interface Removal {
  readonly removed: readonly string[];
  readonly stuck: readonly string[];
}

const removeEach = async <T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  remove: (item: T) => Promise<CliResult<void>>,
): Promise<Removal> => {
  const removed: string[] = [];
  const stuck: string[] = [];
  for (const item of items) {
    const path = pathOf(item);
    const result = await remove(item);
    if (result.ok) removed.push(path);
    else stuck.push(`${path} (${result.error.message})`);
  }
  return { removed, stuck };
};

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** A clone that this run made. */
export interface MadeClone {
  /** What git cloned from. */
  readonly from: string;
  readonly target: string;
  /** True when an empty folder was there before the clone. The undo keeps this folder. */
  readonly folderWasThere: boolean;
}

/** Remove what a folder holds, and keep the folder. */
const emptyFolder = async (deps: Deps, folder: string): Promise<CliResult<void>> => {
  const names = await deps.fs.list(folder);
  if (!names.ok) return names;
  for (const name of names.value) {
    const removed = await deps.fs.remove(join(folder, name));
    if (!removed.ok) return removed;
  }
  return ok(undefined);
};

/** Remove a clone of this run. A clone that got other files or commits after `git clone` stays whole. */
const removeClone = async (deps: Deps, { target, folderWasThere }: MadeClone): Promise<CliResult<void>> => {
  const unchanged = await cloneIsUnchanged(deps, target);
  if (!unchanged.ok) return unchanged;
  if (!unchanged.value) return failure('it holds changes that this run did not make');
  return folderWasThere ? emptyFolder(deps, target) : deps.fs.remove(target);
};

/**
 * Undo what this run made, after a later step failed: the clones in `made`, then the folders in `folders` (the deepest
 * first) when they are empty. Only these paths are removed, so a folder that was there before the run stays.
 * A clone with changes that this run did not make stays too. The message names each path that was removed, and each path that stays.
 */
export const undoClones = async (
  deps: Deps,
  made: readonly MadeClone[],
  folders: readonly string[],
  cause: CliError,
): Promise<CliResult<never>> => {
  if (made.length === 0 && folders.length === 0) return err(cause);
  const clones = await removeEach(made, ({ target }) => target, (clone) => removeClone(deps, clone));
  const emptied = await removeEach(folders, (folder) => folder, (folder) => deps.fs.removeEmptyDir(folder));
  const notes = [
    ...(clones.removed.length === 0
      ? []
      : [`Removed the ${plural(clones.removed.length, 'clone', 'clones')} that this run made: ${clones.removed.join(', ')}.`]),
    ...(clones.stuck.length === 0 ? [] : [`These clones could not be removed: ${clones.stuck.join('; ')}.`]),
    ...(emptied.removed.length === 0
      ? []
      : [`Removed the ${plural(emptied.removed.length, 'folder', 'folders')} that this run made: ${emptied.removed.join(', ')}.`]),
    ...(emptied.stuck.length === 0 ? [] : [`These folders could not be removed: ${emptied.stuck.join('; ')}.`]),
  ];
  return err({ ...cause, message: `${cause.message.replace(/\.$/, '')}. ${notes.join(' ')}` });
};

/**
 * Make the root and the folders above it that do not exist, so that the clones go into a folder that this run made, and
 * so that the undo can remove it. The result is the folders that this run made, the deepest first. When a folder
 * cannot be made, the folders made before it are removed again.
 */
export const makeRootFolders = async (deps: Deps, home: string): Promise<CliResult<readonly string[]>> => {
  const missing = await missingFolders(deps, resolve(deps.cwd, home));
  if (!missing.ok) return missing;
  const made: string[] = [];
  for (const folder of [...missing.value].reverse()) {
    const result = await deps.fs.mkdir(folder);
    if (!result.ok) return undoClones(deps, [], made, result.error);
    made.unshift(folder);
  }
  return ok(made);
};

/**
 * Clone each repo that is not there yet. Git clones into a folder that is not there or is empty, and refuses any other. Two projects
 * with one repo and one folder share one clone. The result is the clones that this run made. When a clone fails, the clones that this
 * run made before it, and the empty folders in `folders`, are removed again.
 */
export const runClones = async (
  deps: Deps,
  projects: readonly PlannedProject[],
  folders: readonly string[],
): Promise<CliResult<readonly MadeClone[]>> => {
  const made: MadeClone[] = [];
  for (const { from, target, present } of projects) {
    if (present || made.some((clone) => clone.target === target && clone.from === from)) continue;
    const before = await deps.fs.lstat(target);
    if (!before.ok) return undoClones(deps, made, folders, before.error);
    const cloned = await gitClone(deps, from, target);
    if (!cloned.ok) return undoClones(deps, made, folders, cloned.error);
    made.push({ from, target, folderWasThere: before.value !== null });
  }
  return ok(made);
};
