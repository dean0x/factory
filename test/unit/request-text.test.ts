import { describe, expect, it } from 'vitest';
import { canonicalRequestText } from '../../src/core/request-text.js';
import { requestText } from '../../src/names.js';

const ENTRY = {
  title: 'T',
  id: 'D-1',
  question: 'Q?',
  options: [
    { text: 'Yes', rec: true, key: 'a' },
    { key: 'b', text: 'No' },
  ],
};

const CANONICAL =
  '{"request":{"id":"D-1","options":[{"key":"a","rec":true,"text":"Yes"},{"key":"b","text":"No"}],"question":"Q?","title":"T"},"tag":"factory.decision-request","version":1}';

const textOf = (entry: Readonly<Record<string, unknown>>): string => {
  const text = canonicalRequestText(entry);
  if (!text.ok) throw new Error(`no canonical text: ${text.error}`);
  return text.value;
};

describe('the request text', () => {
  it('gives the tagged canonical JSON: keys sorted at every level, no whitespace, the id included', () => {
    expect(textOf(ENTRY)).toBe(CANONICAL);
  });

  it('names the tag and the version of the wrapper in the names file', () => {
    expect(requestText.tag).toBe('factory.decision-request');
    expect(requestText.version).toBe(1);
  });

  it('gives one text for another key order', () => {
    const shuffled = {
      options: [
        { key: 'a', text: 'Yes', rec: true },
        { text: 'No', key: 'b' },
      ],
      question: 'Q?',
      id: 'D-1',
      title: 'T',
    };
    expect(textOf(shuffled)).toBe(textOf(ENTRY));
  });

  it('gives another text when a separator moves between two texts', () => {
    const one = textOf({ ...ENTRY, title: 'a b', question: 'c' });
    const two = textOf({ ...ENTRY, title: 'a', question: 'b c' });
    expect(one).not.toBe(two);
  });

  it('keeps the order of an array, so a moved option gives another text', () => {
    const swapped = { ...ENTRY, options: [...ENTRY.options].reverse() };
    expect(textOf(swapped)).not.toBe(textOf(ENTRY));
  });

  it('uses the stored strings: no trim and no clean-up', () => {
    const padded = textOf({ ...ENTRY, title: 'T ' });
    expect(padded).toContain('"title":"T "');
    expect(padded).not.toBe(textOf(ENTRY));
  });

  it('includes the id, so two requests with the same text and another id give another text', () => {
    expect(textOf({ ...ENTRY, id: 'D-2' })).not.toBe(textOf(ENTRY));
  });

  it('escapes a quote, a line break, a lone surrogate and a key that looks like a prototype key', () => {
    const entry = JSON.parse('{"__proto__":"x","title":"a\\"b\\nc\\ud800"}') as Record<string, unknown>;
    expect(textOf(entry)).toBe(
      '{"request":{"__proto__":"x","title":"a\\"b\\nc\\ud800"},"tag":"factory.decision-request","version":1}',
    );
  });

  it('gives an error, never a throw, for a value that is not JSON', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    for (const bad of [{ a: undefined }, { a: () => 1 }, { a: 1n }, { a: Number.NaN }, { a: Symbol('s') }, cyclic]) {
      expect(canonicalRequestText(bad)).toMatchObject({ ok: false });
    }
  });
});
