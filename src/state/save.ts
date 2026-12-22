import { dirname, isAbsolute, join, normalize } from 'node:path';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import {
  buildStateCommit, GIT_ENTRY, sameEntry, storeStateBlob, type IndexEntry, type StateEntries, type StateRepoReady, type TreeEntry,
} from '../core/git.js';
import { ok } from '../core/result.js';
import { namedItems, requireNoLinks, shownPath } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { guardOn } from '../guards/effective.js';
import { commandText, commands, files, guardIds, maxFileBytes, type CommandText } from '../names.js';
import { BOARD_RESTORE_COMMAND, boardAtHead, boardOfEntry } from './head-board.js';
import { lostItemIds } from './item-ids.js';

const BOARD = files.board;

/**
 * A path in the change is a plain path below the state folder: no folder above it, no empty or dotted part, and no part that is
 * a git folder. The git folder is compared in lower case, because a disk that ignores case gives `.GIT` the same folder as `.git`.
 */
export const isPlainPath = (path: string): boolean => {
  const parts = path.split('/');
  return (
    path !== '' && !path.includes('\0') &&
    !isAbsolute(path) &&
    normalize(path) === path &&
    parts.every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== GIT_ENTRY)
  );
};

const SIZE_REMEDY = `Move old text out of the file. "${commandText(commands.doctor)}" shows how full the board files are.`;

/**
 * Every new text is within `maxFileBytes`, counted in bytes: the reader refuses a larger file, so a write must never make one. A file
 * that the change removes has no text. The check is private: the helper is the one writer, so no caller needs it alone.
 */
export const requireWithinCap = (updates: ReadonlyMap<string, string | null>): CliResult<void> => {
  for (const [path, text] of updates) {
    if (text !== null && Buffer.byteLength(text, 'utf8') > maxFileBytes) {
      return failure(`cannot commit ${path}: the new text is larger than ${maxFileBytes} bytes`, SIZE_REMEDY);
    }
  }
  return ok(undefined);
};

/**
 * No item id of the board at the last commit may be missing from the new board text. A closed item keeps its id. A board that can
 * not be read, on either side, stops the change: the check fails closed. The remedy for a board at the last commit that can not be
 * read is a normal commit of a repair: the delete guard accepts a repair that keeps every item id of the last board that it can read.
 * `upgrade` calls this check itself, because it holds the state lock already and so can not call `commitBoardChange`.
 */
const lostIdsCheck = async (
  deps: Deps,
  stateDir: string,
  oldBoard: TreeEntry | null | boolean,
  newBoard: string | null,
  command: CommandText,
): Promise<CliResult<void>> => {
  const head = await (typeof oldBoard === 'boolean' ? boardAtHead(deps, stateDir, oldBoard) : boardOfEntry(deps, stateDir, oldBoard));
  if (!head.ok) return head;
  const again = `then run "${commandText(command)}" again.`;
  const repair = `Repair ${BOARD}, or restore it from an older commit with "${BOARD_RESTORE_COMMAND}", commit it, ${again}`;
  if (head.value.kind === 'unreadable') {
    return failure(`cannot read ${BOARD} of the last commit: ${head.value.reason}`, repair);
  }
  const lost = lostItemIds(head.value.kind === 'text' ? head.value.text : null, newBoard);
  if (!lost.ok) {
    return lost.error.side === 'before'
      ? failure(`cannot read ${BOARD} of the last commit: ${lost.error.reason}`, repair)
      : failure(`cannot commit ${BOARD}: ${lost.error.reason}`, `Fix the change, ${again}`);
  }
  if (lost.value.length === 0) return ok(undefined);
  const many = lost.value.length > 1;
  return safetyRefusal(
    `this change removes ${many ? 'the item ids' : 'the item id'} ${namedItems(lost.value.map(shownPath))} from ${BOARD}`,
    `Mark ${many ? 'the items' : 'the item'} closed, never remove ${many ? 'them' : 'it'}, ${again}`,
  );
};

/** `lostIdsCheck`, whose stop counts only while the delete guard of the node is on. A change that the check passes reads no guard value. */
export const requireNoLostIds = async (
  deps: Deps,
  stateDir: string,
  oldBoard: TreeEntry | null | boolean,
  newBoard: string | null,
  command: CommandText,
): Promise<CliResult<void>> => {
  const kept = await lostIdsCheck(deps, stateDir, oldBoard, newBoard, command);
  return kept.ok || (await guardOn(deps, guardIds.deleteGuard, dirname(stateDir))) ? kept : ok(undefined);
};

