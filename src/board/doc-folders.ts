import { dirname, join, parse } from 'node:path';
import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { isSameOrInsideFolder, userClaudeFolderOf } from '../core/paths.js';
import { absoluteEnv, userStatePlaceOf } from '../core/private-file.js';
import { requireNoLinks } from '../core/root-paths.js';
import { ok } from '../core/result.js';
import { env, files, keys, program } from '../names.js';

export const DOC_FOLDER_REMEDY = `Use a plain folder outside the protected places. Check ${keys.root.docFolders} in ${files.localConfig}.`;
export const DOC_FOLDER_LINK_REMEDY = 'Use a plain file and folders with no links below the doc folder.';

export type DocFolder = { readonly kind: 'missing' } | { readonly kind: 'resolved'; readonly real: string };

/** Check a declared folder without opening a file below it. Keep machine paths out of refusal text. */
export const docFolderOf = async (deps: Deps, factory: string, name: string, path: string): Promise<CliResult<DocFolder>> => {
  const stop = (reason: string) => safetyRefusal(`folder ${name} ${reason}`, DOC_FOLDER_REMEDY);
  // A trailing slash can make lstat follow a link at the final part.
  let end = path.length;
  for (; end > 1 && path[end - 1] === '/'; end -= 1) { /* leave the root slash */ }
  const written = path.slice(0, end);
  const info = await deps.fs.lstatInfo(written);
  if (!info.ok) return stop('cannot be checked');
  if (info.value !== null && info.value.kind !== 'dir') return stop('is not a plain folder');
  const home = absoluteEnv(deps.env, env.userHome);
  const state = userStatePlaceOf(deps, files.homeIndex).path;
  const claude = userClaudeFolderOf(deps);
  if (home === undefined || state === null || claude === null) return stop('cannot be checked because a protected place is unknown');

  const real = info.value === null ? ok(written) : await deps.fs.realpath(written);
  if (!real.ok) return stop('cannot be resolved');
  for (const candidate of new Set([written, real.value])) {
    if (parse(candidate).root === candidate) return stop('is in a protected place or contains one');
    const protectedPlaces = [factory, dirname(state), claude];
    const bothWays = protectedPlaces.flatMap((place) => [[candidate, place], [place, candidate]] as const);
    for (const [parent, child] of [[candidate, home] as const, ...bothWays]) {
      const inside = await isSameOrInsideFolder(deps, parent, child);
      if (!inside.ok) return stop('cannot be checked');
      if (inside.value) return stop('is in a protected place or contains one');
    }
  }
  return ok(info.value === null ? { kind: 'missing' } : { kind: 'resolved', real: real.value });
};

/** A legacy factory file with this exact text is not a new folder link. Inspect its name, but do not open it. */
export const factoryDocExists = async (deps: Deps, factory: string, text: string): Promise<CliResult<boolean>> => {
  const path = join(factory, text);
  const parents = await requireNoLinks(deps, factory, [dirname(path)], DOC_FOLDER_LINK_REMEDY);
  if (!parents.ok) return usageError(`the ${program} file name cannot be checked`);
  const info = await deps.fs.lstat(path);
  return info.ok ? ok(info.value === 'file' || info.value === 'link') : usageError(`the ${program} file name cannot be checked`);
};
