import { join } from 'node:path';
import { asSentence, failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ignoredPathsOf, isPlainPath, readStateIndex, requireCleanStatePath, requireStateRepoCommit, sameEntry, stateBlobId, stateHeadOf, type StateRepoReady } from '../core/git.js';
import { err, ok, type Result } from '../core/result.js';
import { LINK_REMEDY } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { commandLines, commandText, decisionPages, dirs, maxFileBytes, type CommandText } from '../names.js';
import { readCheckedFile, type NamedPath } from '../workers/registry.js';
import { requireGuardOn } from './guard.js';
import { prepareSave, requireWithinCap, savePrepared, saveState, type PreparedSave, type SaveFile, type SaveInput, type UndoKind } from './save.js';
import { stateRel, type Layout } from './layout.js';
import { withStateLock } from './state-lock.js';

/**
 * The board commit helper: the one way that a command changes files of the state repo that hold the board. It checks that the delete
 * guard is on, runs the change of the caller on the text that it commits, checks that each new text is within the size cap and that
 * no item id is lost, writes the files and makes exactly one commit of them. The caller does not write or commit these files by
 * itself. A reader of these files uses `readBoardFiles`, which takes no lock.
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
   * A step that runs inside the state lock, after every check of the helper (the size of each new text and the item ids) and before the
   * first file write. It gets the files that really change. A failure stops the helper before any file write, and the error reaches the
   * caller as it is, with no outcome field. The step does not run when no file changes. It calls no step that takes the state lock.
   */
  readonly beforeWrite?: (updates: BoardTexts) => Promise<CliResult<void>>;
  /** Keep the event here, under the lock and before the proof. Null leaves the board change without a page. */
  readonly preparePage?: (before: BoardTexts, updates: BoardTexts, checkLock: CheckLock) => Promise<CliResult<BoardPage | null>>;
}

export interface BoardPage {
  readonly path: string;
  /** The exact text that the page writer read, or null for a new page. */
  readonly expected: string | null;
  readonly text: string;
  /** Include the index text only when it must be created. */
  readonly index?: string;
  /** Remove the kept event here, under the same lock, after the commit holds the page. */
  readonly afterCommit?: (checkLock: CheckLock) => Promise<void>;
}

export interface BoardCommit {
  /** True when the helper made a commit. False when the change left every file as it was. */
  readonly committed: boolean;
  readonly pageCommitted?: boolean;
}

export type CommitOutcome = UndoKind;

/** The error of the helper. A failure after the first file write has `commitOutcome`; a failure before it has none. */
export type BoardCommitError = CliError & { readonly commitOutcome?: CommitOutcome; readonly lockLost?: true; readonly headMoved?: true };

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

const boardResult = (saved: Awaited<ReturnType<typeof saveState>>): BoardCommitResult => {
  if (saved.kind === 'saved') return ok({ committed: saved.committed });
  if (saved.kind === 'refused') return err(saved.error);
  return err({ ...saved.error, commitOutcome: saved.kind,
    ...(saved.lockLost ? { lockLost: true } : {}), ...(saved.headMoved ? { headMoved: true } : {}) });
};

