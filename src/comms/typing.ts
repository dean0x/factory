import { failure, notReady, safetyRefusal, usageError, type CliError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { err, ok } from '../core/result.js';
import { capturePaneArgs, chainedArgs, isPaneId, paneModeArgs, paneSyncArgs, parsePaneMode, type TmuxArgs } from '../launch/tmux.js';
import { tmuxCall, tmuxStep } from '../launch/tmux-run.js';
import { boardIds, commandLines, commandText, relayWords, typing } from '../names.js';

/** Only this module holds the tmux input verbs. Free text and relay lines go through stdin, not through tmux arguments. */
const SEND_KEYS = 'send-keys';
const LOAD_BUFFER = 'load-buffer';
const PASTE_BUFFER = 'paste-buffer';
const DELETE_BUFFER = 'delete-buffer';
const BUFFER_PREFIX = 'factory-input-';
const BUFFER_NAME_BYTES = 16;

export type TypingOutcome =
  | { readonly kind: 'bad-input'; readonly error: CliError }
  | { readonly kind: 'not-typed'; readonly error: CliError }
  | { readonly kind: 'unconfirmed'; readonly error: CliError }
  | { readonly kind: 'typed'; readonly typedAt: Date };

export interface TypingOptions {
  /** Check the target directly before the keys. The error must not contain the text to type. */
  readonly rebind: () => Promise<CliResult<unknown>>;
  /** Limit each tmux call, including each clean-up call. The default is 15 seconds. */
  readonly timeoutMs?: number;
}

/** One of the fixed lines that the module types. */
export type TypedLine = (typeof typing.lines)[keyof typeof typing.lines];

const FIXED_LINES: readonly string[] = Object.values(typing.lines);

declare const relayLineBrand: unique symbol;
type RelayLine = string & { readonly [relayLineBrand]: true };

/** The signs from space to tilde: the printable ASCII signs, with no control sign and no new line. */
const PRINTABLE = /^[ -~]+$/;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Check and trim the text before any pane or session reads. */
export const checkFreeText = (input: string): CliResult<string> => {
  const text = input.trim();
  const max = typing.maxTextChars;
  if (text === '') return usageError('the text to type is empty');
  if (text.startsWith('!')) return usageError('the text to type starts with an exclamation mark');
  if (text.length > max * 2 || (text.length > max && [...text].length > max)) {
    return usageError(`the text to type has more than ${max} characters`);
  }
  return CONTROL_CHARACTER.test(text) ? usageError('the text to type has a control character') : ok(text);
};

const TRAILING_RETURN = /\r$/;

/** The restrictions for fixed lines and the generated relay line. */
const lineProblem = (line: string): string | null => {
  if (line === '') return 'is empty';
  if (!PRINTABLE.test(line)) return 'has a sign that is not a printable ASCII sign';
  if (line.length > typing.maxChars) return `has more than ${typing.maxChars} signs`;
  if (line.endsWith(';')) return 'ends with a semicolon';
  return null;
};

/** The line that points to a closed request. It holds the id and no text of the request, so nothing from a file is typed. */
export const relayLineOf = (id: string): CliResult<RelayLine> => {
  if (!boardIds.canonicalRequest.test(id)) return usageError('the relay needs a canonical decision id', relayWords.useDecisionId());
  const line = relayWords.pointer(id);
  const problem = lineProblem(line);
  return problem === null ? ok(line as RelayLine) : failure(`the relay line is refused: it ${problem}`);
};

/** One call of the input verb for one pane. The target is the pane id, and the words are key names or the text. */
const sendWords = (pane: string, ...words: readonly string[]): readonly string[] => [SEND_KEYS, '-t', pane, ...words];

/** The clean-up call: it clears the input line of the pane. */
const clearArgs = (pane: string): TmuxArgs => chainedArgs([sendWords(pane, typing.keys.clearLine)]);

/** Clear the input line, type the text as it is, end the line. One tmux run, so no other input comes between the three calls. */
const submitArgs = (pane: string, input: readonly string[]): TmuxArgs =>
  chainedArgs([sendWords(pane, typing.keys.clearLine), input, sendWords(pane, typing.keys.enter)]);

const typeArgs = (pane: string, line: TypedLine): TmuxArgs => submitArgs(pane, sendWords(pane, '-l', '--', line));

type ReadTmux = (args: TmuxArgs) => Promise<CliResult<string>>;

/** Do not forward tmux output that could hold pane input. */
const quietStep = async (deps: Deps, args: TmuxArgs, timeoutMs?: number, input?: string): Promise<CliResult<string>> => {
  const result = await tmuxCall(deps, args, timeoutMs, input);
  if (!result.ok) return failure(`tmux ${args[0]} could not complete`);
  const { exitCode, stdout } = result.value;
  return exitCode === 0 ? ok(stdout) : failure(`tmux ${args[0]} failed (exit code ${exitCode})`);
};

/** The lines of a screen without the empty lines at the end. A dialog can stand in the upper part of a tall pane. */
const screenLines = (screen: string): readonly string[] => {
  const lines = screen.split('\n').map((line) => line.replace(TRAILING_RETURN, ''));
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? '').trim() === '') end -= 1;
  return lines.slice(0, end);
};

