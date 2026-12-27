import { failure, notReady, usageError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { toolNames } from '../core/tools.js';
import {
  joinPaneArgs,
  parseSlotList,
  parseSummonMark,
  setPaneOptionArgs,
  slotListArgs,
  summonMarkText,
  summonTimerArgs,
  swapPaneArgs,
  unsetPaneOptionArgs,
  type PaneRow,
  type SlotRow,
  type SummonMark,
} from '../launch/tmux.js';
import { requireSession, tmuxCall, tmuxStep } from '../launch/tmux-run.js';
import { commandLines, commands, commandText, roles, summonLimits, tmuxNames } from '../names.js';
import { closePane, readPanes, requireBoundPane, type BoundPane } from './panes.js';

/**
 * The slot of the view window (design 4.11). The window `view` holds the coordinator and one slot. The slot shows the board, or
 * a worker pane on request: `summon` swaps the pane of a worker with the pane in the slot, writes the summon mark on the board
 * pane, and starts one timer. The summon mark is the pane id of the summoned pane and a random token. The timer swaps the panes
 * back only while the mark still holds its token, so a newer summon, or `layout`, makes an older timer do nothing.
 *
 * While a pane is summoned, the board pane sits in the window `workers`, and it keeps its board mark and its summon mark. The
 * marks are pane options.
 */

/** What the slot marks of the session say. */
export interface SlotState {
  readonly rows: readonly SlotRow[];
  /** The first pane that carries the board mark, or null for none. */
  readonly board: SlotRow | null;
  /** The summon mark of the board pane, or null for none. */
  readonly summon: SummonMark | null;
}

const layoutLine = (): string => commandText(commands.layout);

/** The command that summons the worker, without the program name. */
const summonWords = (workerId: string): string => `${commandLines.workerSummon} ${workerId}`;

/** The command line that summons the worker: the line to run again after a fix. */
const summonLine = (workerId: string): string => commandText(summonWords(workerId));

/** Every pane of the session with its window and its slot marks, from one list call. A list that does not parse is a failure. */
export const readSlotRows = async (deps: Deps, session: string): Promise<CliResult<readonly SlotRow[]>> => {
  const listed = await tmuxStep(deps, slotListArgs(session));
  if (!listed.ok) return listed;
  const rows = parseSlotList(listed.value);
  return rows.ok ? ok(rows.value) : failure(`cannot read the slot marks: ${rows.error}`);
};

/** What the slot marks of the panes say. */
export const slotStateOf = (rows: readonly SlotRow[]): SlotState => {
  const board = rows.find((row) => row.board) ?? null;
  return { rows, board, summon: board === null ? null : parseSummonMark(board.summonText) };
};

const inView = (row: SlotRow): boolean => row.window === tmuxNames.windowView;

export interface WorkerPanesRequest {
  /** The node home, the root of the config repo: an absolute path. */
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  readonly workerId: string;
  /** The command that a person runs again after a fix, without the program name (`commandText` adds it). */
  readonly again: string;
  /**
   * The list of the panes of the session that the caller read already, after it checked that the session is its own. A call
   * with no list reads the session and the list by itself. Each pane of the worker is read again by its id in both cases.
   */
  readonly panes?: readonly PaneRow[];
}

/** The panes that belong to a worker: each one carries its mark. */
export interface WorkerPanes {
  readonly live: readonly BoundPane[];
  /** Panes whose program ended. */
  readonly dead: readonly BoundPane[];
}

/**
 * The panes of the worker. Each one is read again by its id and must still have the mark (`requireBoundPane`). A session that does
 * not run has no panes.
 */
export const readWorkerPanes = async (deps: Deps, request: WorkerPanesRequest): Promise<CliResult<WorkerPanes>> => {
  const { home, session, workerId, again, panes } = request;
  const listed = panes === undefined ? await readPanes(deps, session, home) : ok(panes);
  if (!listed.ok) return listed;
  const ids = new Set((listed.value ?? []).filter((row) => row.worker === workerId).map((row) => row.paneId));
  const bound: BoundPane[] = [];
  for (const paneId of ids) {
    const pane = await requireBoundPane(deps, { paneId, workerId, again });
    if (!pane.ok) return pane;
    bound.push(pane.value);
  }
  return ok({ live: bound.filter((pane) => !pane.dead), dead: bound.filter((pane) => pane.dead) });
};

export interface SummonRequest {
  /** The factory folder: an absolute path. */
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  /** The id of a worker: a slug. The caller has checked that the worker has a record. */
  readonly workerId: string;
  /** The time of the summon in minutes, within `summonLimits`. */
  readonly minutes: number;
}

export interface SummonOutcome {
  /** The pane of the worker that the slot shows now. */
  readonly pane: string;
  /** The board pane. */
  readonly board: string;
  readonly minutes: number;
  /** The time when the timer swaps the board back. */
  readonly until: Date;
  /** False when the pane was in the slot already: the call then only started a new timer with a new token. */
  readonly swapped: boolean;
}

const SECONDS_PER_MINUTE = 60;
const MS_PER_SECOND = 1000;

/** The pane that holds the slot now: the summoned pane while it is in the view window, else the board pane, which must be there. */
const holderOf = ({ rows, summon }: SlotState, board: SlotRow, workerId: string): CliResult<SlotRow> => {
  const summoned = rows.find((row) => row.paneId === summon?.pane && inView(row));
  if (summoned !== undefined) return ok(summoned);
  return inView(board)
    ? ok(board)
    : failure(
        `the board pane ${board.paneId} is not in the window ${tmuxNames.windowView}`,
        `Join the pane ${board.paneId} to the window ${tmuxNames.windowView} with the tmux command join-pane. Then run "${summonLine(workerId)}" again.`,
      );
};

/**
 * Shows the pane of a worker in the slot of the view window for `minutes`. In order:
 * 1. the tmux session of the node must run (exit 3) and belong to this factory folder (exit 4);
 * 2. the worker must have one live pane (`readWorkerPanes`): none is exit 3 and names `worker resume`, and two are exit 2;
 * 3. the slot marks are read;
 * 4. the pane of the worker is swapped with the pane that holds the slot (the board pane, or the pane of an earlier summon), unless
 *    it holds the slot already;
 * 5. a new token goes into the summon mark of the board pane, and one timer starts. A failed mark swaps the panes back. A failed
 *    timer keeps the slot and names `layout`, which shows the board again.
 */
export const summonWorker = async (deps: Deps, request: SummonRequest): Promise<CliResult<SummonOutcome>> => {
  const { home, session, workerId, minutes } = request;
  const ready = await requireSession(deps, session, home, summonLine(workerId));
  if (!ready.ok) return ready;
  const panes = await readWorkerPanes(deps, { home, session, workerId, again: summonWords(workerId) });
  if (!panes.ok) return panes;
  const { live } = panes.value;
  const [target] = live;
  if (target === undefined) {
    return notReady(
      `the ${roles.worker} ${workerId} has no pane that runs`,
      `Run "${commandText(commandLines.workerResume)} ${workerId}" to start it. Then run "${summonLine(workerId)}" again.`,
    );
  }
  if (live.length > 1) {
    return usageError(
      `the ${roles.worker} ${workerId} has ${live.length} live panes: ${live.map((row) => row.paneId).join(', ')}`,
      `Close all but one of these panes in tmux. Then run "${summonLine(workerId)}" again.`,
    );
  }

  const rows = await readSlotRows(deps, session);
  if (!rows.ok) return rows;
  const state = slotStateOf(rows.value);
  const { board } = state;
  if (board === null) {
    return failure(
      `no pane of the tmux session ${session} carries the board mark`,
      `The window ${tmuxNames.windowView} needs the board pane that ${commandText(commands.start)} makes. End the tmux session, then run "${commandText(commands.start)}".`,
    );
  }
  const holder = holderOf(state, board, workerId);
  if (!holder.ok) return holder;

  const token = deps.randomHex(summonLimits.tokenBytes);
  if (!token.ok) return token;
  const swap = swapPaneArgs(target.paneId, holder.value.paneId);
  const seconds = minutes * SECONDS_PER_MINUTE;

  const swapped = holder.value.paneId !== target.paneId;
  if (swapped) {
    const done = await tmuxStep(deps, swap);
    if (!done.ok) return done;
  }
  const mark = summonMarkText(target.paneId, token.value);
  const marked = await tmuxStep(deps, setPaneOptionArgs(board.paneId, tmuxNames.optionSummon, mark));
  if (!marked.ok) {
    if (swapped) await tmuxCall(deps, swap);
    return marked;
  }
  const started = await tmuxStep(deps, summonTimerArgs({ seconds, board: board.paneId, pane: target.paneId, token: token.value }));
  if (!started.ok) {
    return failure(
      `the timer of the summon did not start: ${started.error.message}`,
      `The slot keeps showing the ${roles.worker} ${workerId}. Run "${layoutLine()}" to show the board again.`,
    );
  }
  return ok({
    pane: target.paneId,
    board: board.paneId,
    minutes,
    until: new Date(deps.now().getTime() + seconds * MS_PER_SECOND),
    swapped,
  });
};

/** What `restoreSlot` did. */
export type RestoreOutcome =
  /** No pane was summoned: nothing changed. */
  | { readonly kind: 'none' }
  /** The summoned pane went back to its place, and the board is in the slot again. */
  | { readonly kind: 'restored'; readonly board: string; readonly pane: string }
  /** The summon mark named a pane that is not in the slot. The mark is unset, and no pane moved. */
  | { readonly kind: 'cleared'; readonly board: string; readonly pane: string; readonly reason: string };

/** Why a summon mark gets no swap: the summoned pane is gone, the board pane is in the view window already, or the pane is elsewhere. */
const notRestoredBecause = (held: SlotRow | undefined, board: SlotRow): string => {
  if (held === undefined) return 'the pane is gone';
  if (inView(board)) return `the board pane is in the window ${tmuxNames.windowView} already`;
  return `the pane is not in the window ${tmuxNames.windowView}`;
};

/**
 * Shows the board in the slot again, from the slot marks that the caller read. A summoned pane that holds the slot is swapped back
 * with the board pane, and the summon mark is unset, so a timer that is still waiting does nothing. A summon mark that names a pane
 * that is gone, or a pane that is not in the view window, is unset with no swap.
 */
export const restoreSlot = async (deps: Deps, state: SlotState): Promise<CliResult<RestoreOutcome>> => {
  const { board, summon, rows } = state;
  if (board === null || summon === null) return ok({ kind: 'none' });
  const unset = unsetPaneOptionArgs(board.paneId, tmuxNames.optionSummon);
  const held = rows.find((row) => row.paneId === summon.pane);
  if (held === undefined || !inView(held) || inView(board)) {
    const cleared = await tmuxStep(deps, unset);
    if (!cleared.ok) return cleared;
    return ok({ kind: 'cleared', board: board.paneId, pane: summon.pane, reason: notRestoredBecause(held, board) });
  }
  const swapped = await tmuxStep(deps, swapPaneArgs(held.paneId, board.paneId));
  if (!swapped.ok) return swapped;
  const cleared = await tmuxStep(deps, unset);
  if (!cleared.ok) return cleared;
  return ok({ kind: 'restored', board: board.paneId, pane: held.paneId });
};

/**
 * The hint for a board pane that is not in the window `view` after `restoreSlot`: the tmux command that joins it to a pane of that
 * window. A restore that swapped the board back leaves no hint. A session with no pane in the window `view` has none too, because
 * no command can join a pane to a window that is not there. Nothing joins by itself: a person can have moved the board on purpose,
 * so factory names the command and the person runs it.
 */
export const boardJoinHint = (state: SlotState, outcome: RestoreOutcome): string | null => {
  const { board, rows } = state;
  const beside = rows.find(inView);
  if (board === null || beside === undefined || outcome.kind === 'restored' || inView(board)) return null;
  const command = [toolNames.tmux, ...joinPaneArgs(board.paneId, beside.paneId)].map(shellWord).join(' ');
  return `The board pane ${board.paneId} is not in the window ${tmuxNames.windowView}, so the slot holds no board. Run "${command}" to bring it back.`;
};

/**
 * Shows the board in the slot again when a summon put this pane in the slot, before a command closes the pane. A pane that is
 * closed in the slot leaves the view window with no slot, and then no command can bring the board back. A summon mark that names
 * another pane, no summon mark, and slot marks that cannot be read change nothing.
 */
const releaseSlot = async (deps: Deps, session: string, pane: string): Promise<CliResult<void>> => {
  const rows = await readSlotRows(deps, session);
  if (!rows.ok) return ok(undefined);
  const state = slotStateOf(rows.value);
  if (state.summon?.pane !== pane) return ok(undefined);
  const restored = await restoreSlot(deps, state);
  return restored.ok ? ok(undefined) : restored;
};

/** Closes a pane of a worker by its id (`closePane`), after `releaseSlot`: a pane is never closed while a summon holds it in the slot. */
export const closeWorkerPane = async (deps: Deps, session: string, pane: string): Promise<CliResult<'closed' | 'gone'>> => {
  const released = await releaseSlot(deps, session, pane);
  return released.ok ? closePane(deps, pane) : released;
};
