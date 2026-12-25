import { dirname, join, parse } from 'node:path';
import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { isWrittenInside, realPathOf, userClaudeFolderOf } from '../core/paths.js';
import { absoluteEnv, userStatePlaceOf } from '../core/private-file.js';
import { requireNoLinks } from '../core/root-paths.js';
import { ok } from '../core/result.js';
import { commandLines, commands, commandText, env, files, flags, flagText, keys, program } from '../names.js';

export const DOC_FOLDER_REMEDY = `Use a plain folder outside the protected places. Check ${keys.root.docFolders} in ${files.localConfig}. Run "${commandText(commands.doctor)}" to check the folder.`;

/** The commands that link a doc. A refusal names the command that the person ran. */
export type DocCommand = typeof commandLines.itemDoc | RequestDocCommand;
export type RequestDocCommand = typeof commandLines.requestDoc | typeof commandLines.requestAdd;

/** The command line that links the doc `place`, for a remedy. */
export const docLinkLine = (command: DocCommand, place: string): string =>
  command === commandLines.requestAdd ? `${commandText(command)} ${flagText(flags.doc)} ${place}` : `${commandText(command)} ID ${place}`;

export const docFolderLinkRemedy = (command: DocCommand): string =>
  `Use a plain file and folders with no links below the doc folder. Use no path part that starts with a dot or names ${files.localConfig}. Then run "${docLinkLine(command, 'NAME:PATH')}".`;

export type DocFolder = { readonly kind: 'missing' } | { readonly kind: 'resolved'; readonly real: string };

/** Check a declared folder without opening a file below it. Keep machine paths out of refusal text. */
export const docFolderOf = async (deps: Deps, factory: string, name: string, path: string): Promise<CliResult<DocFolder>> => {
  const stop = (reason: string) => safetyRefusal(`folder ${name} ${reason}`, DOC_FOLDER_REMEDY);
  if (!path.startsWith('/')) return stop('must have an absolute path');
  // A trailing slash or dot makes lstat follow the last link. Keep '..' for the file system to resolve after any parent links.
  const written = `/${path.split('/').filter((part) => part !== '' && part !== '.').join('/')}`;
  const info = await deps.fs.lstatInfo(written);
  if (!info.ok) return stop('cannot be checked');
  if (info.value !== null && info.value.kind !== 'dir') return stop('is not a plain folder');
  const home = absoluteEnv(deps.env, env.userHome);
  const state = userStatePlaceOf(deps, files.homeIndex).path;
  const claude = userClaudeFolderOf(deps);
  const movedClaude = absoluteEnv(deps.env, env.claudeConfigDir);
  const unknownClaude = movedClaude === undefined && (deps.env[env.claudeConfigDir] ?? '') !== '';
  if (home === undefined || state === null || claude === null || unknownClaude) return stop('cannot be checked because a protected place is unknown');

  const real = info.value === null ? await realPathOf(deps, written) : await deps.fs.realpath(written);
  if (!real.ok) return stop('cannot be resolved');
  const candidates = new Set([written, real.value]);
  const overlap = 'is in a protected place or contains one';
  if ([...candidates].some((candidate) => parse(candidate).root === candidate)) return stop(overlap);
  // Compare all four pairs. A doc path can start in the real settings folder and leave it through a parent link.
  for (const [place, bothWays] of [[home, false], [factory, true], [dirname(state), true], [claude, true], [movedClaude ?? claude, true]] as const) {
    const resolved = await realPathOf(deps, place);
    if (!resolved.ok) return stop('cannot be checked');
    for (const protectedPath of new Set([place, resolved.value])) {
      for (const candidate of candidates) {
        if (isWrittenInside(deps, candidate, protectedPath) || (bothWays && isWrittenInside(deps, protectedPath, candidate))) return stop(overlap);
      }
    }
  }
  return ok(info.value === null ? { kind: 'missing' } : { kind: 'resolved', real: real.value });
};

/** A legacy factory file with this exact text is not a new folder link. Inspect its name, but do not open it. */
export const factoryDocExists = async (deps: Deps, factory: string, text: string): Promise<CliResult<boolean>> => {
  const path = join(factory, text);
  const parents = await requireNoLinks(deps, factory, [dirname(path)], docFolderLinkRemedy(commandLines.itemDoc));
  if (!parents.ok) return usageError(`the ${program} file name cannot be checked`);
  const info = await deps.fs.lstat(path);
  return info.ok ? ok(info.value === 'file' || info.value === 'link') : usageError(`the ${program} file name cannot be checked`);
};
