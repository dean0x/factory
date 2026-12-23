import { describe, expect, it } from 'vitest';
import { diffText, mergeText } from '../../src/blocks/merge-text.js';
import { mergeLimits } from '../../src/names.js';

describe('mergeText', () => {
  it.each([
    ['the same change on both sides', 'a\nb\nc', 'a\nB\nc', 'a\nB\nc', 'a\nB\nc'],
    ['one unchanged line between replacements', 'a\nb\nc', 'A\nb\nc', 'a\nb\nC', 'A\nb\nC'],
    ['blank additions at separate places', 'a\nb', 'a\n\nb', 'a\nb\n', 'a\n\nb\n'],
    ['the same insertion at the same place', 'a\nb', 'a\nx\nb', 'a\nx\nb', 'a\nx\nb'],
    ['the same line added by both sides at two places', 'a\nb\nc', 'a\nx\nb\nx\nc', 'a\nx\nb\nx\nc', 'a\nx\nb\nx\nc'],
    ['a shared addition that one side also makes at another place', 'a\nb\nc', 'a\nx\nb\nc', 'a\nx\nb\nx\nc', 'a\nx\nb\nx\nc'],
    ['an insertion in an empty body', '', 'x', '', 'x'],
    ['a removal of the whole body', 'x', '', 'x', ''],
    ['trailing blank lines', 'a\nb\nc\n\n', 'a\nb\nC\n\n', 'A\nb\nc\n\n', 'A\nb\nC\n\n'],
    ['a removed final newline', 'a\nb\n', 'a\nb', 'A\nb\n', 'A\nb'],
    ['an added final newline', 'a\nb', 'A\nb', 'a\nb\n', 'A\nb\n'],
    ['equal additions to an empty body', '', 'a\n\n', 'a\n\n', 'a\n\n'],
    ['equal deletions to an empty body', 'a\n', '', '', ''],
  ])('keeps the exact text for %s', (_label, base, owner, incoming, expected) => {
    expect(mergeText(base, owner, incoming)).toEqual({ ok: true, value: { kind: 'clean', text: expected } });
  });

  it.each([
    ['different insertions at the same place', 'a\nb', 'a\nx\nb', 'a\ny\nb', { start: 1, end: 1, base: [], owner: ['x'], incoming: ['y'] }],
    ['a removal against a change', 'a\nb\nc', 'a\nc', 'a\nB\nc', { start: 1, end: 2, base: ['b'], owner: [], incoming: ['B'] }],
    ['an insertion inside a removed range', 'a\nb\nc\nd', 'a\nd', 'a\nb\nx\nc\nd', { start: 1, end: 3, base: ['b', 'c'], owner: [], incoming: ['b', 'x', 'c'] }],
    ['adjacent replacements', 'a\nb\nc', 'A\nb\nc', 'a\nB\nc', { start: 0, end: 2, base: ['a', 'b'], owner: ['A', 'b'], incoming: ['a', 'B'] }],
    ['an insertion at a replacement boundary', 'a\nb', 'a\nx\nb', 'a\nB', { start: 1, end: 2, base: ['b'], owner: ['x', 'b'], incoming: ['B'] }],
    ['a common line next to a replacement', 'h\na\nb', 'h\na\nX\nb', 'h\na2\nX\nb', { start: 1, end: 2, base: ['a'], owner: ['a', 'X'], incoming: ['a2', 'X'] }],
    ['a chain of three adjacent replacements', 'a\nb\nc', 'A\nb\nC', 'a\nB\nc', { start: 0, end: 3, base: ['a', 'b', 'c'], owner: ['A', 'b', 'C'], incoming: ['a', 'B', 'c'] }],
  ])('returns the conflict hunk for %s in both orders', (_label, base, owner, incoming, hunk) => {
    expect(mergeText(base, owner, incoming)).toEqual({ ok: true, value: { kind: 'conflict', hunks: [hunk], ownerText: owner } });
    const reversed = { ...hunk, owner: hunk.incoming, incoming: hunk.owner };
    expect(mergeText(base, incoming, owner)).toEqual({ ok: true, value: { kind: 'conflict', hunks: [reversed], ownerText: incoming } });
  });

  it('reports a line moved to two separate places in both orders', () => {
    const base = 'a\nb\nc\nd\ne';
    const owner = 'b\nc\na\nd\ne';
    const incoming = 'b\nc\nd\na\ne';
    const hunks = [
      { start: 3, end: 3, base: [], owner: ['a'], incoming: [] },
      { start: 4, end: 4, base: [], owner: [], incoming: ['a'] },
    ];
    expect(mergeText(base, owner, incoming)).toEqual({ ok: true, value: { kind: 'conflict', hunks, ownerText: owner } });
    const reversed = hunks.map((hunk) => ({ ...hunk, owner: hunk.incoming, incoming: hunk.owner }));
    expect(mergeText(base, incoming, owner)).toEqual({ ok: true, value: { kind: 'conflict', hunks: reversed, ownerText: incoming } });
  });

  it('keeps the owner location of a shared addition and a separate package change', () => {
    const base = 'a\nb\nc\nd\ne\n';
    const owner = 'a\nx\nb\nc\nd\ne\n';
    const incoming = 'a\nb\nx\nc\nD\ne\n';
    expect(mergeText(base, owner, incoming)).toMatchObject({
      ok: true,
      value: { kind: 'conflict', ownerText: 'a\nx\nb\nc\nD\ne\n' },
    });
  });

  it('keeps only lines from the owner or the new body across generated inputs', () => {
    const alphabet = ['a', 'b', ''];
    const bodies = [...new Set(['', ...alphabet, ...alphabet.flatMap((a) => alphabet.map((b) => `${a}\n${b}`))])];
    for (const base of bodies) {
      for (const owner of bodies) {
        for (const incoming of bodies) {
          const result = mergeText(base, owner, incoming);
          if (!result.ok) throw new Error(result.error.kind);
          if (result.value.kind !== 'clean' || result.value.text === '') continue;
          const allowed = new Set([...owner.split('\n'), ...incoming.split('\n')]);
          expect(result.value.text.split('\n').every((line) => allowed.has(line))).toBe(true);
        }
      }
    }
  });
});

