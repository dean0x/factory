import { describe, expect, it } from 'vitest';
import { createStyle, displayLine, renderJson, renderText, visibleText, wrapText } from '../../src/cli/output.js';
import { maxDisplayWidth } from '../../src/names.js';

/** Characters that the source of this file does not hold as they are. */
const at = (code: number): string => String.fromCodePoint(code);
const ESC = at(0x1b);
const NUL = at(0);
const DEL = at(0x7f);
const NEXT_LINE = at(0x85);
const E_ACUTE = at(0xe9);
const EMOJI = at(0x1f600);

describe('the display helper for a line of text', () => {
  it('removes control characters, among them the escape character of a terminal sequence', () => {
    expect(displayLine(`a${ESC}[2Jb${NUL}c${DEL}d${NEXT_LINE}e`)).toBe('a[2Jbcde');
  });

  it('turns a newline, a carriage return and a tab into one space each', () => {
    expect(displayLine('one\ntwo\rthree\tfour')).toBe('one two three four');
  });

  it('leaves other text as it is, non-ASCII text and an emoji among it', () => {
    const text = `${E_ACUTE}crire des tests. ${EMOJI}`;
    expect(displayLine(text)).toBe(text);
  });

  it('cuts a line to the width cap', () => {
    const cut = displayLine('x'.repeat(maxDisplayWidth + 50));
    expect(cut).toBe('x'.repeat(maxDisplayWidth));
  });

  it('cuts a line to a width that the caller gives, and keeps a line that fits', () => {
    expect(displayLine('abcdef', 4)).toBe('abcd');
    expect(displayLine('abcd', 4)).toBe('abcd');
  });

  it('measures the width after it removed control characters and turned line breaks into spaces', () => {
    expect(displayLine(`a${NUL}b\nc`, 4)).toBe('ab c');
  });

  it('does not cut a character of two code units in half', () => {
    const cut = displayLine(`ab${EMOJI}cd`, 3);
    expect(cut).toBe('ab');
  });
});

describe('the display helper for the JSON output', () => {
  it('writes a control character of a string value as an escape, and keeps the value', () => {
    const doc = { schema: 'x/v1', title: `a${ESC}[2Jb`, rows: [{ note: `n${NUL}o${NEXT_LINE}p${at(0x9b)}q${at(0x7f)}` }] };
    const text = renderJson(doc);
    expect(text).toContain('"a\\u001b[2Jb"');
    expect(text).toContain('"n\\u0000o\\u0085p\\u009bq\\u007f"');
    expect(JSON.parse(text)).toEqual(doc);
  });

  it('keeps a line break and a tab in a string value as an escape', () => {
    const text = renderJson({ schema: 'x/v1', title: 'one\ntwo\tthree' });
    expect(text).toContain('"one\\ntwo\\tthree"');
    expect(JSON.parse(text)).toEqual({ schema: 'x/v1', title: 'one\ntwo\tthree' });
  });

  it('keeps a carriage return in a string value as an escape, so that the line breaks do not change', () => {
    const text = renderJson({ schema: 'x/v1', title: 'a\r\nb' });
    expect(text).toContain('"a\\r\\nb"');
    expect(JSON.parse(text)).toEqual({ schema: 'x/v1', title: 'a\r\nb' });
  });

  it('cuts no string to the width', () => {
    const long = 'y'.repeat(maxDisplayWidth * 3);
    expect(JSON.parse(renderJson({ schema: 'x/v1', title: long }))).toEqual({ schema: 'x/v1', title: long });
  });

  it('leaves numbers, booleans, null and the keys as they are', () => {
    const doc = { schema: 'x/v1', count: 3, idle: false, owner: null, key: 'v' };
    expect(JSON.parse(renderJson(doc))).toEqual(doc);
  });

  it('ends the text with one newline and indents with two spaces', () => {
    expect(renderJson({ schema: 'x/v1', a: 1 })).toBe('{\n  "schema": "x/v1",\n  "a": 1\n}\n');
  });
});

describe('the visible text keeps its escapes', () => {
  it('keeps a newline and a tab, and shows each other control character as an escape', () => {
    expect(visibleText(`a${ESC}b\n\tc${NEXT_LINE}d`)).toBe('a\\x1bb\n\tc\\x85d');
  });
});

describe('one clean line from a text with terminal sequences', () => {
  it.each([
    ['a colour', `${ESC}[31mred${ESC}[0m`, '[31mred[0m'],
    ['a clear of the screen', `a${ESC}[2J${ESC}[Hb`, 'a[2J[Hb'],
    ['a window title', `${ESC}]0;title${at(0x07)}text`, ']0;titletext'],
    ['a C1 sequence', `a${at(0x9b)}31mb`, 'a31mb'],
    ['line breaks between sequences', `one${ESC}[1m\r\ntwo\tthree`, 'one[1m  two three'],
  ])('shows %s as one line with no control character', (_name, text, line) => {
    expect(displayLine(text)).toBe(line);
    expect(displayLine(text, 3)).toBe(line.slice(0, 3));
  });

  it('prints a row of a command with no control character', () => {
    const output = { lines: [{ level: 'text', text: `a${ESC}[2Jb` }], json: { schema: 'x/v1' }, warnings: [], failed: false } as const;
    expect(renderText(output, createStyle({ color: false, unicode: false }), false)).toBe('a?[2Jb\n');
  });
});

describe('the wrap helper', () => {
  it('shows a text of 500 characters in full, in lines of at most the width cap', () => {
    const text = `${'word '.repeat(100)}`;
    const lines = wrapText(text);
    expect(lines.join('')).toBe(text);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(maxDisplayWidth);
    expect(lines).toHaveLength(Math.ceil(text.length / maxDisplayWidth));
  });

  it('gives one line for a text that fits, also an empty text', () => {
    expect(wrapText('abcd', 4)).toEqual(['abcd']);
    expect(wrapText('')).toEqual(['']);
  });

  it('splits at the width the caller gives and drops no character', () => {
    expect(wrapText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });

  it('does not cut a character of two code units in half', () => {
    const lines = wrapText(`ab${EMOJI}cd`, 3);
    expect(lines).toEqual(['ab', `${EMOJI}c`, 'd']);
    expect(lines.join('')).toBe(`ab${EMOJI}cd`);
  });

  it('gives a whole character its own line when the width is smaller than the character, and ends', () => {
    expect(wrapText(`${EMOJI}${EMOJI}`, 1)).toEqual([EMOJI, EMOJI]);
  });

  it('treats a width below one as one', () => {
    expect(wrapText('abc', 0)).toEqual(['a', 'b', 'c']);
  });
});
