import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import { commandText, dirs, env, flags, flagText, type CommandName } from '../names.js';
import type { Deps } from './deps.js';
import { ok } from './result.js';

const MAX_PARENT_LEVELS = 64;

/** True when `child` is `parent` or a path inside it. Both paths are absolute and clean. */
export const isSameOrInside = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** The nearest folder on the way up from `path` that exists, and the names of the folders below it. */
export const nearestExisting = async (
  deps: Deps,
  path: string,
): Promise<CliResult<{ readonly dir: string; readonly below: readonly string[] }>> => {
  const below: string[] = [];
  let current = path;
  for (let level = 0; level < MAX_PARENT_LEVELS; level += 1) {
    const kind = await deps.fs.stat(current);
    if (!kind.ok) return kind;
    if (kind.value !== null) return ok({ dir: current, below });
    below.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return failure(`no folder above ${path} exists`);
};

/** The folders on the way up from `dir` that do not exist, the deepest first. The list is empty when `dir` exists. */
export const missingFolders = async (deps: Deps, dir: string): Promise<CliResult<readonly string[]>> => {
  const missing: string[] = [];
  let current = dir;
  for (let level = 0; level < MAX_PARENT_LEVELS; level += 1) {
    const kind = await deps.fs.stat(current);
    if (!kind.ok) return kind;
    if (kind.value !== null) return ok(missing);
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) return ok(missing);
    current = parent;
  }
  return ok(missing);
};

/** The path with its links resolved. The part that does not exist yet is added as it is. */
export const realPathOf = async (deps: Deps, path: string): Promise<CliResult<string>> => {
  const nearest = await nearestExisting(deps, path);
  if (!nearest.ok) return nearest;
  const real = await deps.fs.realpath(nearest.value.dir);
  return real.ok ? ok(join(real.value, ...nearest.value.below)) : real;
};

/** The value of `process.platform` on macOS. */
const MACOS = 'darwin';

/** The path in the form that is compared: macOS has a file system that ignores the case of letters. */
export const comparable = (deps: Deps, path: string): string => (deps.platform.os === MACOS ? path.toLowerCase() : path);

/** The key of a folder for a compare: its real path, or the path when the real path is not known, in the compared form. */
export const folderKeyOf = async (deps: Deps, path: string): Promise<string> => {
  const real = await realPathOf(deps, path);
  return comparable(deps, real.ok ? real.value : path);
};

/**
 * True when `path` is `folder` or inside it, by the two paths as they are written, with the case rule of the platform.
 * No call of the file system is made, so a link is not followed.
 */
export const isWrittenInside = (deps: Deps, folder: string, path: string): boolean =>
  isSameOrInside(comparable(deps, resolve(folder)), comparable(deps, resolve(path)));

/** The user settings folder of Claude Code, as it is written, or null when the variable of the user home is not set. */
export const userClaudeFolderOf = (deps: Deps): string | null => {
  const userHome = deps.env[env.userHome];
  return userHome === undefined || userHome === '' ? null : join(resolve(userHome), dirs.claude);
};

/**
 * True when `path` is the user settings folder of Claude Code or is inside it, by the two paths as they are written. No
 * call of the file system is made. With no user home variable, the folder is not known and the answer is false.
 */
export const isInUserClaudeFolder = (deps: Deps, path: string): boolean => {
  const userFolder = userClaudeFolderOf(deps);
  return userFolder !== null && isWrittenInside(deps, userFolder, path);
};

/** The folder of the current Claude Code config, or null when its location is not known. */
export const activeClaudeFolderOf = (deps: Deps): string | null => {
  const configured = deps.env[env.claudeConfigDir];
  if (configured !== undefined && configured !== '') return isAbsolute(configured) && !configured.includes('\0') ? configured : null;
  const home = deps.env[env.userHome];
  return home !== undefined && isAbsolute(home) && !home.includes('\0') ? userClaudeFolderOf(deps) : null;
};

/** True when the variable of the configured user folder holds a relative path: the folder is then not known. */
const hasRelativeSettingsFolder = (deps: Deps): boolean => {
  const configured = deps.env[env.claudeConfigDir];
  return configured !== undefined && configured !== '' && !isAbsolute(configured);
};

/**
 * The default or configured user folder that contains this path, or null for a path outside both. The caller first checks
 * that the configured folder is not a relative path.
 */
const settingsFolderAt = async (deps: Deps, path: string): Promise<CliResult<string | null>> => {
  const configured = deps.env[env.claudeConfigDir];
  const standard = userClaudeFolderOf(deps);
  if (standard !== null && isWrittenInside(deps, standard, path)) return ok(standard);
  if (configured === undefined || configured === '') return ok(null);
  if (isWrittenInside(deps, configured, path)) return ok(configured);
  // Never probe the default user folder. The caller also checks the real path of its target.
  if (standard !== null && isWrittenInside(deps, standard, configured)) return ok(null);
  const folder = await realPathOf(deps, configured);
  if (!folder.ok) return folder;
  return ok(isWrittenInside(deps, folder.value, path) ? configured : null);
};

/** The sentence that ends a remedy: the command that the person runs again. */
export const rerunOf = (again: string): string => `Then run "${commandText(again)}" again.`;