describe('diffText', () => {
  it('returns removals and insertions in file order', () => {
    expect(diffText('a\nb\nc\n', 'x\nb\ny\n')).toEqual({ ok: true, value: [
      { kind: 'remove', line: 'a' }, { kind: 'insert', line: 'x' }, { kind: 'equal', line: 'b' },
      { kind: 'remove', line: 'c' }, { kind: 'insert', line: 'y' }, { kind: 'equal', line: '' },
    ] });
  });

  it.each([
    ['bytes', 'é'.repeat(mergeLimits.maxLineBytes / 2).concat('\n').repeat(mergeLimits.maxBytes / mergeLimits.maxLineBytes)],
    ['lines', 'x\n'.repeat(mergeLimits.maxLines)],
    ['line-width', 'é'.repeat(mergeLimits.maxLineBytes / 2 + 1)],
  ])('gives no merge or diff over the %s cap', (cap, text) => {
    const refused = { ok: false, error: { kind: 'over-cap', cap } };
    expect(diffText('', text)).toEqual(refused);
    expect(mergeText(text, '', '')).toEqual(refused);
    expect(mergeText('', text, '')).toEqual(refused);
    expect(mergeText('', '', text)).toEqual(refused);
  });

  it('accepts a diff at the edit limit', () => {
    const owner = Array.from({ length: mergeLimits.maxEdits }, (_, index) => `line ${index}`);
    expect(diffText('', owner.join('\n'))).toEqual({ ok: true, value: owner.map((line) => ({ kind: 'insert', line })) });
  });

  it('uses only ordered removals and insertions past the edit limit', () => {
    const owner = Array.from({ length: mergeLimits.maxEdits / 2 }, (_, index) => `owner ${index}`);
    const incoming = Array.from({ length: mergeLimits.maxEdits / 2 + 1 }, (_, index) => `new ${index}`);
    const ownerText = owner.join('\n');
    const incomingText = incoming.join('\n');
    const refused = { ok: false, error: { kind: 'over-work', fullDiff: [
      ...owner.map((line) => ({ kind: 'remove', line })),
      ...incoming.map((line) => ({ kind: 'insert', line })),
    ] } };
    expect(diffText(ownerText, incomingText)).toEqual(refused);
    expect(mergeText(ownerText, ownerText, incomingText)).toEqual(refused);
  });
});
