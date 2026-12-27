import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { CliResult } from '../cli/errors.js';
import { env, privateFile, program } from '../names.js';
import type { Deps } from './deps.js';
import { freeLock, holdsLock, takeLock } from './file-lock.js';
import { err, ok, type Err, type Result } from './result.js';
import type { FolderLock } from './safe-write.js';

type Environment = Readonly<Record<string, string | undefined>>;

/** The value of an environment variable when it is an absolute path, else undefined. */
export const absoluteEnv = (environment: Environment, name: string): string | undefined => {
  const value = environment[name];
  return value !== undefined && value !== '' && isAbsolute(value) ? resolve(value) : undefined;
};

/** The path of a per-user file in the state folder of the user, or null when no variable names that folder. */
export const userStatePathOf = (deps: Deps, fileName: string): string | null => {
  const userHome = absoluteEnv(deps.env, env.userHome);
  const stateHome =
    absoluteEnv(deps.env, env.stateHome) ??
    (userHome === undefined ? undefined : join(userHome, ...privateFile.defaultStateHome));
  return stateHome === undefined ? null : join(stateHome, program, fileName);
};

/** The text of a per-user file, and the time of its last change in milliseconds since the epoch. */
export interface PrivateRead {
  readonly text: string;
  readonly mtimeMs: number;
}

/**
 * The text of a per-user file with the time of its last change, or null when the file does not exist. The error is the reason that
 * the file cannot be read: it is no file, it holds more than `maxBytes`, or the file system failed.
 */
export const readPrivateFile = async (deps: Deps, path: string, maxBytes: number): Promise<Result<PrivateRead | null, string>> => {
  const file = await deps.fs.statInfo(path);
  if (!file.ok) return err(file.error.message);
  if (file.value === null) return ok(null);
  if (file.value.kind !== 'file') return err('it is not a file');
  const text = await deps.fs.readTextLimited(path, maxBytes);
  return text.ok ? ok({ text: text.value, mtimeMs: file.value.mtimeMs }) : err(text.error.message);
};

/** The text of a per-user file, or null when the file does not exist. The error is the reason, as for `readPrivateFile`. */
export const readPrivateText = async (deps: Deps, path: string, maxBytes: number): Promise<Result<string | null, string>> => {
  const read = await readPrivateFile(deps, path, maxBytes);
  return read.ok ? ok(read.value?.text ?? null) : read;
};

/** Make the folder of the file and its parents. A folder that this call makes gets mode 0700. */
export const preparePrivateFolder = (deps: Deps, path: string): Promise<CliResult<void>> =>
  deps.fs.mkdir(dirname(path), privateFile.folderMode);

/** The bounds of the lock file beside a per-user file. */
export const userFileLock: FolderLock = {
  suffix: privateFile.lockSuffix,
  attempts: privateFile.lockAttempts,
  waitMs: privateFile.lockWaitMs,
  staleMs: privateFile.lockStaleMs,
  takeoverSuffix: privateFile.takeoverSuffix,
  mode: privateFile.fileMode,
};

/** The lock file beside a per-user file. */
export const userFileLockPath = (path: string): string => `${path}${userFileLock.suffix}`;

/**
 * Take the lock file beside the file. The lock file is new, so only one process holds it. A stale lock is taken over. The
 * value is the token that frees the lock. The error is the reason that the lock is not taken.
 */
const takeUserFileLock = async (deps: Deps, lockPath: string): Promise<Result<string, string>> => {
  const taken = await takeLock(deps, lockPath, userFileLock);
  if (!taken.ok) return taken;
  if (taken.value.kind === 'held') {
    return err(`another ${program} command holds the lock ${lockPath}. Wait until that command ends, or remove that file when no such command runs.`);
  }
  return ok(taken.value.token);
};

/** What a change of a per-user file reads and gives: the current text, or null for a file that does not exist. */
export type PrivateChange = (current: string | null) => Promise<Result<string, string>>;

/**
 * What a failed change left in the file. `saved-lock-left` is a change that is saved, where only the lock file stays. In every
 * other failure the file is as it was before the call (`not-saved`). A caller reads this field, never the text of the message.
 */
export type WriteState = 'saved-lock-left' | 'not-saved';

/** The error of a change of a per-user file: the reason, and what the failure left in the file. */
export interface PrivateChangeError {
  readonly message: string;
  readonly writeState: WriteState;
}

export interface PrivateChangeOptions {
  /**
   * Check, just before the rename, that the lock file still holds the token of this call. A lock that another process took
   * over writes nothing. The check makes the window of a stale lock smaller, and does not close it: a pause between the check
   * and the rename is still possible.
   */
  readonly recheckLock?: boolean;
}

const notSaved = (message: string): Err<PrivateChangeError> => err({ message, writeState: 'not-saved' });

/** The atomic write of the new text. With `recheckLock`, a lock that this call no longer holds, or that cannot be checked, writes nothing. */
const writeUnderLock = async (
  deps: Deps,
  path: string,
  held: { readonly lockPath: string; readonly token: string },
  text: string,
  options: PrivateChangeOptions,
): Promise<Result<void, string>> => {
  if (options.recheckLock === true) {
    const holds = await holdsLock(deps, held.lockPath, held.token);
    if (!holds.ok) return err(`the lock ${held.lockPath} cannot be checked, so nothing was written: ${holds.error}`);
    if (!holds.value) {
      return err(`another ${program} command took the lock ${held.lockPath} over, so nothing was written. Wait until that command ends, then try again.`);
    }
  }
  const written = await deps.fs.writeTextAtomic(path, text, privateFile.fileMode);
  return written.ok ? ok(undefined) : err(written.error.message);
};

/**
 * Change a per-user file. The call makes the folder ready, takes the lock file beside the file, reads the current text,
 * asks `change` for the new text and writes it atomically with mode 0600. A lock file lets only one process read, change
 * and write at a time, so two runs at once lose no change. A file that cannot be read stays as it is. The lock is taken
 * over once it is older than `privateFile.lockStaleMs`. The error holds the reason and `writeState`. When the change is saved and
 * the lock file cannot be removed, the state is `saved-lock-left` and the message names the lock file.
 */
export const changePrivateFile = async (
  deps: Deps,
  path: string,
  maxBytes: number,
  change: PrivateChange,
  options: PrivateChangeOptions = {},
): Promise<Result<void, PrivateChangeError>> => {
  const folder = await preparePrivateFolder(deps, path);
  if (!folder.ok) return notSaved(folder.error.message);
  const lockPath = userFileLockPath(path);
  const locked = await takeUserFileLock(deps, lockPath);
  if (!locked.ok) return notSaved(locked.error);

  const current = await readPrivateText(deps, path, maxBytes);
  const next = current.ok ? await change(current.value) : err(`${path} cannot be read: ${current.error}`);
  const written = next.ok ? await writeUnderLock(deps, path, { lockPath, token: locked.value }, next.value, options) : null;
  const lockGone = await freeLock(deps, lockPath, locked.value);
  if (!next.ok) return notSaved(next.error);
  if (written?.ok === false) return notSaved(written.error);
  return lockGone.ok
    ? ok(undefined)
    : err({
        message: `the change is saved, but ${program} cannot remove the lock file ${lockPath}: ${lockGone.error}. Remove that file.`,
        writeState: 'saved-lock-left',
      });
};