/** Check a settings write or backup against the default folder and the folder that the session uses. */
export const requireOutsideSettings = async (deps: Deps, path: string, command: string): Promise<CliResult<void>> => {
  if (hasRelativeSettingsFolder(deps)) {
    return safetyRefusal(
      `${env.claudeConfigDir} is not an absolute path`,
      `Set ${env.claudeConfigDir} to an absolute path. ${rerunOf(command)}`,
    );
  }
  const folder = await settingsFolderAt(deps, path);
  if (!folder.ok) return folder;
  return folder.value === null ? ok(undefined) : safetyRefusal(
    `cannot write ${path}: it is inside the settings folder of Claude Code ${folder.value}`,
    `Claude Code owns that folder. Use a folder outside it. ${rerunOf(command)}`,
  );
};

/**
 * A folder worker must not use the user settings, put its own settings there, or hold them below its folder. Each remedy
 * ends with the command `again`.
 */
export const requireOutsideWorkerSettings = async (deps: Deps, folder: string, again: string): Promise<CliResult<void>> => {
  const rerun = rerunOf(again);
  const home = deps.env[env.userHome];
  const standard = userClaudeFolderOf(deps);
  if (home === undefined || standard === null || !isAbsolute(home) || home.includes('\0')) {
    return safetyRefusal(`cannot find the default settings folder of Claude Code`, `Set ${env.userHome} to an absolute path. ${rerun}`);
  }
  const configured = deps.env[env.claudeConfigDir] || null;
  if (configured !== null && (!isAbsolute(configured) || configured.includes('\0'))) {
    return safetyRefusal(`${env.claudeConfigDir} is not an absolute path`, `Set ${env.claudeConfigDir} to an absolute path. ${rerun}`);
  }
  const ownClaude = join(folder, dirs.claude);
  /** How the folder meets a settings folder: it `uses` that folder, it `holds` that folder below it, or null for neither. */
  const relationTo = (path: string): 'uses' | 'holds' | null => {
    if (isWrittenInside(deps, path, folder) || isWrittenInside(deps, path, ownClaude)) return 'uses';
    return isWrittenInside(deps, folder, path) ? 'holds' : null;
  };
  const refusalFor = (path: string) => {
    const relation = relationTo(path);
    return relation === null ? null : safetyRefusal(
      `it ${relation} the settings folder of Claude Code ${path}`,
      `Use a folder that keeps its settings separate from the settings of Claude Code. ${rerun}`,
    );
  };
  const written = refusalFor(standard) ?? (configured === null ? null : refusalFor(configured));
  if (written !== null) return written;

  const resolveFolder = async (path: string): Promise<CliResult<string>> => {
    const entry = await deps.fs.lstat(path);
    if (!entry.ok) return entry;
    return entry.value === null ? realPathOf(deps, path) : deps.fs.realpath(path);
  };
  const folders = configured === null || resolve(configured) === standard ? [standard] : [standard, configured];
  for (const path of folders) {
    const real = await resolveFolder(path);
    if (!real.ok) {
      const hint = path === standard ? `Restore ${standard}.` : `Check ${env.claudeConfigDir}.`;
      return safetyRefusal(`cannot resolve the settings folder of Claude Code ${path}`, `${hint} ${rerun}`);
    }
    const refused = refusalFor(real.value);
    if (refused !== null) return refused;
  }
  return ok(undefined);
};

/** Treat a user folder that we cannot locate as a possible match. The caller handles a target that does not exist. */
export const leadsToUserClaudeFolder = async (deps: Deps, path: string): Promise<boolean> => {
  if (hasRelativeSettingsFolder(deps)) return true;
  const written = await settingsFolderAt(deps, path);
  if (!written.ok || written.value !== null) return true;
  const real = await deps.fs.realpath(path);
  if (!real.ok || real.value === path) return false;
  const resolved = await settingsFolderAt(deps, real.value);
  return !resolved.ok || resolved.value !== null;
};

/**
 * A stop (exit 4) when `folder` is the user settings folder of Claude Code or is inside it. The two paths are compared as
 * they are written, so no call of the file system is made and nothing asks about that folder. With no user home variable,
 * the folder is not known and nothing stops. The remedy names the command to run once the person has chosen another folder.
 */
export const requireOutsideUserClaudeFolder = (deps: Deps, folder: string, command: CommandName): CliResult<void> => {
  const userFolder = userClaudeFolderOf(deps);
  if (userFolder === null || !isInUserClaudeFolder(deps, folder)) return ok(undefined);
  return safetyRefusal(
    `${resolve(folder)} is, or is inside, the settings folder of Claude Code ${userFolder}`,
    `Claude Code owns that folder. Go to another folder, or name one with ${flagText(flags.home)} DIR. Then run "${commandText(command)}".`,
  );
};

/**
 * True when `path` is `folder` or inside it. The two paths are compared as they are written, and again with their
 * links resolved. On macOS the comparison ignores the case of letters. A link that cannot be resolved is an error.
 */
export const isSameOrInsideFolder = async (deps: Deps, folder: string, path: string): Promise<CliResult<boolean>> => {
  const [realPath, realFolder] = [await realPathOf(deps, path), await realPathOf(deps, folder)];
  if (!realPath.ok) return realPath;
  if (!realFolder.ok) return realFolder;
  return ok(
    isSameOrInside(comparable(deps, folder), comparable(deps, path)) ||
      isSameOrInside(comparable(deps, realFolder.value), comparable(deps, realPath.value)),
  );
};
