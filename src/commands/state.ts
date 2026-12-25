import { failure, usageError, type CliResult } from '../cli/errors.js';
import { requireLocalKind } from '../board/local.js';
import { findLostAnswers } from '../board/repair-answers.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { isFileMode, requireGitAccepts, stateBlobTextOf, stateHeadOf, stateIndexEntryAt, type IndexEntry } from '../core/git.js';
import { ok } from '../core/result.js';
import { namedItems, shownPath } from '../core/root-paths.js';
import { guardOn, guardValuesFor } from '../guards/effective.js';
import {
  commands,
  commandLines,
  commandText,
  dirs,
  files,
  flags,
  flagText,
  guardIds,
  maxFileBytes,
  schemaIds,
  stateCommands,
  stateGuard,
  stateRepair,
} from '../names.js';
import { recipes, type RecipeRegistry } from '../recipes/index.js';
import { layoutOf } from '../state/layout.js';
import { listRepair, undoRepair, type LostAnswers } from '../state/repair.js';
import { openNodeConfig } from './board-open.js';
import {
  BOARD_NOT_PLAIN,
  BOARD_RESTORE_COMMAND,
  BOARD_TOO_LARGE,
  boardOfEntry,
  earlierReadableBoard,
  headBoardEntry,
  holdsBoardFile,
  type BoardAtCommit,
} from '../state/head-board.js';
import { itemIdsOf, lostItemIds, type LostIdsFault } from '../state/item-ids.js';

const BOARD = files.board;

/** Where a fault is: in the board of the last commit, or in the board of this commit. */
type FaultSide = LostIdsFault['side'];

const SIDE_WORDS: Readonly<Record<FaultSide, string>> = { before: 'the last commit', after: 'this commit' };

const GUARD_LINE = commandText(commandLines.stateGuard);

/** The remedy lines name the command that stopped the commit, because git runs it and a person does not. */
const GIT_RUNS_GUARD = `Git runs "${GUARD_LINE}" before each commit.`;

const SIDE_REMEDY: Readonly<Record<FaultSide, string>> = {
  before:
    `Restore ${BOARD} from an older commit that holds a board that can be read (one of the last ${stateGuard.restoreBound} commits of the file) ` +
    `with "${BOARD_RESTORE_COMMAND}", then commit. ${GIT_RUNS_GUARD}`,
  after: `Repair ${BOARD}, or put it back, then commit again. ${GIT_RUNS_GUARD}`,
};

/** A board that can not be read: the check fails closed, and the commit stops. */
const contentFault = (side: FaultSide, reason: string): CliResult<never> =>
  failure(`cannot read ${BOARD} of ${SIDE_WORDS[side]}: ${reason}`, SIDE_REMEDY[side]);

/** A read of git that failed: the check fails closed, and the commit stops. */
const gitFault = (message: string): CliResult<never> =>
  failure(message, `Run "git status" in ${dirs.state}, then commit again. ${GIT_RUNS_GUARD}`);

/** The text of the board in the index. The mode is checked before the file is read, and the size after it. */
const indexBoardText = async (deps: Deps, dir: string, entry: IndexEntry): Promise<CliResult<string>> => {
  if (!isFileMode(entry.mode)) return contentFault('after', BOARD_NOT_PLAIN);
  const text = await stateBlobTextOf(deps, dir, entry.id);
  if (!text.ok) return gitFault(text.error.message);
  return Buffer.byteLength(text.value, 'utf8') > maxFileBytes ? contentFault('after', BOARD_TOO_LARGE) : text;
};

/** The board that the new board is compared with: its text, or null when there is nothing to compare with. */
interface Comparison {
  readonly text: string | null;
  /** True when the board at the last commit can not be read and the text is from an older commit. */
  readonly older: boolean;
}

/** Whether the board at the last commit can be read: its text, or the reason that it can not. */
type HeadReading = { readonly readable: true; readonly text: string } | { readonly readable: false; readonly why: string };

const readingOf = (head: Exclude<BoardAtCommit, { readonly kind: 'absent' }>): HeadReading => {
  if (head.kind === 'unreadable') return { readable: false, why: head.reason };
  const ids = itemIdsOf(head.text);
  return ids.ok ? { readable: true, text: head.text } : { readable: false, why: ids.error };
};

/**
 * The board to compare the new board with. `newId` is the object id of the new board, or null when the commit has none. A board at
 * the last commit that can be read is the one. A board that can not be read (bad JSON, another shape, not a plain file, too large)
 * sends the walk back through the history of the file to the last board that can be read. When the history starts first, there is
 * nothing to compare with. When the bound ends the walk first, the check stops (fail closed), with one way out: a new board that is
 * the same file as the board at one of the next commits of the file is a board that a person put back from an older commit (the
 * remedy of the stop). It has nothing to compare with, and the caller checks that it can be read.
 */
