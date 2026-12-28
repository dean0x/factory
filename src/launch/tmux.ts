import { err, ok, type Result } from '../core/result.js';
import { toolNames } from '../core/tools.js';
import { commands as programCommands, env, flags, flagText, itemCommands, summonLimits, tmuxNames } from '../names.js';

export type TmuxArgs = readonly string[];

/** The target of a session by its exact name. A bare name would also match the start of another name. */
export const sessionTarget = (id: string): string => `=${id}`;

/**
 * A window of the session. The colon makes the target a window, also when the name is empty.
 * The commands for options and new windows take a pane or window target, which a bare `=name` is not.
 */
const windowTarget = (id: string, window: string): string => `${sessionTarget(id)}:${window}`;

/** In an argument list, this word ends a tmux command and starts the next one. */
const NEXT_COMMAND = ';';

/**
 * tmux reads a word that ends in a semicolon as the end of a command, and the words after it as the next command.
 * A word that comes from outside, such as a path, can end in a semicolon. A backslash before the last semicolon makes
 * the semicolon part of the word, and tmux drops the backslash. This keeps every path usable, and it needs no check.
 */
const literalWord = (word: string): string =>
  word.endsWith(NEXT_COMMAND) ? `${word.slice(0, -NEXT_COMMAND.length)}\\${NEXT_COMMAND}` : word;

/** One tmux command as an argument list. No word of it ends the command. */
const call = (...words: readonly string[]): TmuxArgs => words.map(literalWord);

/**
 * Joins tmux commands, each a list of words, into one argument list that tmux runs as a chain in one call. Every word goes
 * through `call`, so a word that ends in a semicolon stays one word, and only the joiner between two commands ends a command.
 * tmux stops the chain at the first command that fails.
 */
export const chainedArgs = (commands: readonly (readonly string[])[]): TmuxArgs =>
  commands.flatMap((words, index) => (index === 0 ? call(...words) : [NEXT_COMMAND, ...call(...words)]));

/** The left pane of the view window is the coordinator, the right pane is the slot. */
const LEFT_PANE = '{left}';
const RIGHT_PANE = '{right}';

/** The pane of the coordinator: the left pane of the view window. */
const coordinatorPane = (id: string): string => `${windowTarget(id, tmuxNames.windowView)}.${LEFT_PANE}`;

export const hasSessionArgs = (id: string): TmuxArgs => call('has-session', '-t', sessionTarget(id));

/**
 * Asks whether the program of the coordinator pane has ended. The output is `1` for an ended program and `0` for a program
 * that runs. The pane stays after its program ended, because of remain-on-exit. `display-message` names the one pane
 * exactly, so the answer never comes from the slot pane.
 */
export const coordinatorEndedArgs = (id: string): TmuxArgs =>
  call('display-message', '-p', '-t', coordinatorPane(id), '#{pane_dead}');

/** The node home that a session holds in its option. `-q` gives an empty answer, not an error, for a session without the option. */
export const showHomeArgs = (id: string): TmuxArgs =>
  call('show-options', '-q', '-v', '-t', windowTarget(id, ''), tmuxNames.optionHome);

export const killSessionArgs = (id: string): TmuxArgs => call('kill-session', '-t', sessionTarget(id));

export const attachArgs = (id: string): TmuxArgs => call('attach', '-t', sessionTarget(id));

export const switchArgs = (id: string): TmuxArgs => call('switch-client', '-t', sessionTarget(id));

/** The command that a person types to attach to the session. */
export const attachHint = (id: string): string => `${toolNames.tmux} attach -t ${id}`;

/** The pane id of tmux: a percent sign and digits, for example `%12`. tmux makes the id, and a pane keeps it as long as it lives. */
const PANE_ID_PATTERN = /^%[0-9]+$/;

export const isPaneId = (text: string): boolean => PANE_ID_PATTERN.test(text);

const refuse = (what: string): Result<never, string> => err(`the tmux call refuses ${what}`);

