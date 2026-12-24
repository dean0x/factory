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
