import { join } from 'node:path';
import { asSentence, failure, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import type { IgnoredList } from '../core/git.js';
import { ok } from '../core/result.js';
import { commands, commandText, dirs, dismissWords, files, flags, flagText, privateFile, roles } from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { moveToFreePath } from '../upgrade/apply.js';

/**
 * The inbox and the notes of a worker. No commit holds them, so a dismiss moves them to a folder of their own in the reviews folder
 * before it removes anything.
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
}

/** The files of the worker that a dismiss moves. Read only the kind of the notes path, not its text. */
export const workerFilesIn = async (deps: Deps, home: string, id: string): Promise<CliResult<WorkerFileList>> => {
  const inbox = await inboxFilesIn(deps, home, id);
  if (!inbox.ok) return inbox;
  const notes = await deps.fs.lstat(workerPathsOf(home, id).notesFile);
  return notes.ok ? ok({ inbox: inbox.value, hasNotes: notes.value !== null }) : notes;
};

interface FileMove {
  readonly from: string;
  readonly to: string;
}

/** Where the inbox and the notes of a worker are now. */
export interface KeptFiles {
  readonly folder: string;
  readonly moves: readonly FileMove[];
  readonly files: WorkerFileList;
}

/** Make the first free folder of `ID`, `ID-2`, `ID-3` and so on in the reviews folder. A folder that is there is never used again. */
const makeFreeFolder = async (deps: Deps, home: string, id: string): Promise<CliResult<string>> => {
  const { reviewsDir } = layoutOf(home);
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
 * Move the inbox and the notes of a worker to a new folder in the reviews folder. The value is null when the worker has no such file.
 * When one move fails, the other one is undone, and the error names each path that did not go back.
 */
export const moveWorkerFiles = async (deps: Deps, home: string, id: string): Promise<CliResult<KeptFiles | null>> => {
  const found = await workerFilesIn(deps, home, id);
  if (!found.ok) return found;
  const { inbox, hasNotes } = found.value;
  const paths = workerPathsOf(home, id);
  const wanted = [
    ...(inbox.paths.length === 0 ? [] : [{ from: paths.inboxDir, name: dirs.inbox }]),
    ...(hasNotes ? [{ from: paths.notesFile, name: files.sessionNotes }] : []),
  ];
  if (wanted.length === 0) return ok(null);
  const folder = await makeFreeFolder(deps, home, id);
  if (!folder.ok) return folder;
  const moves: FileMove[] = [];
  const kept = { folder: folder.value, moves, files: found.value };
  for (const { from, name } of wanted) {
    const to = join(folder.value, name);
    const moved = await moveToFreePath(deps, from, to, commands.dismiss);
    if (!moved.ok) {
      const stay = await moveWorkerFilesBack(deps, kept);
      const where = stay.length === 0 ? '' : ` ${stayText(stay)}`;
      return failure(`cannot move ${from}: ${asSentence(moved.error.message)}${where}`);
    }
    moves.push({ from, to });
  }
  return ok(kept);
};