const checkedPageFile = async (
  deps: Deps, layout: Layout, base: SaveInput, path: string, expected: string | null, checkLock: CheckLock,
  allowOtherStaged: boolean,
): Promise<CliResult<StateRepoReady>> => {
  const { stateDir, ready, command } = base;
  const before = await currentTextOf(deps, layout, path);
  if (!before.ok) return before;
  const clean = await requireCleanStatePath(deps, stateDir, path, command, [], { allowOtherStaged });
  if (!clean.ok) return clean;
  if (clean.value.head !== ready.head) return failure('The last state commit changed.');
  const ignored = await ignoredPathsOf(deps, stateDir, [path]);
  if (!ignored.ok) return ignored;
  if (ignored.value.has(path)) return failure(`Git ignores ${path}.`);
  const index = await readStateIndex(deps, stateDir, [path]);
  if (!index.ok) return index;
  const prior = clean.value.oldEntries.get(path);
  if (before.value !== expected || !sameEntry(index.value.get(path), prior) || (expected === null) !== (prior === undefined)) {
    return failure(`The text of ${path} is not the checked text.`);
  }
  if (expected !== null) {
    const blob = await stateBlobId(deps, stateDir, expected, false);
    if (!blob.ok) return blob;
    if (blob.value !== prior?.id) return failure(`The text of ${path} is not in the last commit.`);
  }
  // Create each folder without following a link. Empty folders do not need an undo.
  const parts = path.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i += 1) {
    const folder = join(stateDir, ...parts.slice(0, i));
    const held = await checkLock();
    if (!held.ok) return held;
    const made = await deps.fs.mkdirOne(folder);
    if (!made.ok) return made;
  }
  return clean;
};

const pagePlan = async (
  deps: Deps, layout: Layout, base: SaveInput, page: BoardPage, checkLock: CheckLock, allowOtherStaged = false,
): Promise<CliResult<PreparedSave>> => {
  const { path, text, expected, index } = page;
  const root = `${stateRel.decisionPages}/`;
  if (!isPlainPath(path) || !path.startsWith(root) || !/^\d{4}\/\d{2}\/[a-z0-9_-]{1,64}\.md$/i.test(path.slice(root.length))) {
    return failure('The decision page path is not valid.');
  }
  const files = [{ path, expected, text }, ...(index === undefined ? [] : [{ path: `${root}${decisionPages.indexFile}`, expected: null, text: index }])];
  const size = requireWithinCap(new Map(files.map((file) => [file.path, file.text])));
  if (!size.ok) return size;
  const paths = [...base.ready.paths];
  const oldEntries = new Map(base.ready.oldEntries);
  for (const { path, expected } of files) {
    if (paths.includes(path)) return failure('The decision page path is already in the board change.');
    const checked = await checkedPageFile(deps, layout, base, path, expected, checkLock, allowOtherStaged);
    if (!checked.ok) return checked;
    paths.push(path);
    for (const [name, entry] of checked.value.oldEntries) oldEntries.set(name, entry);
  }
  return prepareSave(deps, {
    ...base, ready: { head: base.ready.head, paths, oldEntries }, files: [...base.files, ...files],
  }, checkLock);
};

/** Save a page alone under a lock, from the same commit that supplied the board evidence. */
export const saveDecisionPageLocked = async (
  deps: Deps, layout: Layout, head: string | null, page: BoardPage, command: CommandText, checkLock: CheckLock,
): Promise<BoardCommitResult> => {
  const held = await checkLock();
  if (!held.ok) return held;
  const plan = await pagePlan(deps, layout, {
    stateDir: layout.stateDir, ready: { head, paths: [], oldEntries: new Map() }, files: [], command, message: 'chore: save a kept decision page',
  }, page, checkLock);
  if (!plan.ok) return plan;
  if (plan.value.commit !== null) return boardResult(await savePrepared(deps, plan.value, checkLock));
  const current = await stateHeadOf(deps, layout.stateDir);
  if (!current.ok) return current;
  return current.value === head ? ok({ committed: false }) : failure('The last state commit changed.');
};

const checkBoardAgain = async (
  deps: Deps, layout: Layout, input: SaveInput, before: BoardTexts, checkLock: CheckLock, phase: 'the proof' | 'the second try',
): Promise<CliResult<void>> => {
  const held = await checkLock();
  if (!held.ok) return held;
  const ready = await requireStateRepoCommit(deps, input.stateDir, input.ready.paths, 'the board change', input.command,
    phase === 'the second try' ? { requireUnstaged: true } : undefined);
  if (!ready.ok) return ready;
  if (ready.value.head !== input.ready.head) return failure(`The last state commit changed before ${phase}.`);
  const now = await currentTexts(deps, layout, input.ready.paths);
  if (!now.ok) return now;
  if ([...before].some(([path, text]) => now.value.get(path) !== text)) return failure(`The board files changed before ${phase}.`);
  return checkLock();
};