/** Two or more hash signs before `[`: tmux 3.0 and 3.1 give half of them, and a newer tmux leaves each one. */
const UNSAFE_FOLDER = '##[';

/** A hash sign that the expansion of tmux does not keep by itself. */
const EXPANDED_HASH = /#(?!\[)/g;

/**
 * The word after `-c` for a folder. tmux expands formats in that word one time, so a hash sign of a folder name can name another
 * folder or start a command. Two hash signs give one. One hash sign before `[` stays as it is. Two or more before `[` have no word
 * that is right in each version, so the folder is refused.
 */
export const tmuxFolderWord = (folder: string): Result<string, string> =>
  folder.includes(UNSAFE_FOLDER) ? refuse('a folder with two hash signs before [') : ok(folder.replace(EXPANDED_HASH, '##'));

const PANE_ID_FORMAT = '#{pane_id}';

/** The words of one line of the pane list. No valid value holds this word, and a printable word survives the output of tmux. */
const FIELD_SEPARATOR = '|';

/** The format of one line of the pane list. The worker option is last, because a person or a program can set its value. */
const PANE_FACTS_FORMAT = [PANE_ID_FORMAT, '#{pane_pid}', '#{pane_dead}', ''].join(FIELD_SEPARATOR);
const PANE_LIST_FORMAT = `${PANE_FACTS_FORMAT}#{${tmuxNames.optionWorker}}`;

/** List every pane on this server. The worker field stays empty. */
export const allPaneListArgs = (): TmuxArgs => call('list-panes', '-a', '-F', PANE_FACTS_FORMAT);

/** Lists every pane on this server with its tmux session and its marks. `parseAgentPanes` reads the output. */
export const agentPaneListArgs = (): TmuxArgs =>
  call('list-panes', '-a', '-F', [PANE_ID_FORMAT, '#{pane_pid}', '#{pane_dead}', '#{session_name}',
    `#{==:#{${tmuxNames.optionNode}},#{session_name}}`, `#{${tmuxNames.optionWorker}}`].join(FIELD_SEPARATOR));

/** Lists every pane of every window of the session, one line for each pane. `parsePaneList` reads the output. */
export const paneListArgs = (id: string): TmuxArgs =>
  call('list-panes', '-s', '-t', windowTarget(id, ''), '-F', PANE_LIST_FORMAT);

/** The flags of the fields: `1` is true and `0` is false. Any other text gives null. */
const flagsOf = (fields: readonly string[]): readonly boolean[] | null => {
  const flags: boolean[] = [];
  for (const field of fields) {
    if (field !== '0' && field !== '1') return null;
    flags.push(field === '1');
  }
  return flags;
};

/**
 * Lists every pane of the session with the facts that tell a pane of factory from another one. tmux compares each mark, so no
 * text of a mark is read. The two texts of the program come last. `parseSessionPanes` reads the output.
 */
export const sessionPaneListArgs = (id: string): TmuxArgs =>
  call('list-panes', '-s', '-t', windowTarget(id, ''), '-F', [
    PANE_ID_FORMAT,
    '#{pane_dead}',
    optionIs(tmuxNames.optionWorker, ''),
    optionIs(tmuxNames.optionNode, id),
    optionIs(tmuxNames.optionSlot, tmuxNames.slotBoard),
    optionIs(tmuxNames.optionSpare, '1'),
    `#{==:#{window_name},${tmuxNames.windowRefresh}}`,
    '#{pane_current_command}',
    '#{pane_start_command}',
  ].join(FIELD_SEPARATOR));

export interface SessionPane {
  readonly paneId: string;
  readonly dead: boolean;
  readonly worker: boolean;
  readonly coordinator: boolean;
  readonly board: boolean;
  /** True for the empty pane that a new workers window starts with. */
  readonly spare: boolean;
  /** True when the pane is in a window with the name of the refresh window. */
  readonly refreshWindow: boolean;
  /** The program in front in the pane. */
  readonly program: string;
  /** The command that made the pane, as tmux shows it. It can hold a token, so no output shows it. */
  readonly startCommand: string;
}

