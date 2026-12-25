import { join } from 'node:path';
import { failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { isPlainPath, requireStateRepoCommit, stateBlobId, type StateRepoReady } from '../core/git.js';
import { err, ok, type Result } from '../core/result.js';
import { LINK_REMEDY, shownPath } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { dirs, maxFileBytes, type CommandText } from '../names.js';
import { readCheckedFile, type NamedPath } from '../workers/registry.js';
import { saveState, type SaveFile, type UndoKind } from './save.js';
import type { Layout } from './layout.js';
import { withStateLock } from './state-lock.js';

/**
 * The board commit helper: the one way that a command changes files of the state repo that hold the board. It runs
 * the change of the caller on the text that it commits, checks that each new text is within the size cap, writes the files and
 * makes exactly one commit of them. The caller does not write or commit these files by itself. A reader of these files uses
 * `readBoardFiles`, which takes no lock.
 */

/** The text of each file of a change, by its path relative to the state folder. A file that is not there has the text null. */
export type BoardTexts = ReadonlyMap<string, string | null>;

export interface BoardChange {
  /** The files that the change may write, relative to the state folder. The ready check covers exactly these files. */
  readonly touched: readonly string[];
  /** The command that the person runs again after a stop. */
  readonly command: CommandText;
  /** The message of the commit. */
  readonly message: string;
  /**
   * The change of the caller. It runs inside the state lock, on the text of each touched file as the file is now, so a check of
   * the caller and a side write of the caller see the same text that the commit holds. It gives the new text of each file that
   * changes (null removes the file); a file that it leaves out stays as it is. It writes no touched file itself. A failure stops the
   * helper before any write.
   */
  readonly change: (texts: BoardTexts) => Promise<CliResult<BoardTexts>>;
  /**
   * A step that runs inside the state lock, after every check of the helper and before the first file write. It gets the files
   * that really change. A failure stops the helper before any file write, and the error reaches the caller as it is, with no
   * outcome field. The step does not run when no file changes. It calls no step that takes the state lock.
   */
  readonly beforeWrite?: (updates: BoardTexts) => Promise<CliResult<void>>;
}

export interface BoardCommit {
  /** True when the helper made a commit. False when the change left every file as it was. */
  readonly committed: boolean;
}

export type CommitOutcome = UndoKind;

/** The error of the helper. A failure after the first file write has `commitOutcome`; a failure before it has none. */
export type BoardCommitError = CliError & { readonly commitOutcome?: CommitOutcome };

export type BoardCommitResult = Result<BoardCommit, BoardCommitError>;

const requirePlainPaths = (paths: readonly string[]): CliResult<readonly string[]> => {
  if (paths.length === 0) return failure('a board change names no file');
  const bad = paths.find((path) => !isPlainPath(path));
  if (bad !== undefined) return failure(`a board change names ${JSON.stringify(bad)}, which is not a plain path below ${dirs.state}`);
  return ok([...new Set(paths)]);
};

/**
 * The text of one touched file as it is on disk, or null when the file is not there. A link is a security stop (exit 4). A folder, a
 * large file and a file that is not UTF-8 are failures. The decode is strict: the helper writes the text back, so a byte that a lenient
 * decode would change must stop the call instead of changing the file.
 */
const currentTextOf = async (deps: Deps, layout: Layout, path: string): Promise<CliResult<string | null>> => {
  const parts = path.split('/');
  const folders: NamedPath[] = [{ path: layout.stateDir, what: dirs.state }];
  for (let at = 1; at < parts.length; at += 1) {
    const folder = parts.slice(0, at).join('/');
    folders.push({ path: join(layout.stateDir, folder), what: folder });
  }
  const read = await readCheckedFile(deps, folders, { path: join(layout.stateDir, path), what: path }, maxFileBytes, 'fatal');
  if (!read.ok) return read;
  if (read.value.state === 'absent') return ok(null);
  if (read.value.state === 'invalid') {
    return read.value.cause === 'link'
      ? safetyRefusal(`cannot read ${path}: ${read.value.reason}`, LINK_REMEDY)
      : failure(`cannot read ${path}: ${read.value.reason}`);
  }
  return ok(read.value.text);
};

const currentTexts = async (deps: Deps, layout: Layout, paths: readonly string[]): Promise<CliResult<BoardTexts>> => {
  const texts = new Map<string, string | null>();
  for (const path of paths) {
    const text = await currentTextOf(deps, layout, path);
    if (!text.ok) return text;
    texts.set(path, text.value);
  }
  return ok(texts);
};

/**
 * Read the files of the work tree that hold the board, with no lock. The state lock is not re-entrant, so a reader never takes it:
 * a read does not wait for a writer, and it can mix the files of two commits (a writer replaces each file whole). The paths are plain
 * paths below the state folder. A file that is not there has the text null. A link is a security stop (exit 4). A folder, a file above
 * `maxFileBytes` and a file that is not UTF-8 are failures that name the file.
 */
export const readBoardFiles = async (deps: Deps, layout: Layout, paths: readonly string[]): Promise<CliResult<BoardTexts>> => {
  const plain = requirePlainPaths(paths);
  if (!plain.ok) return plain;
  return currentTexts(deps, layout, plain.value);
};

/**
 * The files that really change: the new text differs from the text now. A path outside the touched list is a fault of the caller,
 * and nothing is written for it.
 */
const updatesOf = (now: BoardTexts, changed: BoardTexts): CliResult<BoardTexts> => {
  const updates = new Map<string, string | null>();
  for (const [path, text] of changed) {
    if (!now.has(path)) return failure(`the board change names ${JSON.stringify(path)}, which is not one of the files it may write`);
    if (text !== now.get(path)) updates.set(path, text);
  }
  return ok(updates);
};

/** The files of the new commit whose text on disk was not in the last commit before this command. */
const editedBefore = async (
  deps: Deps, stateDir: string, ready: StateRepoReady, now: BoardTexts, updates: BoardTexts,
): Promise<CliResult<readonly string[]>> => {
  const idOf = async (text: string | null) => text === null ? ok(null) : stateBlobId(deps, stateDir, text, false);
  const edited: string[] = [];
  for (const [path, text] of updates) {
    const committed = ready.oldEntries.get(path)?.id ?? null;
    const before = await idOf(now.get(path) ?? null);
    if (!before.ok) return before;
    if (before.value === committed) continue;
    const after = await idOf(text);
    if (!after.ok) return after;
    // The commit does not hold a file that goes back to its text in the last commit.
    if (after.value !== committed) edited.push(path);
  }
  return ok(edited);
};

const earlierChangesWarning = (paths: readonly string[]): string =>
  `The commit also holds earlier changes of these files: ${paths.map(shownPath).join(', ')}. ` +
  `Use "git -C ${dirs.state} show" to see them.`;

const commitLocked = async (
  deps: Deps,
  layout: Layout,
  request: BoardChange,
  touched: readonly string[],
  checkLock: CheckLock,
): Promise<BoardCommitResult> => {
  const { command, message } = request;
  const ready = await requireStateRepoCommit(deps, layout.stateDir, touched, command);
  if (!ready.ok) return ready;
  const now = await currentTexts(deps, layout, touched);
  if (!now.ok) return now;

  const changed = await request.change(now.value);
  if (!changed.ok) return changed;
  const updates = updatesOf(now.value, changed.value);
  if (!updates.ok) return updates;
  if (updates.value.size === 0) return ok({ committed: false });
  const files: SaveFile[] = [];
  for (const [path, text] of updates.value) {
    const expected = now.value.get(path) ?? null;
    if (text !== null) files.push({ path, expected, text });
    else if (expected !== null) files.push({ path, expected, remove: true });
  }
  const edited = await editedBefore(deps, layout.stateDir, ready.value, now.value, updates.value);
  if (!edited.ok) return edited;
  const { beforeWrite } = request;
  const saved = await saveState(deps, { stateDir: layout.stateDir, ready: ready.value, files, command, message }, checkLock,
    beforeWrite === undefined ? {} : { beforeWrite: () => beforeWrite(updates.value), restoredText: 'The board files are as they were.' });
  if (saved.kind === 'saved') {
    if (saved.committed && edited.value.length > 0) deps.warn(earlierChangesWarning(edited.value));
    return ok({ committed: saved.committed });
  }
  return err(saved.kind === 'refused' ? saved.error : { ...saved.error, commitOutcome: saved.kind });
};

/** Check and save one board change under the state lock. The callbacks must not take the state lock. */
export const commitBoardChange = async (deps: Deps, layout: Layout, request: BoardChange): Promise<BoardCommitResult> => {
  const touched = requirePlainPaths(request.touched);
  if (!touched.ok) return touched;
  return withStateLock(deps, layout, (checkLock) => commitLocked(deps, layout, request, touched.value, checkLock));
};
