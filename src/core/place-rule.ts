import { files } from '../names.js';

/** True when two path names are one name. The caller picks the rule of the letter case. */
export type NameCompare = (a: string, b: string) => boolean;

/**
 * The reason that the names of a path name the local config at the top of the factory folder, or null. The names are the parts of the
 * path from the factory folder down to the file. The local config holds the personal values of the owner, so no doc link names it.
 */
export const localConfigReason = (names: readonly string[], sameName: NameCompare): string | null => {
  const [first] = names;
  return names.length === 1 && first !== undefined && sameName(first, files.localConfig)
    ? `${files.localConfig} holds the settings of one person on one machine`
    : null;
};