/** The count of fields before the program: the id and the six flags of the read. */
const FIELDS_BEFORE_PROGRAM = 7;

/** Reads the output of the call from `sessionPaneListArgs`. The error names no text of the output. */
export const parseSessionPanes = (text: string): Result<readonly SessionPane[], string> => {
  const panes: SessionPane[] = [];
  for (const line of text.split('\n').filter((part) => part !== '')) {
    const fields = line.split(FIELD_SEPARATOR);
    const [paneId = '', , , , , , , program = ''] = fields;
    const flags = flagsOf(fields.slice(1, FIELDS_BEFORE_PROGRAM));
    if (fields.length <= FIELDS_BEFORE_PROGRAM + 1 || !isPaneId(paneId) || flags === null) {
      return err('the read gives a line that is not the line of a pane');
    }
    const [dead = false, noWorker = false, coordinator = false, board = false, spare = false, refreshWindow = false] = flags;
    panes.push({
      paneId, dead, worker: !noWorker, coordinator, board, spare, refreshWindow, program,
      startCommand: fields.slice(FIELDS_BEFORE_PROGRAM + 1).join(FIELD_SEPARATOR),
    });
  }
  return ok(panes);
};

/** Prints the line of one pane, in the format of the pane list. `parsePaneList` reads the output. */
export const paneReadArgs = (pane: string): TmuxArgs => call('display-message', '-p', '-t', pane, PANE_LIST_FORMAT);

/**
 * Prints the text on the screen of one pane, for the pane id only: the visible lines, with no escape sequences and no scroll-back.
 * The call fails for a pane that does not exist. The caller reads the bottom lines of the output.
 */
export const capturePaneArgs = (pane: string): TmuxArgs => call('capture-pane', '-p', '-t', pane);

/** As `capturePaneArgs`, with the escape codes of the colours and attributes (`styledLines` reads the output). */
export const styledCaptureArgs = (pane: string): TmuxArgs => call('capture-pane', '-e', '-p', '-t', pane);

/**
 * Prints the count of the open modes of one pane, for the pane id only: a mode is, for example, the copy mode. A pane in a mode takes
 * the keys itself, so they never reach the program of the pane. `isInMode` reads the output.
 */
export const paneModeArgs = (pane: string): TmuxArgs => call('display-message', '-p', '-t', pane, '#{pane_in_mode}');

/** Reads the output of `paneModeArgs`: tmux prints the count of the open modes. */
export const isInMode = (text: string): boolean => Number(text) > 0;

/**
 * True when the answer of a pane read, in a format of fields with the separator, says that tmux has no such pane. The read of a
 * pane id that does not exist exits 0, and tmux prints the format with every field empty (the target of the read may fail), so
 * the exit code does not tell: the first field, the pane id, is empty. Text with no field at all is not this answer.
 */
export const paneAbsent = (text: string): boolean => {
  const [first = '', ...more] = text.split(FIELD_SEPARATOR);
  return more.length > 0 && first.trim() === '';
};

/** The compare of a pane option with a text, which tmux does: `1` for a pane with that value and `0` for any other pane. */
const optionIs = (option: string, value: string): string => `#{==:#{${option}},${value}}`;

/**
 * Prints the facts that a command needs before it acts on the pane of a worker, for the pane id only: the id, the pid and the end
 * flag; then two flags that tmux computes itself (the pane has the worker mark of this worker, the pane is in the window `view`);
 * then the start command of the pane, last. `parsePaneBind` reads the output.
 */
export const paneBindArgs = (pane: string, workerId: string): TmuxArgs => {
  const format = [
    PANE_ID_FORMAT,
    '#{pane_pid}',
    '#{pane_dead}',
    optionIs(tmuxNames.optionWorker, workerId),
    `#{==:#{window_name},${tmuxNames.windowView}}`,
    '#{pane_start_command}',
  ].join(FIELD_SEPARATOR);
  return call('display-message', '-p', '-t', pane, format);
};

