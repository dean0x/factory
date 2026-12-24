import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { allOn } from '../../src/guards/effective.js';
import { guardIds, guardValues, itemWords } from '../../src/names.js';
import { checkFileTokens } from '../../src/safety/secrets.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { HOME } from '../helpers/guard-fixture.js';
import { seedGuardedHome } from '../helpers/guarded-node.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const BOARD = boardText([itemRecord('B-1')]);

const withOwner = async () => {
  const repo = await boardNode({ board: BOARD });
  const sample = sampleConfigWithBoard();
  const owner = { ...sample.core.owner, display: 'Ada', prefix: '[From {owner}, by {node}, at {date}] ' };
  seedGuardedHome(repo.deps, HOME, { off: ['secrets'], config: { ...sample, core: { ...sample.core, owner } } });
  return repo;
};

describe('the owner prefix in item text', () => {
  it.each([
    ['note', ['note', 'B-1']],
    ['reason', ['close', 'B-1', '--reason']],
  ])('refuses the prefix with extra spaces in the %s', async (what, args) => {
    const repo = await withOwner();
    const sink = captureSink();
    const text = '[From  Ada, by worker, at 2030-01-02] Work can continue';
    const code = await runCli(['item', '--home', HOME, ...args, text], repo.deps, sink);
    expect(sink.errors.join('')).toContain(`the ${what} must not include the owner prefix`);
    expect(code).toBe(2);
    expect(repo.textOf('board.json')).toBe(BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('checkFileTokens', () => {
  const shortHead = 'abcdef0';
  const fullHead = shortHead + '1'.repeat(33);
  const hint = 'Remove the token from the text.';

  it('uses the item text reason and does not repeat any input text', () => {
    expect(checkFileTokens(`Private text: ${fullHead}`, allOn, hint, itemWords.noteToken)).toEqual({
      ok: false,
      error: { kind: 'safety', message: 'the note or close reason looks like a token', hint },
    });
  });

  it('keeps the task text reason when the caller gives no reason', () => {
    expect(checkFileTokens(fullHead, allOn, hint)).toEqual({
      ok: false,
      error: { kind: 'safety', message: 'the task text looks like a token', hint },
    });
  });

  it('accepts a short commit id with the secrets guard on', () => {
    expect(checkFileTokens(shortHead, allOn, hint, itemWords.noteToken)).toEqual({ ok: true, value: undefined });
  });

  it('accepts a full commit id with the secrets guard off', () => {
    const guards = { [guardIds.secrets]: guardValues.off };
    expect(checkFileTokens(fullHead, guards, hint, itemWords.noteToken)).toEqual({ ok: true, value: undefined });
  });
});
