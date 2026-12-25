import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { isFileMode, requireGitAccepts, stateBlobTextOf, stateEntriesAt, type TreeEntry } from '../core/git.js';
import { ok } from '../core/result.js';
import { dirs, files, maxFileBytes } from '../names.js';

const BOARD = files.board;

/** The git command that puts the board file of an older commit back, in the work tree and in the index. A commit then keeps it. */
export const BOARD_RESTORE_COMMAND = `git -C ${dirs.state} restore --source=<commit> --staged --worktree -- ${BOARD}`;

/** Why a board file can not be read: the reasons that a message shows. */
const BOARD_NOT_PLAIN = 'it is not a plain file';
const BOARD_TOO_LARGE = `it is larger than ${maxFileBytes} bytes`;

/** The board file at one commit of the state repo. */
type BoardAtCommit =
  /** The commit holds no board file, or the repo has no commit. */
  | { readonly kind: 'absent' }
  | { readonly kind: 'text'; readonly text: string }
  /** The entry is not a plain file, or it is too large. The file is not read. */
  | { readonly kind: 'unreadable'; readonly reason: string };

const ABSENT: BoardAtCommit = { kind: 'absent' };

/**
 * The entry of the board file at the last commit of the state repo at `dir`, or null when the file is not there. `hasCommit` is
 * false for a repo with no commit: it has no board.
 */
const headBoardEntry = async (deps: Deps, dir: string, hasCommit: boolean): Promise<CliResult<TreeEntry | null>> => {
  if (!hasCommit) return ok(null);
  const listed = await stateEntriesAt(deps, dir, BOARD);
  if (!listed.ok) return listed;
  const [entry, ...more] = listed.value;
  if (more.length > 0) return failure(`cannot read ${BOARD} of the last commit: git listed more than one entry`);
  return ok(entry ?? null);
};

/**
 * The board file of an entry. The kind, the mode and the size of the entry are checked before the file is read. A read of git that
 * fails is an error. The read runs with the hooks off.
 */
export const boardOfEntry = async (deps: Deps, dir: string, entry: TreeEntry | null): Promise<CliResult<BoardAtCommit>> => {
  if (entry === null) return ok(ABSENT);
  if (entry.kind !== 'blob' || !isFileMode(entry.mode)) return ok({ kind: 'unreadable', reason: BOARD_NOT_PLAIN });
  if (entry.size === null || entry.size > maxFileBytes) return ok({ kind: 'unreadable', reason: BOARD_TOO_LARGE });
  const text = await stateBlobTextOf(deps, dir, entry.id);
  return text.ok ? ok({ kind: 'text', text: text.value }) : text;
};

/** The board file at the last commit of the state repo at `dir`. This is the one reader of that file. */
export const boardAtHead = async (deps: Deps, dir: string, hasCommit: boolean): Promise<CliResult<BoardAtCommit>> => {
  const accepted = await requireGitAccepts(deps, dir);
  if (!accepted.ok) return accepted;
  const entry = await headBoardEntry(deps, dir, hasCommit);
  return entry.ok ? boardOfEntry(deps, dir, entry.value) : entry;
};