/** What the read of `paneBindArgs` finds. */
export interface PaneBind {
  readonly paneId: string;
  readonly pid: number;
  readonly dead: boolean;
  /** True when the worker mark of the pane is the worker id of the call. */
  readonly marked: boolean;
  /** True when the pane is in the window `view`. */
  readonly view: boolean;
  /** The command that made the pane, as tmux shows it. Empty for a pane that runs the shell. */
  readonly startCommand: string;
}

/** The count of fields before the start command: the id, the pid, the end flag and the two flags of the read. */
const FIELDS_BEFORE_START = 5;

/**
 * Reads the output of the call from `paneBindArgs`: one line, with five fields that have a fixed form and the start command
 * after the fifth separator. The start command is the rest of the line, because it holds text of the launch (paths, the PATH)
 * that can hold the separator, and it holds no new line, because tmux writes a control character as an escape. The error names no
 * text of the output.
 */
export const parsePaneBind = (text: string): Result<PaneBind, string> => {
  const malformed = err('the read gives text that is not the line of one pane');
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  const fields = line.split(FIELD_SEPARATOR);
  if (line.includes('\n') || fields.length <= FIELDS_BEFORE_START) return malformed;
  const [paneId = '', pid = ''] = fields;
  const flags = flagsOf(fields.slice(2, FIELDS_BEFORE_START));
  if (!isPaneId(paneId) || !PID_PATTERN.test(pid) || flags === null) return malformed;
  const [dead = false, marked = false, view = false] = flags;
  return ok({
    paneId,
    pid: Number(pid),
    dead,
    marked,
    view,
    startCommand: fields.slice(FIELDS_BEFORE_START).join(FIELD_SEPARATOR),
  });
};

/**
 * Prints the facts that a command needs about the coordinator pane, the left pane of the window `view`: the id, the pid, the end
 * flag, and one flag that tmux computes itself (the pane carries the node mark of this session); then the start command of the
 * pane, last. A program can set the mark to any text, so the call never prints it: tmux compares it, and the flag is `0` or `1`.
 * The start command is the fact that no program in the pane can set. `parseCoordinatorPane` reads the output.
 */
export const coordinatorReadArgs = (id: string): TmuxArgs =>
  call(
    'display-message',
    '-p',
    '-t',
    coordinatorPane(id),
    [PANE_ID_FORMAT, '#{pane_pid}', '#{pane_dead}', optionIs(tmuxNames.optionNode, id), '#{pane_start_command}'].join(FIELD_SEPARATOR),
  );

interface CoordinatorPaneInfo {
  readonly paneId: string;
  /** True when the pane carries the node mark of the session: it is the pane that `start` made for the coordinator. */
  readonly node: boolean;
  /** The command that made the pane, as tmux shows it. Empty for a pane that runs the shell. */
  readonly startCommand: string;
}

export type LiveCoordinatorPane = CoordinatorPaneInfo & { readonly dead: false; readonly pid: number };

/** tmux can omit the pid after the process ends. */
export type CoordinatorPane = LiveCoordinatorPane | (CoordinatorPaneInfo & { readonly dead: true; readonly pid: number | null });

/** The count of fields before the start command in the read of the coordinator pane: the id, the pid, the end flag and the node flag. */
const COORDINATOR_FIELDS_BEFORE_START = 4;

/**
 * Reads the output of the call from `coordinatorReadArgs`: one line, with four fields that have a fixed form and the start command
 * after the fourth separator. The start command is the rest of the line, as in `parsePaneBind`. The error names no text of the output.
 */
