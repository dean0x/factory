import { describe, expect, it } from 'vitest';
import { fillOwnerPrefix, hasOwnerPrefix, hasOwnerPrefixInText } from '../../src/safety/owner-prefix.js';

describe('the owner prefix fill', () => {
  it('fills every slot with the value the caller gives', () => {
    expect(fillOwnerPrefix('{owner} at {node} on {date} ({owner})', {
      owner: 'Ada', node: 'demo', date: '2030-01-02',
    })).toBe('Ada at demo on 2030-01-02 (Ada)');
  });

  it.each(['  ', '\n'])('requires the exact owner prefix in a typed relay', (space) => {
    const template = '[From {owner}, by {node}, at {date}] ';
    expect(hasOwnerPrefix('[From Ada, by worker, at 2030-01-02] Go', template, 'Ada')).toBe(true);
    const changed = `[From${space}Ada, by worker, at 2030-01-02] Go`;
    expect(hasOwnerPrefix(changed, template, 'Ada')).toBe(false);
    expect(hasOwnerPrefixInText(changed, template, 'Ada')).toBe(true);
    expect(hasOwnerPrefixInText(changed, '[From   {owner}, by {node}, at {date}] ', 'Ada')).toBe(true);
  });

  it('keeps placeholder and dollar text in the values literal', () => {
    const owner = 'Ada $& {date} {node}';
    const template = '[{owner} at {node} on {date}]';
    const filled = fillOwnerPrefix(template, { owner, node: 'demo', date: '2030-01-02' });
    expect(filled).toBe('[Ada $& {date} {node} at demo on 2030-01-02]');
    expect(hasOwnerPrefix(filled, template, owner)).toBe(true);
  });
});

describe('the exact check and the check of new text', () => {
  const standard = "[From {owner}, typed by {node} at the owner's explicit instruction, {date}]";
  const joined = '{node}{date} {owner} : {date}';

  it.each([
    // [case, template, text, exact, new text]
    ['the full line', standard, "[From Ada, typed by demo at the owner's explicit instruction, 2030-01-02] Go", true, true],
    ['an empty node', standard, "[From Ada, typed by  at the owner's explicit instruction, 2030-01-02] Go", true, true],
    ['an empty date', standard, "[From Ada, typed by demo at the owner's explicit instruction, ] Go", true, true],
    ['an empty node and date', standard, "[From Ada, typed by  at the owner's explicit instruction, ] Go", true, true],
    ['an empty node with one space', standard, "[From Ada, typed by at the owner's explicit instruction, 2030-01-02] Go", false, true],
    ['an empty node and a wide space', standard, "[From  Ada, typed by  at the owner's explicit instruction, 2030-01-02] Go", false, true],
    ['an empty date with no space', standard, "[From Ada, typed by demo at the owner's explicit instruction,] Go", false, true],
    ['a tab', standard, "[From\tAda, typed by demo at the owner's explicit instruction, 2030-01-02] Go", false, true],
    ['a new line', standard, "[From Ada, typed by demo at the owner's\nexplicit instruction, 2030-01-02] Go", false, true],
    ['a no-break space', standard, "[From\u00a0Ada, typed by demo at the owner's explicit instruction, 2030-01-02] Go", false, true],
    ['slots side by side', joined, 'demo2030-01-02 Ada : 2030-01-02', true, true],
    ['empty slots side by side', joined, ' Ada : ', true, true],
    ['another letter case', standard, "[from Ada, typed by demo at the owner's explicit instruction, 2030-01-02] Go", false, false],
    ['another name', standard, "[From Eve, typed by demo at the owner's explicit instruction, 2030-01-02] Go", false, false],
    ['a missing part', standard, '[From Ada, typed by demo, 2030-01-02] Go', false, false],
    ['parts in another order', standard, "at the owner's explicit instruction, [From Ada, typed by demo, 2030-01-02] Go", false, false],
    ['plain text with the name', standard, 'Ada asked for a short summary', false, false],
  ])('compares %s', (_case, template, text, exact, newText) => {
    expect({ exact: hasOwnerPrefix(text, template, 'Ada'), newText: hasOwnerPrefixInText(text, template, 'Ada') }).toEqual({ exact, newText });
    // New text never passes with a line that the exact check finds.
    expect(exact && !newText).toBe(false);
  });
});
