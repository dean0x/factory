import { dirname, isAbsolute, normalize } from 'node:path';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { GIT_ENTRY, type TreeEntry } from '../core/git.js';
import { ok } from '../core/result.js';
import { namedItems, shownPath } from '../core/root-paths.js';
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
    path !== '' &&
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