export const parseCoordinatorPane = (text: string): Result<CoordinatorPane, string> => {
  const malformed = err('the read gives text that is not the line of one pane');
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  const fields = line.split(FIELD_SEPARATOR);
  const [paneId = '', pid = ''] = fields;
  const flags = flagsOf(fields.slice(2, COORDINATOR_FIELDS_BEFORE_START));
  if (line.includes('\n') || fields.length <= COORDINATOR_FIELDS_BEFORE_START || !isPaneId(paneId) || flags === null) {
    return malformed;
  }
  const [dead = false, node = false] = flags;
  const info = { paneId, node, startCommand: fields.slice(COORDINATOR_FIELDS_BEFORE_START).join(FIELD_SEPARATOR) };
  if (dead && pid === '') return ok({ ...info, dead: true, pid: null });
  if (!PID_PATTERN.test(pid)) return malformed;
  return ok({ ...info, dead, pid: Number(pid) });
};

interface PaneRowInfo {
  readonly paneId: string;
  /** The value of the worker option, or null for a pane with no worker, such as the coordinator and the slot. */
  readonly worker: string | null;
}

/** A pane list row. tmux can omit the pid after the program in the pane ends. */
export type PaneRow = PaneRowInfo & (
  | { readonly dead: false; readonly pid: number }
  | { readonly dead: true; readonly pid: number | null }
);

/** A process id is a number from 1, with no leading zero and at most 10 digits. A pid of 0 would name a process group. */
const PID_PATTERN = /^[1-9][0-9]{0,9}$/;
/** A worker id: letters, digits, dots, underscores and dashes, with a letter or a digit first. */
const WORKER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const parsePaneLine = (line: string): readonly PaneRow[] => {
  const [paneId = '', pid = '', dead = '', ...mark] = line.split(FIELD_SEPARATOR);
  if (mark.length === 0 || !isPaneId(paneId) || (dead !== '0' && dead !== '1')) return [];
  // The mark is the last field, and a program can set it to any text, also text with the separator. The rest of the line is the
  // mark, so that no mark moves the id, the pid or the dead flag.
  const worker = mark.join(FIELD_SEPARATOR);
  const info = { paneId, worker: WORKER_PATTERN.test(worker) ? worker : null };
  if (dead === '1' && pid === '') return [{ ...info, dead: true, pid: null }];
  return PID_PATTERN.test(pid) ? [{ ...info, dead: dead === '1', pid: Number(pid) }] : [];
};

/**
 * Reads the output of the call from `paneListArgs` or `allPaneListArgs`. It skips each line that is not the line of a pane. A pane
 * with a worker mark that is not a worker id is a pane with no worker.
 */
export const parsePaneList = (text: string): readonly PaneRow[] => text.split('\n').flatMap(parsePaneLine);

/** A live pane that `start` or a worker launch marked. The marks are text that a program can set, so they are only good to show. */
export interface AgentPane {
  readonly paneId: string;
  readonly pid: number;
  /** The tmux session, which has the id of the node as its name. */
  readonly node: string;
  /** The worker id, or null for the coordinator. */
  readonly worker: string | null;
}

/** Reads the output of the call from `agentPaneListArgs`. It skips each line that is not the line of a live coordinator or worker pane. */
export const parseAgentPanes = (text: string): readonly AgentPane[] => text.split('\n').flatMap((line): AgentPane[] => {
  const [paneId = '', pid = '', dead = '', node = '', coordinator = '', worker = '', ...more] = line.split(FIELD_SEPARATOR);
  if (more.length > 0 || !isPaneId(paneId) || !PID_PATTERN.test(pid) || dead !== '0' || node === '') return [];
  if (WORKER_PATTERN.test(worker)) return [{ paneId, pid: Number(pid), node, worker }];
  return coordinator === '1' && worker === '' ? [{ paneId, pid: Number(pid), node, worker: null }] : [];
});

export const killPaneArgs = (pane: string): TmuxArgs => call('kill-pane', '-t', pane);

/**
 * Restarts a dead pane in place. If the pane is still active, tmux refuses the call. tmux passes a single command word to a shell, and
 * two or more words go directly to the program.
 */