const comparisonOf = async (deps: Deps, dir: string, head: BoardAtCommit, newId: string | null): Promise<CliResult<Comparison>> => {
  if (head.kind === 'absent') return ok({ text: null, older: false });
  const reading = readingOf(head);
  if (reading.readable) return ok({ text: reading.text, older: false });
  const earlier = await earlierReadableBoard(deps, dir);
  if (!earlier.ok) return gitFault(earlier.error.message);
  if (earlier.value.kind === 'bound') {
    const restored = newId === null ? ok(false) : await holdsBoardFile(deps, dir, earlier.value.beyond, newId);
    if (!restored.ok) return gitFault(restored.error.message);
    if (restored.value) return ok({ text: null, older: false });
    return contentFault(
      'before',
      `${reading.why}, and none of the ${stateGuard.historyBound} older commits of the file holds a board that can be read`,
    );
  }
  return ok({ text: earlier.value.kind === 'text' ? earlier.value.text : null, older: true });
};

const OLDER_NOTE = 'The last commit holds a board that can not be read, so the check compared with an older commit.';

/**
 * Check the commit that git is making in the state repo `dir`: it must not remove an item id from the board. Git gives the index
 * of the commit through `GIT_INDEX_FILE`, so a commit of all files (`-a`) and a commit of a list of paths are read as they are made.
 * - The board in the index and the board at the last commit are the same file (same id): nothing changed, and the check passes.
 *   That holds also for a board that can not be read, so a commit of other files is not held back.
 * - A repo with no commit, or a last commit with no board, has no id that can be lost.
 * - A board at the last commit that can not be read is compared through `comparisonOf`: a repair keeps every id of the last board
 *   that can be read, and it is a normal commit. When no board within the bound can be read, only a board that is the same file as
 *   the board of an older commit of the file passes (a board put back with the remedy), if it can be read.
 * - Any other case compares the ids (`lostItemIds`). A new board that can not be read, or a read of git that fails, stops the
 *   commit: the check fails closed.
 * The check reads and writes nothing.
 */
const checkBoardChange = async (deps: Deps, dir: string): Promise<CliResult<void>> => {
  const accepted = await requireGitAccepts(deps, dir);
  if (!accepted.ok) return gitFault(accepted.error.message);
  const index = await stateIndexEntryAt(deps, dir, BOARD, deps.env['GIT_INDEX_FILE']);
  if (!index.ok) return gitFault(index.error.message);
  const head = await stateHeadOf(deps, dir);
  if (!head.ok) return gitFault(head.error.message);
  const headEntry = await headBoardEntry(deps, dir, head.value !== null);
  if (!headEntry.ok) return gitFault(headEntry.error.message);
  if (headEntry.value === null && index.value === null) return ok(undefined);
  if (headEntry.value !== null && index.value !== null && headEntry.value.id === index.value.id) return ok(undefined);

  const before = await boardOfEntry(deps, dir, headEntry.value);
  if (!before.ok) return gitFault(before.error.message);
  const after = index.value === null ? ok(null) : await indexBoardText(deps, dir, index.value);
  if (!after.ok) return after;
  const compared = await comparisonOf(deps, dir, before.value, index.value === null ? null : index.value.id);
  if (!compared.ok) return compared;

  const lost = lostItemIds(compared.value.text, after.value);
  if (!lost.ok) return contentFault(lost.error.side, lost.error.reason);
  if (lost.value.length === 0) return ok(undefined);
  const removed = `this commit removes ${lost.value.length === 1 ? 'the item id' : 'the item ids'} ${namedItems(lost.value.map(shownPath))} from ${BOARD}.`;
  return failure(`${removed} ${compared.value.older ? `${OLDER_NOTE} ` : ''}Mark an item closed, never remove it.`);
};

/**
 * `state guard`: git runs it as the hook of the state repo. It takes no word. The check runs first, so a commit that it passes reads
 * no guard value. A stop counts only while the delete guard of the node is on; the installed hook stays the same for both values.
 */
export const runStateGuard = async (deps: Deps, words: readonly string[]): Promise<CliResult<CommandOutput>> => {
  if (words.length > 0) return usageError(`${GUARD_LINE} takes no argument`, `Git runs "${GUARD_LINE}", not a person.`);
  const checked = await checkBoardChange(deps, deps.cwd);
  if (!checked.ok && (await guardOn(deps, guardIds.deleteGuard))) return checked;
  return ok({ lines: [], json: { schema: schemaIds.stateGuard, passed: true }, warnings: [], failed: false });
};

