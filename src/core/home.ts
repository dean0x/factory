import { dirname, join, resolve } from 'node:path';
import { failure, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { actionTreeWords, commands, commandText, env, files, flags, flagText, places, treeReasons, type CommandText } from '../names.js';
import type { Deps } from './deps.js';
import { deepestListedRootOf, findHomeInIndex, indexPathOf, presentHomes, readHomeIndex } from './home-index.js';
import { folderKeyOf } from './paths.js';
import { err, ok } from './result.js';

const MAX_WALK_LEVELS = 64;
const noFactoryHome = Symbol('noFactoryHome');

/** True only when the home search finds no Factory folder. */
export const isMissingHome = (error: CliError): boolean => noFactoryHome in error;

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

/** True when the two paths name one folder: the same real path, or the same path when a real path is not known. */
const sameFolder = async (deps: Deps, first: string, second: string): Promise<boolean> =>
  (await folderKeyOf(deps, first)) === (await folderKeyOf(deps, second));

/**
 * The home that FACTORY_HOME names. A session of a node has the variable, and a command in it acts on that node. When the
 * current folder is inside another factory folder of the factory list, for example a node that a person runs inside the
 * session of a parent node, the command stops: it does not act on a node that the person did not mean. The deepest listed
 * folder that holds the current folder counts, so a `factory.yaml` in a project clone does not. A list that cannot be read
 * stops the command.
 */
const envHome = async (deps: Deps, home: string, command: CommandText): Promise<CliResult<string>> => {
  const indexPath = indexPathOf(deps);
  if (indexPath === null) return ok(home);
  const entries = await readHomeIndex(deps, indexPath);
  if (!entries.ok) return failure(`${indexPath} cannot be read: ${entries.error}`);
  const holder = await deepestListedRootOf(deps, entries.value, deps.cwd);
  if (!holder.ok) return holder;
  if (holder.value === null || (await sameFolder(deps, home, holder.value))) return ok(home);
  return failure(
    `${env.home} names the ${places.folder} ${home}, but the current folder is in the ${places.folder} ${holder.value}`,
    `Run "${commandText(command)}" again with ${flagText(flags.home)} ${holder.value} or ${flagText(flags.home)} ${home}.`,
  );
};

/** The most factory folders that the hint of a missing home names. */
const MAX_NAMED_HOMES = 3;

/** The folders to go to, as the last sentence of the hint, or nothing when the list has none. */
const homesText = (homes: readonly string[]): string => {
  if (homes.length === 0) return '';
  const more = homes.length - MAX_NAMED_HOMES;
  return ` Your ${places.folder}s: ${homes.slice(0, MAX_NAMED_HOMES).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
};

/**
 * The node home: the home flag, else the home variable of the environment, else the folder of the nearest config file
 * above the current folder, else the home index, which matches the current folder to a project path, and then a git work
 * tree of a project (a work tree outside the project that shares its git folder) or the repo that a project is a clone of to that
 * project. `command` is the command
 * that runs: the remedy line of an error of the home index names it.
 */
export const locateHome = async (deps: Deps, homeFlag: string | undefined, command: CommandText): Promise<CliResult<string>> => {
  if (homeFlag !== undefined) return ok(resolve(deps.cwd, homeFlag));
  const fromEnv = deps.env[env.home];
  if (fromEnv !== undefined && fromEnv !== '') return envHome(deps, resolve(deps.cwd, fromEnv), command);
  const found = await findNearestConfig(deps, deps.cwd);
  if (!found.ok) return found;
  if (found.value !== null) return ok(dirname(found.value));

  const indexed = await findHomeInIndex(deps, command);
  if (!indexed.ok) return indexed;
  if (indexed.value !== null) return ok(indexed.value);
  const missing = usageError(
    `no ${files.config} found in this folder or in a parent folder, and no ${places.folder} in the ${places.list} lists this folder ` +
      'or the git repo of this folder',
    `Run "${commandText(commands.init)}" here, or use ${flagText(flags.home)} DIR.${homesText(await presentHomes(deps))}`,
  );
  return err({ ...missing.error, [noFactoryHome]: true });
};

/** Like `locateHome`, and the home must be a folder. */
export const locateHomeFolder = async (deps: Deps, homeFlag: string | undefined, command: CommandText): Promise<CliResult<string>> => {
  const located = await locateHome(deps, homeFlag, command);
  if (!located.ok) return located;
  const folder = await deps.fs.stat(located.value);
  if (!folder.ok) return folder;
  return folder.value === 'dir'
    ? located
    : failure(
        `${located.value} is not a folder`,
        `Run "${commandText(command)}" again with ${flagText(flags.home)} DIR to choose a folder.`,
      );
};

/** The start folder of a tree walk, as a real path, because the walk compares it with the real path of each child. */
export const locateTreeRoot = async (deps: Deps, homeFlag: string | undefined, command: CommandText): Promise<CliResult<string>> => {
  const located = await locateHomeFolder(deps, homeFlag, command);
  if (!located.ok) return located;
  const real = await deps.fs.realpath(located.value);
  return real.ok ? real : failure(treeReasons.realpathFailed, actionTreeWords.readableFolder);
};