export const respawnPaneArgs = (paneId: string, cwd: string, words: readonly string[]): Result<TmuxArgs, string> => {
  const folder = tmuxFolderWord(cwd);
  return folder.ok ? ok(call('respawn-pane', '-t', paneId, '-c', folder.value, '--', ...words)) : folder;
};

/**
 * Makes a pane in the workers window of the session, in the folder, with the command as an argument list and no shell.
 * The pane does not become the active pane. The call prints the id of the new pane.
 */
export const splitWorkerPaneArgs = (input: {
  readonly id: string;
  readonly cwd: string;
  readonly command: readonly string[];
}): Result<TmuxArgs, string> => {
  const { id, cwd, command } = input;
  const folder = tmuxFolderWord(cwd);
  if (!folder.ok) return folder;
  const window = windowTarget(id, tmuxNames.windowWorkers);
  return ok(call('split-window', '-d', '-P', '-F', PANE_ID_FORMAT, '-t', window, '-c', folder.value, '--', ...command));
};

/** Sets a pane option on the pane, by its id. */
export const setPaneOptionArgs = (pane: string, option: string, value: string): TmuxArgs =>
  call('set-option', '-p', '-t', pane, option, value);

/** Unsets a pane option on the pane, by its id. */
export const unsetPaneOptionArgs = (pane: string, option: string): TmuxArgs => call('set-option', '-p', '-u', '-t', pane, option);

/**
 * Swaps two panes, by their ids. A pane keeps its id and its options. The flag `-d` keeps the focus where it is: without it, tmux
 * gives the focus in each window to the pane that came into it. A swap runs when a timer ends or when a command runs, at a time
 * that the person does not choose, so it must never take the keys away from the pane that the person types in.
 */
export const swapPaneArgs = (source: string, target: string): TmuxArgs => call('swap-pane', '-d', '-s', source, '-t', target);

/**
 * Moves a pane next to another pane, by their ids: the pane goes to the right of the other pane and into its window, as `start`
 * puts the board next to the coordinator. The flag `-d` keeps the focus where it is. Both panes are named by id, so the call has no
 * word that a shell expands. The call is for a person to type: it is the tmux command that brings a board pane back into the
 * window `view` when no factory command can.
 */
export const joinPaneArgs = (pane: string, beside: string): TmuxArgs => call('join-pane', '-d', '-h', '-s', pane, '-t', beside);

const TILED_LAYOUT = 'tiled';

/** Puts the panes of the workers window in a grid of equal tiles. */
export const tileWorkersArgs = (id: string): TmuxArgs =>
  call('select-layout', '-t', windowTarget(id, tmuxNames.windowWorkers), TILED_LAYOUT);

/**
 * The format of one line of the slot list: the pane id, the slot mark, the summon mark and the name of the window. The two marks
 * are text that a program in a pane can set, so a reader checks them. The window name is last because it is free text.
 */
const SLOT_LIST_FORMAT = [
  PANE_ID_FORMAT,
  `#{${tmuxNames.optionSlot}}`,
  `#{${tmuxNames.optionSummon}}`,
  '#{window_name}',
].join(FIELD_SEPARATOR);

/** Lists every pane of every window of the session with its slot mark, its summon mark and its window. `parseSlotList` reads the output. */
export const slotListArgs = (id: string): TmuxArgs => call('list-panes', '-s', '-t', windowTarget(id, ''), '-F', SLOT_LIST_FORMAT);

export interface SlotRow {
  readonly paneId: string;
  readonly window: string;
  /** True when the slot mark of the pane is the board mark. */
  readonly board: boolean;
  /** The text of the summon mark of the pane, or an empty text. `parseSummonMark` reads it. */
  readonly summonText: string;
}

/**
 * Reads the output of the call from `slotListArgs`. One malformed line, and a pane that stands twice, refuse the whole list. The error
 * names the number of the line and never its text. A slot mark that is not the board mark makes the pane a pane that is not the board.
 */
