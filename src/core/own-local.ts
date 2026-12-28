import { dirname, join, relative } from 'node:path';
import { files } from '../names.js';
import type { Deps } from './deps.js';
import { GIT_ENTRY, isUntracked } from './git.js';
import { realPathOf } from './paths.js';

/** The folder and each folder above it, the nearest one first. */
const withParents = (folder: string): readonly string[] => {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...withParents(parent)];
};

/** The nearest folder at or above `folder` that has a `.git` entry, or null. An entry that can not be read counts as there. */
const repoFolderOf = async (deps: Deps, folder: string): Promise<string | null> => {
  for (const path of withParents(folder)) {
    const entry = await deps.fs.lstat(join(path, GIT_ENTRY));
    if (!entry.ok || entry.value !== null) return path;
  }
  return null;
};

/**
 * True when the local file is the own file of the user: git does not track it, or the folder is in no git repo. When git can not
 * answer, the value is false. The name is compared without letter case, because the file system of macOS does the same.
 */
export const isOwnLocalFile = async (deps: Deps, home: string): Promise<boolean> => {
  const real = await realPathOf(deps, home);
  const folder = real.ok ? real.value : home;
  const repo = await repoFolderOf(deps, folder);
  return repo === null || isUntracked(deps, repo, join(relative(repo, folder), files.localConfig));
};
