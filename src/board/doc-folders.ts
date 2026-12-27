import { join } from 'node:path';
import { usageError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commandLines, commands, commandText, files, flags, flagText, keys, program } from '../names.js';

export const DOC_FOLDER_REMEDY = `Check ${keys.root.docFolders} in ${files.localConfig}. Run "${commandText(commands.doctor)}" to check the folder.`;

/** The commands that link a doc. A refusal names the command that the person ran. */
export type DocCommand = typeof commandLines.itemDoc | typeof commandLines.requestDoc | typeof commandLines.requestAdd;

/** The command line that links the doc `place`, for a remedy. */
export const docLinkLine = (command: DocCommand, place: string): string =>
  command === commandLines.requestAdd ? `${commandText(command)} ${flagText(flags.doc)} ${place}` : `${commandText(command)} ID ${place}`;

export type DocFolder = { readonly kind: 'missing' } | { readonly kind: 'resolved'; readonly real: string };

/** Find a declared folder on this machine. Keep machine paths out of the text of an error. */
export const docFolderOf = async (deps: Deps, name: string, path: string): Promise<CliResult<DocFolder>> => {
  const info = await deps.fs.statInfo(path);
  if (!info.ok) return usageError(`folder ${name} cannot be checked`, DOC_FOLDER_REMEDY);
  if (info.value?.kind !== 'dir') return ok({ kind: 'missing' });
  const real = await deps.fs.realpath(path);
  return real.ok ? ok({ kind: 'resolved', real: real.value }) : usageError(`folder ${name} cannot be resolved`, DOC_FOLDER_REMEDY);
};

/** A legacy factory file with this exact text is not a new folder link. Inspect its name, but do not open it. */
export const factoryDocExists = async (deps: Deps, factory: string, text: string): Promise<CliResult<boolean>> => {
  const info = await deps.fs.lstat(join(factory, text));
  return info.ok ? ok(info.value === 'file' || info.value === 'link') : usageError(`the ${program} file name cannot be checked`);
};