export const parseSlotList = (text: string): Result<readonly SlotRow[], string> => {
  if (text === '') return ok([]);
  const lines = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const rows: SlotRow[] = [];
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const [paneId = '', slot = '', summonText = '', ...window] = line.split(FIELD_SEPARATOR);
    if (window.length === 0 || !isPaneId(paneId) || seen.has(paneId)) return err(`line ${index + 1} of the slot list is malformed`);
    seen.add(paneId);
    rows.push({ paneId, window: window.join(FIELD_SEPARATOR), board: slot === tmuxNames.slotBoard, summonText });
  }
  return ok(rows);
};

/** A pane id, a colon and the token of a summon, which is lower case hex text. */
const SUMMON_MARK_PATTERN = new RegExp(`^(%[0-9]+):([0-9a-f]{${summonLimits.tokenBytes * 2}})$`);
const MARK_SEPARATOR = ':';

/** What the board pane holds while a pane is in the slot: the pane that was summoned, and the token of that summon. */
export interface SummonMark {
  readonly pane: string;
  readonly token: string;
}

/** The text of the summon mark: the pane id, a colon and the token. */
export const summonMarkText = (pane: string, token: string): string => `${pane}${MARK_SEPARATOR}${token}`;

/** Reads the text of the summon mark of the board pane: null for no mark, and for a text of another form. */
export const parseSummonMark = (text: string): SummonMark | null => {
  const match = SUMMON_MARK_PATTERN.exec(text);
  return match === null ? null : { pane: match[1] ?? '', token: match[2] ?? '' };
};

/**
 * A format for the text of `run-shell`. tmux expands the formats of that text when the call starts, before the shell gets it.
 * Each hash sign becomes `##`, which that expansion turns back into one hash sign, so the format reaches the shell as it is.
 */
const keptForShell = (format: string): string => format.replaceAll('#', '##');

/**
 * The call that swaps the summoned pane back after a time. It runs one shell text in the background of the tmux server: it waits
 * `seconds`, then runs a tmux command that swaps the pane back and unsets the summon mark, only while the summon mark of the board
 * pane is still the one of this summon. A newer summon, or `layout`, changes the mark, so an older timer does nothing.
 * The condition is escaped for the format expansion of `run-shell`: without the escape, tmux would compare the mark at the start
 * of the timer, in the pane of the caller, and the comparison at the end of the wait would be a fixed `0` or `1`.
 * The text ends with `; true`. A tmux call that fails at the end of the wait (the summoned pane or the board pane is gone) would
 * make the shell exit with 1, and `run-shell` then shows that code as an error screen in the current pane, which can be a pane
 * that the person uses. With `; true` the shell exits with 0, and the failed call changes nothing: the summon mark stays, and
 * `layout` clears it.
 * The text holds only the digits of the wait, the token, pane ids and fixed words, so no part of it needs a quote for the shell.
 */
export const summonTimerArgs = (input: {
  readonly seconds: number;
  readonly board: string;
  readonly pane: string;
  readonly token: string;
}): TmuxArgs => {
  const { seconds, board, pane, token } = input;
  const restore = [...swapPaneArgs(pane, board), NEXT_COMMAND, ...unsetPaneOptionArgs(board, tmuxNames.optionSummon)].join(' ');
  const condition = keptForShell(`#{==:#{${tmuxNames.optionSummon}},${summonMarkText(pane, token)}}`);
  const text = `sleep ${seconds}; ${toolNames.tmux} if-shell -F -t ${board} '${condition}' '${restore}'; true`;
  return call('run-shell', '-b', text);
};

/**
 * Makes a window in the background, in the folder, and marks its empty pane as one that factory opened. The empty window in the
 * target makes it a window of the session.
 */
export const newWindowArgs = (id: string, name: string, cwd: string): Result<TmuxArgs, string> => {
  const folder = tmuxFolderWord(cwd);
  return folder.ok
    ? ok(chainedArgs([
        ['new-window', '-d', '-t', windowTarget(id, ''), '-n', name, '-c', folder.value],
        ['set-option', '-p', '-t', windowTarget(id, name), tmuxNames.optionSpare, '1'],
      ]))
    : folder;
};