export type SaveFile = { readonly path: string; readonly expected: string | null } & (
  | { readonly text: string; readonly mode?: number }
  | { readonly remove: true; readonly expected: string }
);

export interface SaveInput {
  readonly stateDir: string;
  readonly ready: StateRepoReady;
  readonly files: readonly SaveFile[];
  readonly moves?: readonly { readonly from: string; readonly to: string }[];
  readonly message: string;
  readonly command: CommandText;
  /** The marker can be repaired on disk without a Git identity. */
  readonly buildCommit?: false;
}

export interface PreparedSave extends SaveInput {
  readonly commit: string | null;
  readonly entries: StateEntries;
}

const noLock: CheckLock = async () => ok(undefined);

/** Make the whole commit from the checked texts, without a change to any state file. */
export const prepareSave = async (deps: Deps, input: SaveInput, checkLock: CheckLock = noLock): Promise<CliResult<PreparedSave>> => {
  const { stateDir, ready, files, moves = [], message, command } = input;
  const checked = new Set(ready.paths);
  const entries = new Map<string, IndexEntry | null>();
  const texts = new Map<string, string | null>();
  const valid = (path: string) => isPlainPath(path) && checked.has(path);
  const badPath = (path: string) => failure(`cannot save ${shownPath(path)}: it is not a checked plain path`);
  for (const { from, to } of moves) {
    if (!valid(from) || !valid(to)) return badPath(!valid(from) ? from : to);
    for (const [path, entry] of ready.oldEntries) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      const dest = `${to}${path.slice(from.length)}`;
      if (!valid(path) || !valid(dest)) return badPath(!valid(path) ? path : dest);
      entries.set(path, null);
      entries.set(dest, entry);
    }
  }
  for (const file of files) {
    if (!valid(file.path) || texts.has(file.path)) return badPath(file.path);
    texts.set(file.path, 'remove' in file ? null : file.text);
  }
  const sized = requireWithinCap(texts);
  if (!sized.ok) return sized;
  if (input.buildCommit === false) return ok({ ...input, entries: new Map(), commit: null });
  const blobs = await Promise.all([...texts].map(async ([path, text]) => {
    if (text === null) return ok([path, null] as const);
    const id = await storeStateBlob(deps, stateDir, text);
    const mode = ready.oldEntries.get(path)?.mode === '100755' ? '100755' : '100644';
    return id.ok ? ok([path, { id: id.value, mode }] as const) : id;
  }));
  for (const blob of blobs) {
    if (!blob.ok) return blob;
    const [path, entry] = blob.value;
    entries.set(path, entry);
  }
  for (const [path, entry] of entries) if (sameEntry(entry, ready.oldEntries.get(path))) entries.delete(path);
  if (entries.size === 0) return ok({ ...input, entries, commit: null });
  if (entries.has(BOARD)) {
    const entry = entries.get(BOARD);
    let board = texts.get(BOARD) ?? null;
    if (!texts.has(BOARD) && entry != null) {
      const moved = await boardOfEntry(deps, stateDir, [...ready.oldEntries.values()].find((old) => sameEntry(old, entry)) ?? null);
      if (!moved.ok) return moved;
      if (moved.value.kind !== 'text') return failure(`cannot save ${BOARD}: it is not a readable plain file`);
      board = moved.value.text;
    }
    const kept = await requireNoLostIds(deps, stateDir, ready.oldEntries.get(BOARD) ?? null, board, command);
    if (!kept.ok) return kept;
  }
  const indexFile = join(stateDir, 'locks', 'save-index');
  const clean = async (): Promise<CliResult<void>> => {
    const plain = await requireNoLinks(deps, stateDir, [dirname(indexFile)]);
    if (!plain.ok) return plain;
    const held = await checkLock();
    if (!held.ok) return held;
    const lock = await deps.fs.removeFile(`${indexFile}.lock`);
    return lock.ok ? deps.fs.removeFile(indexFile) : lock;
  };
  const cleaned = await clean();
  if (!cleaned.ok) return cleaned;
  const built = await buildStateCommit(deps, stateDir, ready, entries, message, indexFile, checkLock);
  const removed = await clean();
  if (!removed.ok) return removed;
  return built.ok ? ok({ ...input, entries, commit: built.value }) : built;
};
