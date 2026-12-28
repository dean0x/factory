import { maxDisplayWidth } from '../names.js';
import { localErrorDetails, type CliError, type CliResult } from './errors.js';

export type LineLevel = 'text' | 'heading' | 'ok' | 'warn' | 'fail';

export interface OutLine {
  readonly level: LineLevel;
  readonly text: string;
  /** Keep the full command on one line. */
  readonly fullWidth?: boolean;
  /** Keep an outcome that tells the caller if an act took effect, also with --quiet. */
  readonly alwaysPrint?: boolean;
}

export interface JsonDoc {
  readonly schema: string;
  readonly [key: string]: unknown;
}

export interface CommandOutput {
  readonly lines: readonly OutLine[];
  readonly json: JsonDoc;
  readonly warnings: readonly string[];
  readonly failed: boolean;
  /** Save only the facts that stdout accepted. */
  readonly afterOutput?: () => Promise<CliResult<void>>;
  /** The exit code of a failed command, when it is not the common failure code. */
  readonly exitCode?: number;
  /** The text width, including any status symbol. */
  readonly width?: number;
}

export interface Style {
  paint(level: LineLevel, text: string, width?: number): string;
}

interface StyleSettings {
  readonly color: boolean;
  readonly unicode: boolean;
}

const ANSI_RESET = '\u001b[0m';
const ANSI_BY_LEVEL: Readonly<Record<LineLevel, string>> = {
  text: '',
  heading: '\u001b[1m',
  ok: '\u001b[32m',
  warn: '\u001b[33m',
  fail: '\u001b[31m',
};

const SYMBOLS_UNICODE: Readonly<Record<LineLevel, string>> = {
  text: '',
  heading: '',
  ok: '✓',
  warn: '!',
  fail: '✗',
};

const SYMBOLS_ASCII: Readonly<Record<LineLevel, string>> = {
  text: '',
  heading: '',
  ok: '[ok]',
  warn: '[warn]',
  fail: '[FAIL]',
};

export const createStyle = ({ color, unicode }: StyleSettings): Style => ({
  paint: (level, text, width) => {
    const symbols = unicode ? SYMBOLS_UNICODE : SYMBOLS_ASCII;
    const symbol = symbols[level];
    const decorated = symbol === '' ? text : `${symbol} ${text}`;
    const line = width === undefined ? decorated : displayLine(decorated, width);
    const ansi = ANSI_BY_LEVEL[level];
    return color && ansi !== '' ? `${ansi}${line}${ANSI_RESET}` : line;
  },
});

const firstNonEmpty = (values: readonly (string | undefined)[]): string =>
  values.find((value) => value !== undefined && value !== '') ?? '';

export const detectStyle = (
  env: Readonly<Record<string, string | undefined>>,
  isTTY: boolean,
  noColorFlag: boolean,
): Style => {
  const locale = firstNonEmpty([env['LC_ALL'], env['LC_CTYPE'], env['LANG']]);
  return createStyle({
    color: isTTY && !noColorFlag && firstNonEmpty([env['NO_COLOR']]) === '' && env['TERM'] !== 'dumb',
    unicode: isTTY && /utf-?8/i.test(locale),
  });
};

/** C0 controls (not tab or newline), DEL and C1 controls. The escape character is among them. */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Values from config and folder names reach the terminal as text. Control characters never go through as they are. */
export const printable = (text: string): string => text.replace(CONTROL_CHARACTERS, '?');

export const renderError = (error: CliError, showLocal = true): string =>
  `error: ${printable(error.message)}\n${error.hint === undefined ? '' : `${printable(error.hint)}\n`}` +
  (showLocal ? renderWarnings(error[localErrorDetails] ?? []) : '');

/** The text for an error that no command handled. Its message is filtered like any other error text. */
export const renderInternalError = (cause: unknown): string =>
  `error: internal error: ${printable(cause instanceof Error ? cause.message : 'unknown')}\n`;

export const renderText =(output: CommandOutput, style: Style, quiet: boolean): string => {
  const shown = output.lines.filter((line) => !quiet || line.alwaysPrint || line.level === 'warn' || line.level === 'fail');
  return shown.map((line) => `${style.paint(line.level, printable(line.text), line.fullWidth ? undefined : output.width)}\n`).join('');
};

/** The most names that one line of a list shows. */
const MAX_LISTED_NAMES = 20;

/** The names of one line: at most 20, then the count of the rest. */
export const listedNames = (names: readonly string[]): string => {
  const shown = names.slice(0, MAX_LISTED_NAMES).join(', ');
  const rest = names.length - MAX_LISTED_NAMES;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
};

/**
 * The lines of a table: the title line as a heading, then one text line for each row. A column is as wide as its widest cell, and
 * two spaces part the columns. A line has no space at its end.
 */
export const tableLines = (title: readonly string[], rows: readonly (readonly string[])[]): readonly OutLine[] => {
  const all = [title, ...rows];
  const widths = title.map((_, column) => Math.max(...all.map((row) => (row[column] ?? '').length)));
  const lineOf = (row: readonly string[]): string => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ').trimEnd();
  return [{ level: 'heading', text: lineOf(title) }, ...rows.map((row): OutLine => ({ level: 'text', text: lineOf(row) }))];
};

export const renderWarnings = (warnings: readonly string[]): string =>
  warnings.map((warning) => `warning: ${printable(warning)}\n`).join('');

const escapeOf = (character: string): string => `\\x${(character.codePointAt(0) ?? 0).toString(16).padStart(2, '0')}`;

/** The text with each control character shown as an escape, so that the screen shows the text of the bytes. */
export const visibleText = (value: string): string => value.replace(CONTROL_CHARACTERS, escapeOf);

/** Show a value on one line without treating its tabs or line breaks as layout. */
export const visibleLine = (value: string): string => visibleText(value).replaceAll('\n', '\\n').replaceAll('\t', '\\t');

const LINE_BREAKS_AND_TABS = /[\n\r\t]/g;

/**
 * Stored text as one clean line of text output: a line break, a carriage return and a tab each become one space, each other control
 * character is removed, and the line is cut to `width` characters. A pair of code units that make one character is never cut in half.
 */
export const displayLine = (text: string, width: number = maxDisplayWidth): string => {
  const clean = text.replace(LINE_BREAKS_AND_TABS, ' ').replace(CONTROL_CHARACTERS, '');
  const cut = clean.slice(0, Math.max(0, width));
  return cut.length < clean.length && /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/**
 * The text as lines of at most `width` code units (at least one), with no character dropped: the lines joined give the text. A
 * character of two code units is never cut in half, so it takes a line of its own when `width` is smaller than it. An empty text
 * gives one empty line. The text is one line of text: a line break in it counts as a character. A column measure can replace the
 * default count of code units.
 */
export const wrapText = (
  text: string, width: number = maxDisplayWidth, measure: (character: string) => number = (character) => character.length,
): readonly string[] => {
  const limit = Math.max(1, width);
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const character of text) {
    const columns = measure(character);
    if (line !== '' && used + columns > limit) {
      lines.push(line);
      line = '';
      used = 0;
    }
    line += character;
    used += columns;
  }
  return [...lines, line];
};

/** The control characters that `JSON.stringify` keeps as they are: DEL and the C1 controls. */
const RAW_JSON_CONTROLS = /[\u007f-\u009f]/g;

/** The document as JSON text. Each control character of a value is an escape, so a reader gets the value as it is. */
export const renderJson = (doc: JsonDoc): string =>
  `${JSON.stringify(doc, null, 2).replace(RAW_JSON_CONTROLS, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`;