/** Starts the detached refresh runner and prints its pane id. The caller then uses `runnerWindowExitArgs`. */
export const runnerWindowArgs = (input: {
  readonly id: string;
  readonly cwd: string;
  readonly path: string;
  readonly command: readonly string[];
}): Result<TmuxArgs, string> => {
  const { id, cwd, path, command } = input;
  if (/\p{Cc}/u.test(path)) return refuse('a runner PATH with a control character');
  const folder = tmuxFolderWord(cwd);
  if (!folder.ok) return folder;
  return ok(call(
    'new-window', '-d', '-P', '-F', PANE_ID_FORMAT, '-t', windowTarget(id, ''), '-n', tmuxNames.windowRefresh,
    '-c', folder.value, '-e', `${env.path}=${path}`, '--', ...command,
  ));
};

/** Use the pane id from `runnerWindowArgs`. The window name is not unique and the active window does not change. */
export const runnerWindowExitArgs = (paneId: string): TmuxArgs => call('set-option', '-w', '-t', paneId, 'remain-on-exit', 'off');

/**
 * The tmux calls that start the session of a node, in order. Each call is an argument list for a program that runs with no shell.
 * The view window holds the coordinator and the slot. The workers window holds the workers, which come in a later version.
 * The coordinator pane stays when its program ends, so that a person can read why it ended. The first call sets this
 * option after `new-session`, as a second command in the same argument list. A separate call would come too late for a
 * program that ends at once, and tmux would remove the session with it. The server runs both commands of one call before
 * it handles the end of a program.
 * The first pane runs the launch with no shell, and the launch clears the proxy variable. The call after the first one
 * puts the session marker in the environment of the session, before the second pane and before every other window, so the
 * shell of every later pane and window carries the marker.
 * Each call names the session and never the server: other sessions keep their environment.
 * Every word goes through `call`, so a path or a value that ends in a semicolon stays one word.
 * Every window starts in the coordinator folder. The session option holds the home, the root of the config repo.
 * The slot pane runs the follow view of the board: the words of `program`, then `item list --follow --home <home>`. They are
 * separate words after the separator, so no shell reads them. The pane gets no keys, and a pane that ended is not started again.
 */
export const startSteps = (input: {
  readonly id: string;
  readonly home: string;
  readonly coordinatorDir: string;
  readonly launch: readonly string[];
  /** The node program and the path of the script (`Deps.programArgv`), at least one word. */
  readonly program: readonly [string, ...(readonly string[])];
}): Result<readonly TmuxArgs[], string> => {
  const { id, home, coordinatorDir, launch, program } = input;
  const folder = tmuxFolderWord(coordinatorDir);
  if (!folder.ok) return folder;
  const workers = newWindowArgs(id, tmuxNames.windowWorkers, coordinatorDir);
  if (!workers.ok) return workers;
  const view = windowTarget(id, tmuxNames.windowView);
  const board = [
    ...program,
    programCommands.item,
    itemCommands.list,
    flagText(flags.follow),
    flagText(flags.home),
    home,
  ];
  return ok([
    chainedArgs([
      ['new-session', '-d', '-s', id, '-n', tmuxNames.windowView, '-c', folder.value, '--', ...launch],
      ['set-option', '-w', '-t', view, 'remain-on-exit', 'on'],
    ]),
    call('set-environment', '-t', sessionTarget(id), env.session, id),
    call('set-option', '-p', '-t', coordinatorPane(id), tmuxNames.optionNode, id),
    call('set-option', '-t', windowTarget(id, ''), tmuxNames.optionHome, home),
    call('split-window', '-d', '-h', '-t', view, '-c', folder.value, '--', ...board),
    call('set-option', '-p', '-t', `${view}.${RIGHT_PANE}`, tmuxNames.optionSlot, tmuxNames.slotBoard),
    workers.value,
  ]);
};