const bottomLines = (screen: string): readonly string[] => screenLines(screen).slice(-typing.captureLines);

/**
 * True when the bottom lines hold a list of choices of a dialog: one line starts with a pointer, then digits and a dot, and
 * another line starts with digits and a dot. A pointer line never starts with a digit, so the two lines are two lines. A numbered
 * list with no pointer line, for example the end of an answer, is no dialog. With a line check, the choices must be consecutive.
 * One choice line or the prompt directly above the choices must pass the line check.
 */
export const showsChoiceList = (screen: string, matchesDialogLine?: (line: string) => boolean): boolean => {
  let pointer = false;
  let numbered = false;
  let matches = matchesDialogLine === undefined;
  for (const line of bottomLines(screen)) {
    const isPointer = typing.optionList.pointerLine.test(line);
    const isNumbered = typing.optionList.numberedLine.test(line);
    if (isPointer || isNumbered) {
      pointer ||= isPointer;
      numbered ||= isNumbered;
      matches ||= matchesDialogLine?.(line) ?? false;
      if (pointer && numbered && matches) return true;
    } else if (matchesDialogLine !== undefined) {
      pointer = false;
      numbered = false;
      matches = matchesDialogLine(line);
    }
  }
  return false;
};

/** The lines below the input box at the end of the screen, or null when the screen does not end with one. A dialog replaces the box. */
const belowInputBox = (lines: readonly string[]): readonly string[] | null => {
  const { rule, prompt } = typing.inputBox;
  const [start, end] = lines.flatMap((line, index) => rule.test(line) ? [index] : []).slice(-2);
  return start !== undefined && end !== undefined && prompt.test(lines[start + 1] ?? '') ? lines.slice(end + 1) : null;
};

/**
 * True when a dialog may take the keys: a selected choice, or a footer that names the keys of a dialog. The talk above the input box
 * does not count, because a sent text can start with a number. With no input box, the whole screen counts: a doubt is a refusal.
 */
const mayShowDialog = (screen: string): boolean => {
  const lines = screenLines(screen);
  const { pattern, lines: footerLines } = typing.dialogFooter;
  const checked = belowInputBox(lines) ?? lines;
  return checked.some((line) => typing.optionList.pointerLine.test(line)) ||
    checked.filter((line) => line.trim() !== '').slice(-footerLines).some((line) => pattern.test(line));
};

/**
 * Reads whether the pane is in a mode of tmux, for example the copy mode. The keys of a pane in a mode go to the mode, not to the
 * session. A failed read, and an answer with no text (tmux has no such pane), are exit 1. The answer `0` passes. Any other answer
 * is exit 3.
 */
