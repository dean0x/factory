import { join } from 'node:path';
import { asSentence, failure, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import type { IgnoredList } from '../core/git.js';
import { ok } from '../core/result.js';
import { commands, commandText, dirs, dismissWords, files, flags, flagText, privateFile, roles, workerStopMark } from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { moveToFreePath } from '../upgrade/apply.js';

/**
 * No commit holds the inbox, notes or other entries of a worker. A dismiss moves them to a reviews folder before it removes anything.
 */

/** The names of the files of the inbox of a worker, cut at the cap: the shape of the ignored list. */
export type InboxList = IgnoredList;

const NO_INBOX_FILES: InboxList = { paths: [], reachedCap: false };

/**
 * The files in the inbox of the worker. At most `dismissWords.maxInboxShown` names are listed, and the list says when there are more
 * (the read takes one name more than the cap). A worker with no inbox folder has no file. A read that fails is a failure. It changes
 * nothing.
 */
export const inboxFilesIn = async (deps: Deps, home: string, id: string): Promise<CliResult<InboxList>> => {
  if (!isSlug(id)) return failure(`cannot read the inbox of the ${roles.worker}: the id is not a slug`);
  const { inboxDir: folder } = workerPathsOf(home, id);
  const found = await deps.fs.stat(folder);
  if (!found.ok) return found;
  if (found.value === null) return ok(NO_INBOX_FILES);
  if (found.value !== 'dir') return failure(`cannot read ${folder}: it is not a folder`);
  const names = await deps.fs.listLimited(folder, dismissWords.maxInboxShown + 1);
  if (!names.ok) return names;
  return ok({ paths: names.value.slice(0, dismissWords.maxInboxShown), reachedCap: names.value.length > dismissWords.maxInboxShown });
};

export interface WorkerFileList {
  readonly inbox: InboxList;
  readonly hasNotes: boolean;
  readonly otherPaths: readonly string[];
  readonly otherReadIncomplete: boolean;
}

export const shownOtherFiles = (paths: readonly string[]): InboxList => ({
  paths: paths.slice(0, dismissWords.maxInboxShown), reachedCap: paths.length > dismissWords.maxInboxShown,
});

const factoryEntries = new Set<string>([
  files.workerRecord, files.workerLastSession, files.workerHold, workerStopMark.file, files.sessionNotes, dirs.inbox,
]);

/** Read the names of the entries that a dismiss moves, not their contents. */
export const workerFilesIn = async (deps: Deps, home: string, id: string): Promise<CliResult<WorkerFileList>> => {
  const inbox = await inboxFilesIn(deps, home, id);
  if (!inbox.ok) return inbox;
  const { dir, notesFile } = workerPathsOf(home, id);
  const notes = await deps.fs.lstat(notesFile);
  if (!notes.ok) return notes;
  const cap = dismissWords.maxWorkerFileEntries;
  const names = await deps.fs.listLimited(dir, cap + 1);
  return ok({
    inbox: inbox.value, hasNotes: notes.value !== null,
    otherPaths: names.ok ? names.value.slice(0, cap).filter((name) => !factoryEntries.has(name)) : [],
    otherReadIncomplete: !names.ok || names.value.length > cap,
  });
};

interface FileMove {
  readonly from: string;
  readonly to: string;
}

/** Where the entries of a worker are now. */
export interface KeptFiles {
  readonly folder: string;
  readonly moves: readonly FileMove[];
  readonly files: WorkerFileList;
}

/** Make the first free folder of `ID`, `ID-2`, `ID-3` and so on in the reviews folder. A folder that is there is never used again. */
const makeFreeFolder = async (deps: Deps, reviewsDir: string, id: string): Promise<CliResult<string>> => {
  const parent = await deps.fs.mkdirOne(reviewsDir, privateFile.folderMode);
  if (!parent.ok) return parent;
  for (let number = 1; number <= dismissWords.maxKeptFolders; number += 1) {
    const folder = join(reviewsDir, number === 1 ? id : `${id}-${number}`);
    const found = await deps.fs.lstat(folder);
    if (!found.ok) return found;
    if (found.value !== null) continue;
    const made = await deps.fs.mkdirOne(folder, privateFile.folderMode);
    return made.ok ? ok(folder) : made;
  }
  return failure(
    `${reviewsDir} has no free folder name for the files of the ${roles.worker} ${id}: ${dismissWords.maxKeptFolders} names are in use`,
    `Move folders of ${id} out of ${reviewsDir}. Run "${commandText(`${commands.dismiss} ${id}`)} ${flagText(flags.yes)}" again.`,
  );
};

/** Move the files back to the folder of the worker, and never replace a file there. The value is the paths that stay in the new folder. */
export const moveWorkerFilesBack = async (deps: Deps, { folder, moves }: KeptFiles): Promise<readonly string[]> => {
  const stay: string[] = [];
  for (const { from, to } of moves) {
    const back = await moveToFreePath(deps, to, from, commands.dismiss);
    if (!back.ok) stay.push(to);
  }
  // An empty folder that stays holds no file, so a fault here loses nothing.
  if (stay.length === 0) await deps.fs.removeEmptyDir(folder);
  return stay;
};

/** Where the files are that did not go back, as a sentence. */
export const stayText = (paths: readonly string[]): string => `The files of the ${roles.worker} are now in ${paths.join(' and ')}.`;

/**
 * Move the entries of a worker to a new reviews folder. If that folder is on another disk, use local state.
 * If a required move fails, undo the earlier moves. An extra entry that cannot move stays in the original folder.
 */
export const moveWorkerFiles = async (deps: Deps, home: string, id: string): Promise<CliResult<KeptFiles | null>> => {
  const found = await workerFilesIn(deps, home, id);
  if (!found.ok) return found;
  const { inbox, hasNotes } = found.value;
  const paths = workerPathsOf(home, id);
  const required: readonly string[] = [...(inbox.paths.length === 0 ? [] : [dirs.inbox]), ...(hasNotes ? [files.sessionNotes] : [])];
  const wanted = [...required, ...found.value.otherPaths];
  if (wanted.length === 0) return ok(null);
  const { reviewsDir, runtimeDir } = layoutOf(home);
  const folder = await makeFreeFolder(deps, reviewsDir, id);
  if (!folder.ok) return required.length === 0 ? ok(null) : folder;
  const moves: FileMove[] = [];
  const otherPaths: string[] = [];
  let kept = { folder: folder.value, moves, files: { ...found.value, otherPaths } };
  for (const name of wanted) {
    const from = join(paths.dir, name);
    let to = join(kept.folder, name);
    let moved = await moveToFreePath(deps, from, to, commands.dismiss);
    if (!moved.ok && moved.error.message.endsWith(': EXDEV') && moves.length === 0 && kept.folder === folder.value) {
      await deps.fs.removeEmptyDir(kept.folder);
      const local = join(runtimeDir, dirs.reviews);
      const parent = await deps.fs.mkdir(local, privateFile.folderMode);
      const retry = parent.ok ? await makeFreeFolder(deps, local, id) : parent;
      if (!retry.ok) return required.length === 0 ? ok(null) : retry;
      kept = { ...kept, folder: retry.value };
      to = join(kept.folder, name);
      moved = await moveToFreePath(deps, from, to, commands.dismiss);
    }
    if (!moved.ok) {
      if (!required.includes(name)) continue;
      const stay = await moveWorkerFilesBack(deps, kept);
      const where = stay.length === 0 ? '' : ` ${stayText(stay)}`;
      return failure(`cannot move ${from}: ${asSentence(moved.error.message)}${where}`);
    }
    moves.push({ from, to });
    if (!required.includes(name)) otherPaths.push(name);
  }
  if (moves.length > 0) return ok(kept);
  await deps.fs.removeEmptyDir(kept.folder);
  return ok(null);
};
