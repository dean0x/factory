/**
 * A reader of a screen with its escape codes (`capture-pane -e`). It keeps of each character only the two attributes that tell a
 * typed text from a hint: dim and reverse video.
 */

export interface Cell {
  readonly char: string;
  readonly dim: boolean;
  readonly reverse: boolean;
}

type Style = Omit<Cell, 'char'>;

const PLAIN: Style = { dim: false, reverse: false };

/** A control sequence, a link or another command text, a character set choice, any other escape, and the two shift characters. */
const ESCAPE = /(\u001b\[[0-9;:?]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()].|\u001b.|[\u000e\u000f])/u;
const STYLE_CODES = /^\u001b\[([0-9;:]*)m$/u;

/** A colour code (38, 48, 58) takes the words after it: their numbers are no attributes. */
const colourWords = (code: number, kind: string | undefined): number => {
  if (code !== 38 && code !== 48 && code !== 58) return 0;
  if (kind === '5') return 2;
  return kind === '2' ? 4 : 0;
};

const styleAfter = (style: Style, params: string): Style => {
  const words = params.split(';');
  let { dim, reverse } = style;
  for (let index = 0; index < words.length; index += 1) {
    // A word with a colon holds its own values. An empty word is 0.
    const code = Number(words[index]);
    if (code === 0) ({ dim, reverse } = PLAIN);
    else if (code === 2) dim = true;
    else if (code === 22) dim = false;
    else if (code === 7) reverse = true;
    else if (code === 27) reverse = false;
    index += colourWords(code, words[index + 1]);
  }
  return { dim, reverse };
};

/** The lines of the screen as cells. A style holds until a code changes it, also over the end of a line. */
export const styledLines = (screen: string): readonly (readonly Cell[])[] => {
  let line: Cell[] = [];
  const lines: Cell[][] = [line];
  let style = PLAIN;
  // The split keeps each escape as a part of its own, at the odd places.
  for (const [place, part] of screen.split(ESCAPE).entries()) {
    if (place % 2 === 1) {
      const codes = STYLE_CODES.exec(part)?.[1];
      if (codes !== undefined) style = styleAfter(style, codes);
      continue;
    }
    for (const char of part) {
      if (char === '\n') {
        line = [];
        lines.push(line);
      } else if (char !== '\r') {
        line.push({ char, ...style });
      }
    }
  }
  return lines;
};

/**
 * The place of the last character that a person typed in these cells, or -1 for none. A dim text is a hint or a suggestion, and
 * one cell in reverse video before a dim text is the cursor on it.
 */
const lastTyped = (cells: readonly Cell[]): number =>
  cells.map((cell, index) =>
    !cell.dim && !(cell.reverse && cells[index + 1]?.dim === true) && cell.char.trim() !== '').lastIndexOf(true);

/** The text that a person typed in these cells, or null for none. */
export const typedText = (cells: readonly Cell[]): string | null => {
  const end = lastTyped(cells);
  return end === -1 ? null : cells.slice(0, end + 1).map(({ char }) => char).join('').trim();
};

/**
 * True when the cursor, which the agent program draws as a cell in reverse video, stands after the typed text: of the cells after
 * the text, the first one that is the cursor or is not blank is the cursor.
 */
export const cursorAfterText = (cells: readonly Cell[]): boolean =>
  cells.slice(lastTyped(cells) + 1).find((cell) => cell.reverse || cell.char.trim() !== '')?.reverse === true;