const requireNoMode = async (readTmux: ReadTmux, pane: string, thenAgain: string): Promise<CliResult<void>> => {
  const read = paneModeArgs(pane);
  if (!read.ok) return failure(read.error);
  const answer = await readTmux(read.value);
  if (!answer.ok) return answer;
  const mode = parsePaneMode(answer.value);
  switch (mode) {
    case 'none':
      return ok(undefined);
    case 'absent':
      return failure(`the mode of the pane ${pane} cannot be read: tmux has no such pane`);
    case 'active':
    case 'unknown':
      return notReady(
        `the pane ${pane} is in a mode of tmux, so the keys would not reach the session`,
        `Press q in pane ${pane} to leave the mode. ${thenAgain}`,
      );
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
};

interface DialogCheck {
  readonly found: (screen: string) => boolean;
  readonly message: (pane: string) => string;
}

const choiceList: DialogCheck = {
  found: (screen) => showsChoiceList(screen),
  message: (pane) => `the pane ${pane} shows a numbered list of choices, so a dialog may wait there`,
};
const anyDialog: DialogCheck = {
  found: mayShowDialog,
  message: (pane) => `the pane ${pane} shows a dialog or a text that looks like one`,
};

/**
 * One capture of the screen before the keys: a screen that shows a dialog is exit 3, because the dialog may take the keys. A failed
 * capture is exit 1 (also for a pane that does not exist).
 */
const requireNoDialog = async (
  readTmux: ReadTmux, pane: string, thenAgain: string, dialog: DialogCheck,
): Promise<CliResult<void>> => {
  const capture = capturePaneArgs(pane);
  if (!capture.ok) return failure(capture.error);
  const screen = await readTmux(capture.value);
  if (!screen.ok) return screen;
  return dialog.found(screen.value)
    ? notReady(dialog.message(pane), `Look at pane ${pane} and answer the dialog there. ${thenAgain}`)
    : ok(undefined);
};

const requirePaneId = (pane: string): CliResult<void> =>
  isPaneId(pane) ? ok(undefined) : failure('the target of the typed line is not a pane id');

const requireTypedPane = async (
  read: ReadTmux, pane: string, thenAgain: string, dialog: DialogCheck = choiceList,
): Promise<CliResult<void>> => {
  const mode = await requireNoMode(read, pane, thenAgain);
  return mode.ok ? requireNoDialog(read, pane, thenAgain, dialog) : mode;
};

/** An absent or unreadable flag gives no assurance that only one pane gets the keys. */
const requireSingleInput = async (read: ReadTmux, pane: string): Promise<CliResult<void>> => {
  const args = paneSyncArgs(pane);
  if (!args.ok) return failure(args.error);
  const synced = await read(args.value);
  return synced.ok && synced.value.trim() === '0' ? ok(undefined) : failure(`cannot confirm single-pane input for pane ${pane}`);
};

const notTyped = (error: CliError): TypingOutcome => ({ kind: 'not-typed', error });

type Submission =
  | { readonly kind: 'buffered'; readonly text: string }
  | { readonly kind: 'fixed'; readonly line: TypedLine };

interface PreparedInput {
  readonly args: TmuxArgs;
  readonly buffer?: string;
}

const deleteBuffer = (deps: Deps, buffer: string, timeoutMs?: number) =>
  quietStep(deps, [DELETE_BUFFER, '-b', buffer], timeoutMs);

const prepareInput = async (deps: Deps, pane: string, input: Submission, timeoutMs?: number): Promise<CliResult<PreparedInput>> => {
  if (input.kind === 'fixed') return ok({ args: typeArgs(pane, input.line) });
  const random = deps.randomHex(BUFFER_NAME_BYTES);
  if (!random.ok) return random;
  const buffer = `${BUFFER_PREFIX}${random.value}`;
  const loaded = await quietStep(deps, [LOAD_BUFFER, '-b', buffer, '-'], timeoutMs, input.text);
  if (!loaded.ok) {
    // A timed-out load can leave a buffer with no submit.
    await deleteBuffer(deps, buffer, timeoutMs);
    return loaded;
  }
  return ok({ args: submitArgs(pane, [PASTE_BUFFER, '-p', '-d', '-b', buffer, '-t', pane]), buffer });
};

const clearFailedLine = async (
  deps: Deps, pane: string, error: CliError, timeoutMs?: number, bufferCleaned = true,
): Promise<CliError> => {
  const cleaned = await tmuxCall(deps, clearArgs(pane), timeoutMs);
  return bufferCleaned && cleaned.ok && cleaned.value.exitCode === 0
    ? error
    : failure(`${error.message}; the input line of pane ${pane} may still hold text`).error;
};

/** Bind after the load. Take the time directly before the one chain, and never retry the chain. */
const submitChecked = async (deps: Deps, pane: string, input: Submission, options: TypingOptions): Promise<TypingOutcome> => {
  const { rebind, timeoutMs } = options;
  const prepared = await prepareInput(deps, pane, input, timeoutMs);
  if (!prepared.ok) return notTyped(prepared.error);
  const { args, buffer } = prepared.value;
  const bound = await rebind();
  if (!bound.ok) {
    if (buffer !== undefined) await deleteBuffer(deps, buffer, timeoutMs);
    return notTyped(bound.error);
  }
  const typedAt = deps.now();
  const sent = await quietStep(deps, args, timeoutMs);
  if (sent.ok) return { kind: 'typed', typedAt };
  const bufferCleaned = buffer === undefined || (await deleteBuffer(deps, buffer, timeoutMs)).ok;
  return { kind: 'unconfirmed', error: await clearFailedLine(deps, pane, sent.error, timeoutMs, bufferCleaned) };
};

const typeWithRebind = async (
  deps: Deps, pane: string, input: Submission, thenAgain: string, options: TypingOptions,
): Promise<TypingOutcome> => {
  const target = requirePaneId(pane);
  if (!target.ok) return notTyped(target.error);
  const read = (args: TmuxArgs) => quietStep(deps, args, options.timeoutMs);
  const single = await requireSingleInput(read, pane);
  if (!single.ok) return notTyped(single.error);
  const ready = await requireTypedPane(read, pane, thenAgain, anyDialog);
  return ready.ok ? submitChecked(deps, pane, input, options) : notTyped(ready.error);
};

/** Free text uses bracketed paste so that the following Enter submits even a long line. */
export const typeText = async (
  deps: Deps, pane: string, input: string, thenAgain: string, options: TypingOptions,
): Promise<TypingOutcome> => {
  const text = checkFreeText(input);
  if (!text.ok) return { kind: 'bad-input', error: text.error };
  // Claude Code reads Enter directly after a backslash as a new line in the draft.
  const loaded = text.value.endsWith('\\') ? `${text.value} ` : text.value;
  return typeWithRebind(deps, pane, { kind: 'buffered', text: loaded }, thenAgain, options);
};

const checkFixedLine = (line: TypedLine): CliResult<void> => {
  const problem = lineProblem(line);
  if (problem !== null) return failure(`the line to type is refused: it ${problem}`);
  return FIXED_LINES.includes(line) ? ok(undefined) : failure('the line to type is refused: it is not one of the fixed lines');
};

/** Fixed short lines stay as literal keys. A caller with a second check also requires single-pane input. */
export function typeLine(deps: Deps, pane: string, line: TypedLine, thenAgain: string, options: TypingOptions): Promise<TypingOutcome>;
export function typeLine(deps: Deps, pane: string, line: TypedLine, thenAgain: string, options?: undefined): Promise<CliResult<void>>;
export async function typeLine(
  deps: Deps, pane: string, line: TypedLine, thenAgain: string, options?: TypingOptions,
): Promise<CliResult<void> | TypingOutcome> {
  const checked = checkFixedLine(line);
  if (options !== undefined) {
    if (!checked.ok) return { kind: 'bad-input', error: checked.error };
    return typeWithRebind(deps, pane, { kind: 'fixed', line }, thenAgain, options);
  }
  if (!checked.ok) return checked;
  const target = requirePaneId(pane);
  if (!target.ok) return target;
  const ready = await requireTypedPane((args) => tmuxStep(deps, args), pane, thenAgain);
  if (!ready.ok) return ready;
  const typed = await tmuxStep(deps, typeArgs(pane, line));
  return typed.ok ? ok(undefined) : err(await clearFailedLine(deps, pane, typed.error));
}

/** Relay keeps its check order and exit codes. It uses the same paste path as free text. */
export const typeRelayLine = async (
  deps: Deps,
  pane: string,
  line: RelayLine,
  thenAgain: string,
  rebind: TypingOptions['rebind'],
): Promise<CliResult<Date>> => {
  const target = requirePaneId(pane);
  if (!target.ok) return target;
  const read = (args: TmuxArgs) => tmuxStep(deps, args);
  const ready = await requireTypedPane(read, pane, thenAgain);
  if (!ready.ok) return ready;
  const single = await requireSingleInput(read, pane);
  if (!single.ok) {
    return safetyRefusal(
      single.error.message,
      `Check that synchronize-panes is off for pane ${pane}. Then retry with "${commandText(commandLines.workerRelay)}".`,
    );
  }
  const typed = await submitChecked(deps, pane, { kind: 'buffered', text: line }, { rebind });
  return typed.kind === 'typed' ? ok(typed.typedAt) : err(typed.error);
};
