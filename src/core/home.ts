import { dirname, join, resolve } from 'node:path';
import { failure, safetyRefusal, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { actionTreeWords, commands, commandText, env, files, flags, flagText, homeIndex, places, program, roles, treeReasons, type CommandText } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { parseJsonText, STATE_LABEL, STATE_SPEC } from '../state/load.js';
import { readFileState } from '../migrate/inspect.js';
import type { Deps } from './deps.js';
import { deepestListedRootOf, entryOfHome, findHomeInIndex, homeHoldingFolder, indexPathOf, listedRootIn, readHomeIndex } from './home-index.js';
import { folderKeyOf, isInUserClaudeFolder, isWrittenInside, realPathOf, requireOutsideUserClaudeFolder } from './paths.js';
import { err, ok, type Err, type Result } from './result.js';

const MAX_WALK_LEVELS = 64;
const noFactoryHome = Symbol('noFactoryHome');

/** True only when the home search finds no Factory folder. */
export const isMissingHome = (error: CliError): boolean => noFactoryHome in error;

/** The oldest schema version of the config file. Only `upgrade` may count such a file with no entry. */
const OLDEST_SCHEMA = 1;

/** The nearest config file from `startDir` up to the file-system root, or null. */
export const findNearestConfig = async (deps: Deps, startDir: string): Promise<CliResult<string | null>> => {
  let dir = startDir;
  for (let level = 0; level < MAX_WALK_LEVELS; level += 1) {
    const candidate = join(dir, files.config);
    const kind = await deps.fs.stat(candidate);
    if (!kind.ok) return kind;
    if (kind.value === 'file') return ok(candidate);
    const parent = dirname(dir);
    if (parent === dir) return ok(null);
    dir = parent;
  }
  return ok(null);
};

/**
 * How the node home was found: from a tree walk, the home flag, the environment, the current folder,
 * a parent folder, or the home index. An environment home that is the current folder counts as the current folder.
 */
export type HomeSource = 'tree' | 'flag' | 'env' | 'cwd' | 'ancestor' | 'index';

export interface LocatedHome {
  readonly home: string;
  readonly source: HomeSource;
  /** True when the factory list has no entry for the folder, and it counts only by the exception of `upgrade`. */
  readonly unregistered: boolean;
}

/** The node id that a config file states, and the version of its schema. */
export interface NodeIdentity {
  readonly id: string;
  readonly schema: number;
}

/**
 * Reads the node id of the config file in a folder. The command layer gives the reader, so that the core imports
 * nothing from the config. The error is the reason when the file gives no id.
 */
export type NodeIdReader = (deps: Deps, home: string) => Promise<Result<NodeIdentity, string>>;

export interface LocateOptions {
  /**
   * `upgrade` only: a folder that the factory list does not list counts when its config has schema 1 and the home
   * flag names it. The caller must get the consent of the owner before it writes.
   */
  readonly allowUnregisteredSchema1?: boolean;
  /** The explicit home argument names a target of a tree walk, not a home flag. */
  readonly tree?: boolean;
  /** A tree target whose real path has already passed the path checks. */
  readonly checkedRealHome?: boolean;
}

/** Why a config file does not count. The message and the remedy are plain text for the person. */
export type RootProblem =
  | { readonly kind: 'no-entry' }
  | { readonly kind: 'in-clone'; readonly factory: string }
  | { readonly kind: 'other-id'; readonly listed: string }
  | { readonly kind: 'state-not-folder' }
  | { readonly kind: 'marker'; readonly reason: string }
  | { readonly kind: 'marker-newer'; readonly reason: string }
  | { readonly kind: 'list'; readonly reason: string; readonly remedy: string };

const INIT = commandText(commands.init);

/** The reason why a config file does not count, as a sentence that follows "does not count:". */
export const reasonOf = (home: string, problem: RootProblem): string => {
  switch (problem.kind) {
    case 'no-entry':
      return `the ${places.list} has no entry for ${home}`;
    case 'in-clone':
      return `it is in a clone of the ${places.folder} ${problem.factory}`;
    case 'other-id':
      return `the ${places.list} has the ${roles.node} id "${problem.listed}" for ${home}, and the file has another id`;
    case 'state-not-folder':
      return `${layoutOf(home).stateDir} is not a folder`;
    case 'marker':
    case 'marker-newer':
      return `the ${places.marker} ${STATE_LABEL} ${problem.reason}`;
    case 'list':
      return problem.reason;
    default: {
      const unreachable: never = problem;
      return unreachable;
    }
  }
};

/** The stop (exit 4) of a command for a config file that does not count: the file, the reason and the remedy. */
export const rootRefusalOf = (home: string, problem: RootProblem): Err<CliError> => {
  const layout = layoutOf(home);
  const file = layout.configFile;
  const initHere = `Run "${INIT}" in the ${places.folder} ${home}.`;
  const message = `${file} does not count: ${reasonOf(home, problem)}`;
  switch (problem.kind) {
    case 'no-entry':
    case 'other-id':
    case 'marker':
      return safetyRefusal(message, initHere);
    case 'in-clone':
      return safetyRefusal(
        message,
        `Go to the ${places.folder} ${problem.factory}, or name it with ${flagText(flags.home)} ${problem.factory}. Then run "${commandText(commands.doctor)}".`,
      );
    case 'state-not-folder':
      return safetyRefusal(
        `${layout.stateDir} is not a folder, so ${file} does not count`,
        `Move ${layout.stateDir} away, then run "${INIT}" in the ${places.folder} ${home}.`,
      );
    case 'marker-newer':
      return safetyRefusal(message, `Upgrade ${program}, then run "${commandText(commands.doctor)}".`);
    case 'list':
      return safetyRefusal(message, problem.remedy);
    default: {
      const unreachable: never = problem;
      return unreachable;
    }
  }
};

/** The entry of the factory list for the folder, or the reason that none counts. */
const listingOf = async (deps: Deps, home: string, checkedRealHome: boolean): Promise<CliResult<{ readonly entryId: string } | RootProblem>> => {
  const path = await indexPathOf(deps);
  if (!path.ok) return path;
  if (path.value === null) {
    return ok({
      kind: 'list',
      reason: `${env.stateHome} and ${env.userHome} name no folder for the ${places.list}`,
      remedy: `Set ${env.stateHome} or ${env.userHome} to an absolute folder, then run "${INIT}" in the ${places.folder} ${home}.`,
    });
  }
  const entries = await readHomeIndex(deps, path.value);
  if (!entries.ok) {
    return ok({
      kind: 'list',
      reason: `the ${places.list} ${path.value} cannot be used: ${entries.error}`,
      remedy: `Fix or remove ${path.value}, then run "${INIT}" in the ${places.folder} ${home}.`,
    });
  }
  const entry = await entryOfHome(deps, entries.value, home, checkedRealHome);
  if (entry !== null) return ok({ entryId: entry.id });
  const real = checkedRealHome ? ok(home) : await realPathOf(deps, home);
  const factory = real.ok ? homeHoldingFolder(entries.value, real.value) : null;
  return ok(factory === null ? { kind: 'no-entry' } : { kind: 'in-clone', factory });
};

/**
 * The problem with the factory marker, or null when the marker is there and valid at a known state version (an older
 * version is no problem: the state check of `doctor` names `upgrade` for it).
 */
export const markerReadOf = async (deps: Deps, home: string): Promise<CliResult<{
  readonly problem: RootProblem | null; readonly text: string | null;
}>> => {
  const layout = layoutOf(home);
  const dir = await deps.fs.stat(layout.stateDir);
  if (!dir.ok) return dir;
  if (dir.value !== null && dir.value !== 'dir') return ok({ problem: { kind: 'state-not-folder' }, text: null });
  const { state, text } = await readFileState(deps, layout.nodeJson, parseJsonText, STATE_SPEC);
  const problemOf = (): RootProblem | null => {
    switch (state.kind) {
      case 'valid':
      case 'older': return null;
      case 'newer': return { kind: 'marker-newer', reason: 'is from a newer version' };
      case 'missing': return { kind: 'marker', reason: 'is missing' };
      case 'unparsable': return { kind: 'marker', reason: 'does not parse' };
      case 'invalid':
      case 'unsafe': return { kind: 'marker', reason: 'is not valid' };
      default: { const unreachable: never = state; return unreachable; }
    }
  };
  return ok({ problem: problemOf(), text });
};

export const markerProblemOf = async (deps: Deps, home: string): Promise<CliResult<RootProblem | null>> => {
  const read = await markerReadOf(deps, home);
  return read.ok ? ok(read.value.problem) : read;
};

/**
 * The entry part of the root rule, for a folder that holds its config file: the factory list has an entry for the
 * folder, and the id of that entry is the node id of the config. A single-node command can diagnose a config with
 * no node id. A tree action needs a verified id and a real home. The value is null when the entry is right.
 */
export const entryProblemOf = async (deps: Deps, home: string, readNodeId: NodeIdReader, tree = false): Promise<CliResult<RootProblem | null>> => {
  const listing = await listingOf(deps, home, tree);
  if (!listing.ok) return listing;
  if (!('entryId' in listing.value)) return ok(listing.value);

  const identity = await readNodeId(deps, home);
  // A tree action must not act on a later read if it could not verify the registered id here.
  if (tree && !identity.ok) return failure(treeReasons.configInvalid);
  return identity.ok && identity.value.id !== listing.value.entryId
    ? ok({ kind: 'other-id', listed: listing.value.entryId })
    : ok(null);
};

/**
 * The registration check, the root rule of design 4.3. A config file counts only when the factory list has an entry
 * for its folder, the id of that entry is the node id of the config, and the factory marker is there and valid. A
 * single-node command can report a missing config file. A tree command always verifies the entry and marker.
 * The value is null when the config counts, else the reason.
 */
const rootProblemOf = async (deps: Deps, home: string, readNodeId: NodeIdReader, tree: boolean): Promise<CliResult<RootProblem | null>> => {
  // A single-node command can diagnose an absent file. A tree target always needs a checked entry.
  if (!tree) {
    const folder = await deps.fs.stat(home);
    if (!folder.ok) return folder;
    if (folder.value !== 'dir') return ok(null);
    const config = await deps.fs.stat(layoutOf(home).configFile);
    if (!config.ok) return config;
    if (config.value !== 'file') return ok(null);
  }

  const entry = await entryProblemOf(deps, home, readNodeId, tree);
  if (!entry.ok || entry.value !== null) return entry;
  return markerProblemOf(deps, home);
};

/** True when the two paths name one folder: the same real path, or the same path when a real path is not known. */
const sameFolder = async (deps: Deps, first: string, second: string): Promise<boolean> =>
  (await folderKeyOf(deps, first)) === (await folderKeyOf(deps, second));

/**
 * The home that FACTORY_HOME names. A session of a node has the variable, and a command in it acts on that node. When the
 * current folder is inside another factory folder of the factory list, for example a node that a person runs inside the
 * session of a parent node, the command stops: it does not act on a node that the person did not mean. The deepest listed
 * folder that holds the current folder counts, so a `factory.yaml` in a project clone does not. A list that cannot be read
 * stops the command. In the folder of Claude Code nothing is compared, because the file system gets no call there.
 */
const envHome = async (deps: Deps, home: string, command: CommandText): Promise<CliResult<{ readonly home: string; readonly source: HomeSource }>> => {
  const source: HomeSource = home === resolve(deps.cwd) ? 'cwd' : 'env';
  if (isInUserClaudeFolder(deps, home) || isInUserClaudeFolder(deps, deps.cwd)) return ok({ home, source });
  const indexPath = await indexPathOf(deps);
  if (!indexPath.ok) return indexPath;
  if (indexPath.value === null) return ok({ home, source });
  const entries = await readHomeIndex(deps, indexPath.value);
  if (!entries.ok) return failure(`${indexPath.value} cannot be read: ${entries.error}`);
  const holder = await deepestListedRootOf(deps, entries.value, deps.cwd);
  if (!holder.ok) return holder;
  if (holder.value === null || (await sameFolder(deps, home, holder.value))) return ok({ home, source });
  return failure(
    `${env.home} names the ${places.folder} ${home}, but the current folder is in the ${places.folder} ${holder.value}`,
    `Run "${commandText(command)}" again with ${flagText(flags.home)} ${holder.value} or ${flagText(flags.home)} ${home}.`,
  );
};

const chosenHome = async (
  deps: Deps,
  homeFlag: string | undefined,
  command: CommandText,
  options: LocateOptions,
): Promise<CliResult<{ readonly home: string; readonly source: HomeSource }>> => {
  if (homeFlag !== undefined) return ok({ home: resolve(deps.cwd, homeFlag), source: options.tree === true ? 'tree' : 'flag' });
  const fromEnv = deps.env[env.home];
  if (fromEnv !== undefined && fromEnv !== '') return envHome(deps, resolve(deps.cwd, fromEnv), command);
  // The walk asks about the current folder and every folder above it, so it never starts in the folder of Claude Code.
  const outside = requireOutsideUserClaudeFolder(deps, deps.cwd, commands.doctor);
  if (!outside.ok) return outside;
  const found = await findNearestConfig(deps, deps.cwd);
  if (!found.ok) return found;
  if (found.value !== null) {
    const home = dirname(found.value);
    return ok({ home, source: home === resolve(deps.cwd) ? 'cwd' : 'ancestor' });
  }

  const indexed = await findHomeInIndex(deps, command);
  if (!indexed.ok) return indexed;
  if (indexed.value !== null) return ok({ home: indexed.value, source: 'index' });
  const missing = usageError(
    `no ${files.config} found in this folder or in a parent folder, and no ${places.folder} in the ${places.list} lists this folder ` +
      'or the git repo of this folder',
    `Run "${commandText(commands.init)}" here, or use ${flagText(flags.home)} DIR.`,
  );
  return err({ ...missing.error, [noFactoryHome]: true });
};

/**
 * The node home and how it was found: the home flag, else the home variable of the environment, else the folder of
 * the nearest config file above the current folder, else the home index, which matches the current folder to a
 * project path, and then a git work tree of a project (a work tree outside the project that shares its git folder) to
 * that project. The registration check applies to the home from every source. A config that does not pass it is a
 * security stop (exit 4) that names the file, the reason and the remedy. `command` is the command that runs: the remedy
 * line of an error of the home index names it.
 */
export const locateHome = async (
  deps: Deps,
  homeFlag: string | undefined,
  readNodeId: NodeIdReader,
  command: CommandText,
  options: LocateOptions = {},
): Promise<CliResult<LocatedHome>> => {
  const chosen = await chosenHome(deps, homeFlag, command, options);
  if (!chosen.ok) return chosen;
  const { source } = chosen.value;
  let home = chosen.value.home;
  // The check comes before any call on the folder, whatever gave it: a factory folder never sits in the folder of Claude Code.
  const outside = requireOutsideUserClaudeFolder(deps, home, commands.doctor);
  if (!outside.ok) return outside;
  if (options.tree === true && !options.checkedRealHome) {
    const real = await deps.fs.realpath(home);
    if (!real.ok) return safetyRefusal(treeReasons.realpathFailed, actionTreeWords.readableFolder);
    if (isInUserClaudeFolder(deps, real.value)) return safetyRefusal(treeReasons.registrationRefused, actionTreeWords.readableFolder);
    home = real.value;
  }
  const registration = await rootProblemOf(deps, home, readNodeId, options.tree === true);
  if (!registration.ok) return registration;
  if (registration.value === null) return ok({ home, source, unregistered: false });

  const { kind } = registration.value;
  if (options.allowUnregisteredSchema1 === true && source === 'flag' && kind === 'no-entry') {
    const identity = await readNodeId(deps, home);
    if (identity.ok && identity.value.schema === OLDEST_SCHEMA) return ok({ home, source, unregistered: true });
  }
  if (options.tree === true) {
    if (kind === 'no-entry' || kind === 'in-clone') {
      return safetyRefusal(actionTreeWords.unregisteredReason, actionTreeWords.unregisteredRemedy);
    }
    return safetyRefusal(treeReasons.registrationRefused, actionTreeWords.readableFolder);
  }
  return rootRefusalOf(home, registration.value);
};

/** The Factory folder that a folder worker must not use, or null if the folder is allowed. */
export const workerFolderHome = async (deps: Deps, home: string, folder: string): Promise<CliResult<string | null>> => {
  const real = await realPathOf(deps, home);
  if (!real.ok) return real;
  if (isWrittenInside(deps, folder, real.value)) return ok(home);

  const index = await indexPathOf(deps);
  if (!index.ok) return index;
  const entries = index.value === null ? ok([]) : await readHomeIndex(deps, index.value);
  if (!entries.ok) return failure(`${places.list} cannot be read: ${entries.error}`);
  const inner = await listedRootIn(deps, entries.value, folder);
  if (inner !== null) return ok(inner);
  const allowedIn = async (root: string, realRoot: string): Promise<boolean> => {
    if (isWrittenInside(deps, folder, realRoot)) return false;
    const { setupDir, stateDir, coordinatorDir, workCopiesDir } = layoutOf(realRoot);
    if ([setupDir, stateDir, coordinatorDir, workCopiesDir].some((path) => isWrittenInside(deps, path, folder))) return false;
    const entry = (await entryOfHome(deps, entries.value, realRoot, true)) ?? (await entryOfHome(deps, entries.value, root, true));
    return entry?.[homeIndex.keys.projects].some((project) =>
      isWrittenInside(deps, realRoot, project) && !isWrittenInside(deps, project, realRoot) && isWrittenInside(deps, project, folder),
    ) ?? false;
  };
  if (isWrittenInside(deps, real.value, folder) && !(await allowedIn(home, real.value))) return ok(home);

  const other = await deepestListedRootOf(deps, entries.value, folder);
  if (!other.ok || other.value === null) return other;
  const realOther = await realPathOf(deps, other.value);
  if (!realOther.ok) return realOther;
  if (isWrittenInside(deps, folder, realOther.value) || !(await allowedIn(other.value, realOther.value))) return other;
  return ok(null);
};

/** Like `locateHome`, and the home must be a folder. */
export const locateHomeFolder = async (
  deps: Deps,
  homeFlag: string | undefined,
  readNodeId: NodeIdReader,
  command: CommandText,
  options: LocateOptions = {},
): Promise<CliResult<LocatedHome>> => {
  const located = await locateHome(deps, homeFlag, readNodeId, command, options);
  if (!located.ok) return located;
  const folder = await deps.fs.stat(located.value.home);
  if (!folder.ok) return folder;
  return folder.value === 'dir'
    ? located
    : failure(
        `${located.value.home} is not a folder`,
        `Run "${commandText(command)}" again with ${flagText(flags.home)} DIR to choose a folder.`,
      );
};