export interface StateOptions {
  /** The words after the command: the subcommand, then its arguments. */
  readonly words: readonly string[];
  readonly home?: string | undefined;
  readonly undo?: boolean;
  readonly json?: boolean;
}

const SUBCOMMANDS = Object.values(stateCommands).join(', ');

const needsUsage = (what: string): CliResult<never> =>
  usageError(what, `Run "${commandText(commands.state)} ${flagText(flags.help)}".`);

const textLine = (text: string): OutLine => ({ level: 'text', text });
const pathLines = (title: string, paths: readonly string[]): OutLine[] =>
  paths.length === 0 ? [] : [textLine(title), ...paths.map((path) => textLine(`  ${shownPath(path)}`))];
const NOTHING = 'No board files need repair. The previous write can be saved already. Look at the board before you repeat a command.';

/** The answers that only the log on disk holds, so a person can record them again after an undo. */
const lostAnswerLines = (answers: LostAnswers): OutLine[] => {
  if (answers === null) return [textLine(`${files.decisionLog} can not be read, so its answers are not in this list.`)];
  if (answers.length === 0) return [];
  const shown = answers.slice(0, stateRepair.maxShownAnswers);
  return [
    textLine('Answers that the last commit does not hold:'),
    ...shown.map(({ item, decision }) => textLine(`  ${displayLine(item)}: ${displayLine(decision)}`)),
    ...(answers.length > shown.length ? [textLine(`  and ${answers.length - shown.length} more`)] : []),
  ];
};

const runRepair = async (deps: Deps, options: StateOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const opened = await openNodeConfig(deps, options.home, registry, commands.state);
  if (!opened.ok) return opened;
  const { home, config } = opened.value;
  const local = requireLocalKind(config.core.tracker.kind, commands.state, await guardValuesFor(deps));
  if (!local.ok) return local;
  const layout = layoutOf(home);
  const schema = schemaIds.stateRepair;
  if (options.undo !== true) {
    const listed = await listRepair(deps, layout, findLostAnswers);
    if (!listed.ok) return listed;
    const { changed, other, answers } = listed.value;
    const lines = changed.length === 0 ? [textLine(NOTHING)] : pathLines('Board files that changed:', changed);
    const notes = lostAnswerLines(answers);
    if (options.json === true) for (const { text } of notes) deps.warn(text);
    return ok({ lines: [...lines, ...pathLines('Other changes:', other), ...notes],
      json: { schema, action: stateRepair.list, changed, other }, warnings: [], failed: false });
  }
  const undone = await undoRepair(deps, layout, findLostAnswers);
  if (!undone.ok) return undone;
  const { restored, removed, left, copies, problem, answers } = undone.value;
  const lines = [...pathLines('Restored:', restored), ...pathLines('Removed:', removed), ...pathLines('Still changed:', left), ...pathLines('Private copies:', copies)];
  if (problem !== null) lines.unshift(textLine(problem));
  if (lines.length === 0) lines.push(textLine(NOTHING));
  const notes = lostAnswerLines(answers);
  if (options.json === true) {
    if (problem !== null) deps.warn(problem);
    for (const { text } of notes) deps.warn(text);
  }
  const failed = problem !== null || left.length > 0;
  return ok({ lines: [...lines, ...notes].map((line) => failed ? { ...line, level: 'fail' } : line),
    json: { schema, action: stateRepair.undo, restored, removed, left, copies }, warnings: [], failed });
};

/** `state guard` is the Git hook. `state repair` is a command for a person. */
export const runState = async (deps: Deps, options: StateOptions, registry: RecipeRegistry = recipes): Promise<CliResult<CommandOutput>> => {
  const [subcommand, ...args] = options.words;
  switch (subcommand) {
    case undefined:
      return needsUsage(`${commandText(commands.state)} needs a subcommand: ${SUBCOMMANDS}`);
    case stateCommands.guard:
      if (options.home !== undefined || options.undo === true) return needsUsage(`${GUARD_LINE} does not accept ${flagText(options.home === undefined ? flags.undo : flags.home)}`);
      return runStateGuard(deps, args);
    case stateCommands.repair:
      return args.length === 0 ? runRepair(deps, options, registry) : needsUsage(`${commandText(commandLines.stateRepair)} takes no argument`);
    default:
      return needsUsage(`unknown subcommand ${JSON.stringify(subcommand)}. The subcommands are: ${SUBCOMMANDS}`);
  }
};