const withoutPage = (result: BoardCommitResult, cause?: CliError): BoardCommitResult => {
  if (result.ok) return ok({ ...result.value, pageCommitted: false });
  return cause === undefined ? result : err({ ...result.error,
    message: `${asSentence(cause.message)} ${result.error.message}`, commitOutcome: result.error.commitOutcome ?? 'restored' });
};

const commitWithPage = async (
  deps: Deps, layout: Layout, input: SaveInput, now: BoardTexts, updates: BoardTexts,
  preparePage: NonNullable<BoardChange['preparePage']>, proof: BoardChange['beforeWrite'], checkLock: CheckLock,
): Promise<BoardCommitResult> => {
  const base = await prepareSave(deps, input, checkLock);
  if (!base.ok) return base;
  const page = await preparePage(now, updates, checkLock);
  const extra = page.ok ? page.value : null;
  const plan = extra === null ? page.ok ? base : page : await pagePlan(deps, layout, base.value, extra, checkLock, true);
  const before = await checkBoardAgain(deps, layout, input, now, checkLock, 'the proof');
  if (!before.ok) return before;
  const restoredText = 'The board files are as they were.';
  const options = { restoredText, ...(proof === undefined ? {} : { beforeWrite: () => proof(updates) }) };
  const saved = await savePrepared(deps, plan.ok ? plan.value : base.value, checkLock, options);
  const result = boardResult(saved);
  const warn = (cause: CliError) => deps.warn(`The decision page was not saved. ${asSentence(cause.message)} Run "${commandText(commandLines.decisionsRepair)}".`);
  if (!plan.ok || extra === null) {
    if (result.ok && !plan.ok) warn(plan.error);
    return withoutPage(result);
  }
  if (result.ok) {
    if ((await checkLock()).ok) await extra.afterCommit?.(checkLock);
    return ok({ ...result.value, pageCommitted: true });
  }
  if (saved.kind !== 'restored' || saved.lockLost || saved.headMoved) return result;
  const again = await checkBoardAgain(deps, layout, input, now, checkLock, 'the second try');
  if (!again.ok) return withoutPage(again, saved.error);
  const retried = boardResult(await savePrepared(deps, base.value, checkLock, { restoredText }));
  if (retried.ok) warn(saved.error);
  return withoutPage(retried, saved.error);
};

const commitLocked = async (
  deps: Deps,
  layout: Layout,
  request: BoardChange,
  touched: readonly string[],
  checkLock: CheckLock,
): Promise<BoardCommitResult> => {
  const { beforeWrite, command, message, preparePage } = request;
  const ready = await requireStateRepoCommit(deps, layout.stateDir, touched, 'the board change', command);
  if (!ready.ok) return ready;
  // The refusal for a guard that is off comes before any write, and before the change of the caller runs.
  const guarded = await requireGuardOn(deps, layout.stateDir);
  if (!guarded.ok) return guarded;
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
  const input = { stateDir: layout.stateDir, ready: ready.value, files, command, message };
  if (preparePage !== undefined) return commitWithPage(deps, layout, input, now.value, updates.value, preparePage, beforeWrite, checkLock);
  return boardResult(await saveState(deps, input, checkLock,
    beforeWrite === undefined ? {} : { beforeWrite: () => beforeWrite(updates.value), restoredText: 'The board files are as they were.' }));
};

/** Check and save one board change under the state lock. The callbacks must not take the state lock. */
export const commitBoardChange = async (deps: Deps, layout: Layout, request: BoardChange): Promise<BoardCommitResult> => {
  const touched = requirePlainPaths(request.touched);
  if (!touched.ok) return touched;
  return withStateLock(deps, layout, (checkLock) => commitLocked(deps, layout, request, touched.value, checkLock));
};
