import { dirname, join, relative } from 'node:path';
import { files, places, program } from '../names.js';
import type { Deps } from './deps.js';
import { GIT_ENTRY, trackedNamesOf } from './git.js';
import { realPathOf } from './paths.js';
import { shellWord } from './shell-word.js';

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
 * Why the local file does not count as the own file of the user, as full sentences with the way back, or null when it counts.
 * It counts when git does not track it, and in a folder with no git repo. When git can not answer, it does not count. The way back
 * starts with the check of the values, because they count again when git stops tracking the file. It makes one git call at most, for
 * one path, and it compares the name without letter case, because the file system of macOS does the same.
 */
export const notOwnLocalFile = async (deps: Deps, home: string): Promise<string | null> => {
  const real = await realPathOf(deps, home);
  const folder = real.ok ? real.value : home;
  const repo = await repoFolderOf(deps, folder);
  if (repo === null) return null;
  const tracked = await trackedNamesOf(deps, repo, join(relative(repo, folder), files.localConfig));
  const check = `First check the values in ${files.localConfig}, because they can come from a commit.`;
  if (!tracked.ok) {
    return `${program} cannot check that git does not track ${files.localConfig}: ${tracked.error.message}. ` +
      `${check} Then make git work in the ${places.folder}.`;
  }
  if (tracked.value.length === 0) return null;
  const untrack = `git -C ${shellWord(repo)} rm --cached -- ${tracked.value.map(shellWord).join(' ')}`;
  return `Git tracks ${files.localConfig}. ${check} Then run "${untrack}".`;
};
