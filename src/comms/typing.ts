import { failure, notReady, usageError, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { capturePaneArgs, chainedArgs, isInMode, paneModeArgs, styledCaptureArgs, type TmuxArgs } from '../launch/tmux.js';
import { tmuxCall } from '../launch/tmux-run.js';
import { typing } from '../names.js';
import { cursorAfterText, styledLines, typedText } from './styled-screen.js';

/** Only this module holds the tmux input verbs. Free text goes through stdin, not through tmux arguments. */
const SEND_KEYS = 'send-keys';
const LOAD_BUFFER = 'load-buffer';
const PASTE_BUFFER = 'paste-buffer';
const DELETE_BUFFER = 'delete-buffer';
const BUFFER_PREFIX = 'factory-input-';
const BUFFER_NAME_BYTES = 16;

/** A text that stood in the input box before the keys, which clear its line. */
export interface Draft {
  readonly text: string;
  /** True only when it is certain that the keys deleted the whole text. */
  readonly deleted: boolean;
}

/** The bound of a draft in the output: the length limit of a typed line. */
export const shownDraft = (text: string): string => displayLine(text, typing.maxTextChars);

/** The line that names a draft which the keys or the end of a session deleted, or can have deleted. */
export const draftLine = (pane: string, { text, deleted }: Draft): string =>
  deleted
    ? `Deleted the draft in the input box of ${pane}: ${shownDraft(text)}`
    : `The draft in the input box of ${pane} may be deleted: ${shownDraft(text)}`;

export type TypingOutcome =
  | { readonly kind: 'not-typed'; readonly error: CliError }
  | { readonly kind: 'unconfirmed'; readonly error: CliError; readonly draft?: Draft }
  | { readonly kind: 'typed'; readonly typedAt: Date; readonly draft?: Draft };

/** One of the fixed lines that the module types. */
type TypedLine = (typeof typing.lines)[keyof typeof typing.lines];

const NON_PLAIN_CHARACTER = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** Accept only one short line of text, not a line that enters shell mode. */
export const checkFreeText = (input: string): CliResult<string> => {
  const text = input.trim();
  const max = typing.maxTextChars;
  if (text === '') return usageError('the text to type is empty');
  if (NON_PLAIN_CHARACTER.test(input) || text.startsWith('!') ||
      text.length > max * 2 || (text.length > max && [...text].length > max)) {
    return usageError('the text must fit on one plain line');
  }
  return ok(text);
};

const TRAILING_RETURN = /\r$/;

/** One call of the input verb for one pane. The target is the pane id, and the words are key names or the text. */
const sendWords = (pane: string, ...words: readonly string[]): readonly string[] => [SEND_KEYS, '-t', pane, ...words];

/** The clean-up call: it clears the input line of the pane. */
const clearArgs = (pane: string): TmuxArgs => chainedArgs([sendWords(pane, typing.keys.clearLine)]);

/** Clear the input line, type the text as it is, then end the line. */
const submitWords = (pane: string, input: readonly string[]): readonly (readonly string[])[] =>
  [sendWords(pane, typing.keys.clearLine), input, sendWords(pane, typing.keys.enter)];

const typeArgs = (pane: string, line: TypedLine): TmuxArgs => chainedArgs(submitWords(pane, sendWords(pane, '-l', '--', line)));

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

/** Read only the last pair of rules. A dialog can end with the top rule but has no bottom rule after it. */
const readInputBox = (
  lines: readonly string[],
): { kind: 'normal' | 'other'; inside: { first: number; count: number }; below: readonly string[] } | null => {
  const { rule, bottomRule, prompt } = typing.inputBox;
  const [start, end] = lines.flatMap((line, index) => rule.test(line) ? [index] : []).slice(-2);
  if (start === undefined || end === undefined || end <= start + 1 || !bottomRule.test(lines[end] ?? '')) return null;
  return {
    kind: prompt.test(lines[start + 1] ?? '') ? 'normal' : 'other',
    inside: { first: start + 1, count: end - start - 1 },
    below: lines.slice(end + 1),
  };
};

const lastIndexWhere = (lines: readonly string[], pattern: RegExp): number =>
  lines.map((line) => pattern.test(line)).lastIndexOf(true);

/** True for a selected choice or a footer that names the keys of a dialog. A long folder path can stand below the footer. */
const mayShowDialog = (lines: readonly string[]): boolean => {
  const { pattern, lines: footerLines, addedFolder } = typing.dialogFooter;
  const hasFooter = (part: readonly string[]): boolean =>
    part.filter((line) => line.trim() !== '').slice(-footerLines).some((line) => pattern.test(line));
  if (lines.some((line) => typing.choicePointer.test(line)) || hasFooter(lines)) return true;
  const added = lastIndexWhere(lines, addedFolder);
  return added !== -1 && hasFooter(lines.slice(0, added));
};

type ScreenState =
  | { readonly kind: 'prompt' | 'other-prompt' | 'no-box' }
  /** `text` starts below the last rule above the dialog. */
  | { readonly kind: 'dialog'; readonly text: string };

/** What a screen of the agent program shows. Ignore the talk above an input box. */
export const readScreenState = (screen: string): ScreenState => {
  const lines = screenLines(screen);
  const box = readInputBox(lines);
  if (box?.kind === 'other') return { kind: 'other-prompt' };
  const part = box?.below ?? lines;
  if (mayShowDialog(part)) {
    return { kind: 'dialog', text: part.slice(lastIndexWhere(part, typing.inputBox.rule) + 1).join('\n') };
  }
  return { kind: box === null ? 'no-box' : 'prompt' };
};

/**
 * A pane in a mode of tmux, for example the copy mode, is exit 3: the keys go to the mode, not to the session. A failed read is
 * exit 1.
 */
const requireNoMode = async (readTmux: ReadTmux, pane: string, thenAgain: string): Promise<CliResult<void>> => {
  const answer = await readTmux(paneModeArgs(pane));
  if (!answer.ok) return answer;
  return isInMode(answer.value)
    ? notReady(
        `the pane ${pane} is in a mode of tmux, so the keys would not reach the session`,
        `Press q in pane ${pane} to leave the mode. ${thenAgain}`,
      )
    : ok(undefined);
};

type PromptCheck = 'require-normal' | 'allow-missing';

/** Check the prompt and dialog state with one capture. */
const requireTypedScreen = async (readTmux: ReadTmux, pane: string, thenAgain: string, prompt: PromptCheck): Promise<CliResult<void>> => {
  const screen = await readTmux(capturePaneArgs(pane));
  if (!screen.ok) return screen;
  const clearBox = `Look at pane ${pane} and clear its input box. ${thenAgain}`;
  const { kind } = readScreenState(screen.value);
  switch (kind) {
    case 'prompt':
      return ok(undefined);
    case 'other-prompt':
      return notReady(`the input box of pane ${pane} is not at its normal prompt`, clearBox);
    case 'dialog':
      return notReady(
        `the pane ${pane} shows a dialog or a text that looks like one`,
        `Look at pane ${pane} and answer the dialog there. ${thenAgain}`,
      );
    case 'no-box':
      return prompt === 'require-normal' ? notReady('no input box was found', clearBox) : ok(undefined);
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
};

const requireTypedPane = async (read: ReadTmux, pane: string, thenAgain: string, prompt: PromptCheck): Promise<CliResult<void>> => {
  const mode = await requireNoMode(read, pane, thenAgain);
  return mode.ok ? requireTypedScreen(read, pane, thenAgain, prompt) : mode;
};

/** The prompt sign and the no-break space after it. */
const PROMPT_CELLS = 2;

/** The most rows of the input box that a read takes. */
const MAX_DRAFT_ROWS = 200;

/** A text in the input box, as one read of the screen shows it. */
interface BoxDraft {
  /** The typed text of every row of the box, with one space between two rows. */
  readonly text: string;
  /** True for a box of one row with the cursor after the text: only then does the key that clears the line clear all of it. */
  readonly oneLine: boolean;
}

/** What a screen shows of its input box. */
type BoxRead =
  | { readonly kind: 'no-box' }
  | { readonly kind: 'normal' | 'shell'; readonly draft: BoxDraft | null };

/**
 * The input box of a screen with its draft. The text of a box in shell mode includes the prompt sign. Two rules with another text
 * between them are no input box: the talk or a dialog can hold rules too.
 */
const boxOf = (screen: string): BoxRead => {
  const cells = styledLines(screen);
  const lines = screenLines(cells.map((line) => line.map(({ char }) => char).join('')).join('\n'));
  const box = readInputBox(lines);
  if (box === null) return { kind: 'no-box' };
  const { first, count } = box.inside;
  if (box.kind === 'other' && !typing.inputBox.shellPrompt.test(lines[first] ?? '')) return { kind: 'no-box' };
  const kind = box.kind === 'normal' ? 'normal' : 'shell';
  const rows = cells.slice(first, first + Math.min(count, MAX_DRAFT_ROWS))
    .map((row, index) => (index === 0 && kind === 'normal' ? row.slice(PROMPT_CELLS) : row));
  const typed = rows.flatMap((row) => typedText(row) ?? []);
  return {
    kind,
    draft: typed.length === 0 ? null : { text: typed.join(' '), oneLine: count === 1 && cursorAfterText(rows[0] ?? []) },
  };
};

/** The draft in the input box, or null: a read that fails, a screen with no box at its normal prompt, and a box with no typed text. */
const readBoxDraft = async (readTmux: ReadTmux, pane: string): Promise<BoxDraft | null> => {
  const screen = await readTmux(styledCaptureArgs(pane));
  const box = screen.ok ? boxOf(screen.value) : null;
  return box?.kind === 'normal' ? box.draft : null;
};

/** What one look for a draft found. Not known: the read failed, or the screen shows something but no input box. */
export type DraftLook = { readonly known: true; readonly text: string | null } | { readonly known: false };

/** One read of the input box for a draft, with the time limit of a draft. tmux gives the screen of the program also while the pane is in a mode of tmux. */
export const lookForDraft = async (deps: Deps, pane: string): Promise<DraftLook> => {
  const read = await quietStep(deps, styledCaptureArgs(pane), typing.draftReadMs);
  const box = read.ok ? boxOf(read.value) : null;
  if (box !== null && box.kind !== 'no-box') return { known: true, text: box.draft?.text ?? null };
  return read.ok && read.value.trim() === '' ? { known: true, text: null } : { known: false };
};

/**
 * The text in the input box of a pane whose session ends next, or null. A read that fails or takes longer than its limit, and a
 * screen that shows something but no input box, can hide a draft: then a warning says so at once.
 */
export const readEndingDraft = async (deps: Deps, pane: string): Promise<string | null> => {
  const look = await lookForDraft(deps, pane);
  if (look.known) return look.text;
  deps.warn(`The input box of ${pane} could not be read. If it holds a draft, the draft ends with the session.`);
  return null;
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

const prepareInput = (deps: Deps, pane: string, input: Submission): CliResult<PreparedInput> => {
  if (input.kind === 'fixed') return ok({ args: typeArgs(pane, input.line) });
  const random = deps.randomHex(BUFFER_NAME_BYTES);
  if (!random.ok) return random;
  const buffer = `${BUFFER_PREFIX}${random.value}`;
  const paste = [PASTE_BUFFER, '-p', '-d', '-b', buffer, '-t', pane];
  const args = chainedArgs([[LOAD_BUFFER, '-b', buffer, '-'], ...submitWords(pane, paste)]);
  return ok({ args, buffer });
};

/** The buffer clean-up fails when no buffer is left, so only the `C-u` tells if the line is clear. */
const clearFailedLine = async (
  step: ReadTmux, pane: string, error: CliError, thenAgain: string,
): Promise<{ readonly error: CliError; readonly cleared: boolean }> => {
  const ready = await requireTypedPane(step, pane, thenAgain, 'require-normal');
  const cleaned = ready.ok ? await step(clearArgs(pane)) : ready;
  return cleaned.ok
    ? { error: { ...error, message: `${error.message}; the input line of pane ${pane} was cleared, with any draft in it` }, cleared: true }
    : { error: failure(`${error.message}; the input line of pane ${pane} may still hold text`).error, cleared: false };
};

type BeforeKeys = () => Promise<CliResult<void>>;

/** Read the draft, then the mode of the pane, then the screen last. Load and submit in one tmux run, with no retry. */
const typeAtPrompt = async (
  deps: Deps, pane: string, input: Submission, thenAgain: string, timeoutMs?: number, beforeKeys?: BeforeKeys,
  prompt: PromptCheck = 'require-normal',
): Promise<TypingOutcome> => {
  if (beforeKeys !== undefined) {
    const checked = await beforeKeys();
    if (!checked.ok) return notTyped(checked.error);
  }
  const prepared = prepareInput(deps, pane, input);
  if (!prepared.ok) return notTyped(prepared.error);
  const { args, buffer } = prepared.value;
  const step = (args: TmuxArgs) => quietStep(deps, args, timeoutMs);
  const draft = await readBoxDraft(step, pane);
  const ready = await requireTypedPane(step, pane, thenAgain, prompt);
  if (!ready.ok) return notTyped(ready.error);
  const draftOf = (cleared: boolean) => (draft === null ? {} : { draft: { text: draft.text, deleted: cleared && draft.oneLine } });
  const typedAt = deps.now();
  const sent = await quietStep(deps, args, timeoutMs, input.kind === 'buffered' ? input.text : undefined);
  if (sent.ok) return { kind: 'typed', typedAt, ...draftOf(true) };
  if (buffer !== undefined) await deleteBuffer(deps, buffer, timeoutMs);
  const { error, cleared } = await clearFailedLine(step, pane, sent.error, thenAgain);
  return { kind: 'unconfirmed', error, ...draftOf(cleared) };
};

/**
 * Free text uses bracketed paste so that the following Enter submits even a long line. `timeoutMs` limits each tmux call, the
 * clean-up calls too. The default is 15 seconds.
 */
export const typeText = async (
  deps: Deps, pane: string, input: string, thenAgain: string, timeoutMs?: number, beforeKeys?: BeforeKeys,
): Promise<TypingOutcome | { readonly kind: 'bad-input'; readonly error: CliError }> => {
  const text = checkFreeText(input);
  if (!text.ok) return { kind: 'bad-input', error: text.error };
  // Claude Code reads Enter directly after a backslash as a new line in the draft.
  const loaded = text.value.endsWith('\\') ? `${text.value} ` : text.value;
  return typeAtPrompt(deps, pane, { kind: 'buffered', text: loaded }, thenAgain, timeoutMs, beforeKeys);
};

/** A fixed line at the normal prompt, as literal keys. `timeoutMs` is as in `typeText`. */
export const typeAtNormalPrompt = (
  deps: Deps, pane: string, line: TypedLine, thenAgain: string, timeoutMs?: number, beforeKeys?: BeforeKeys,
): Promise<TypingOutcome> => typeAtPrompt(deps, pane, { kind: 'fixed', line }, thenAgain, timeoutMs, beforeKeys);

/** Queue a fixed line in the caller's own pane. The input box can be absent during its turn. */
export const queueLine = (
  deps: Deps, pane: string, line: TypedLine, thenAgain: string, timeoutMs: number, beforeKeys: BeforeKeys,
): Promise<TypingOutcome> => typeAtPrompt(deps, pane, { kind: 'fixed', line }, thenAgain, timeoutMs, beforeKeys, 'allow-missing');
