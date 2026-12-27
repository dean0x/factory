import { join } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import { program, stateSaveWords } from '../names.js';
import type { Deps } from './deps.js';
import { freeLock, holdsLock, takeLock, type LivenessInput, type LockPolicy } from './file-lock.js';
import { ok } from './result.js';

/** A write into one folder, which the write makes when it is not there. */

/** The file and the folder that holds it. */
export interface FolderTarget {
  /** The folder of the file. A write creates it when it does not exist. */
  readonly folder: string;
  readonly name: string;
  /** The permission bits of the new file. */
  readonly mode: number;
  /** The permission bits of the folder, when this call creates it. */
  readonly folderMode?: number;
}

/**
 * Write the text over the file with one atomic write (`writeTextAtomic`), and make the folder and its parents first when they do not
 * exist. A failure leaves the file as it was.
 */
export const writeInFolder = async (deps: Deps, target: FolderTarget, text: string): Promise<CliResult<void>> => {
  const made = await deps.fs.mkdir(target.folder, target.folderMode);
  return made.ok ? deps.fs.writeTextAtomic(join(target.folder, target.name), text, target.mode) : made;
};

/**
 * Create a new file in the folder with the text, and give its path. The call makes the folder when it does not exist, but never a
 * folder above it: a parent that is not there is a failure (exit 1), also when it went away after the caller looked. The call never
 * replaces a path. By default, a path that exists is a failure. With `accept-file`, a file at that path gives null, and any other
 * path is a failure. A failed write leaves no part of the file.
 */
export function createInFolder(deps: Deps, target: FolderTarget, text: string): Promise<CliResult<string>>;
export function createInFolder(deps: Deps, target: FolderTarget, text: string, onExists: 'accept-file'): Promise<CliResult<string | null>>;
export async function createInFolder(
  deps: Deps, target: FolderTarget, text: string, onExists?: 'accept-file',
): Promise<CliResult<string | null>> {
  const folder = await deps.fs.mkdirOne(target.folder, target.folderMode);
  if (!folder.ok) return folder;
  const file = join(target.folder, target.name);
  const created = await deps.fs.writeTextExclusive(file, text, target.mode);
  if (!created.ok) return created;
  if (created.value) return ok(file);
  if (onExists === undefined) return failure(`cannot write ${file}: it exists already`);
  const found = await deps.fs.stat(file);
  if (!found.ok) return found;
  return found.value === 'file' ? ok(null) : failure(`cannot write ${file}: it is not a file`);
}

/** The bounds of a lock beside a file, and the end of its name: the lock file is the name of the file and the suffix. */
export interface FolderLock extends LockPolicy {
  readonly suffix: string;
}

/** Check that this call still holds its lock before a change. */
export type CheckLock = () => Promise<CliResult<void>>;

/** The check of a run that takes no lock. */
export const noLock: CheckLock = async () => ok(undefined);

/**
 * Run `work` while this call holds a lock file beside the file of the target. The folder is made as for `writeInFolder`. The call
 * waits within the bounds of the lock only. When the lock stays with another process
 * for all tries, `work` does not run and the value is a failure (exit 1). The lock is freed when `work` ends, also after a
 * throw, and that step is best effort: it never changes the value of `work`. It removes the lock file only when the file holds
 * the token of this call. A holder that ran past the stale age lost its lock, and the lock file now belongs to the process that took
 * over, so the file stays. A lock file that stays because of a failed removal is taken over when it is older than the stale age.
 */
export const withFolderLock = async <T>(
  deps: Deps,
  target: FolderTarget,
  lock: FolderLock,
  work: (checkLock: CheckLock) => Promise<CliResult<T>>,
  options: { readonly liveness?: LivenessInput; readonly onHeld?: (message: string) => CliResult<T> } = {},
): Promise<CliResult<T>> => {
  const folder = await deps.fs.mkdir(target.folder, target.folderMode);
  if (!folder.ok) return folder;
  const lockPath = join(target.folder, `${target.name}${lock.suffix}`);
  const taken = await takeLock(deps, lockPath, lock, options.liveness);
  if (!taken.ok) return failure(taken.error);
  if (taken.value.kind === 'held') {
    const message = `cannot write ${join(target.folder, target.name)}: another process holds the lock ${lockPath}`;
    return options.onHeld?.(message) ?? failure(message);
  }
  const { token } = taken.value;
  try {
    return await work(async () => {
      const held = await holdsLock(deps, lockPath, token);
      if (held.ok && held.value) return ok(undefined);
      const reason = held.ok ? 'this run no longer holds it' : `cannot check it: ${held.error}`;
      return failure(`Lock ${lockPath}: ${reason}. Another ${program} command can work in this folder. ${stateSaveWords.waitForLock}`);
    });
  } finally {
    await freeLock(deps, lockPath, token);
  }
};
