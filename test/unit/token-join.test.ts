import { describe, expect, it } from 'vitest';
import { joinTokens, type TokenCell, type TokenWorker } from '../../src/board/token-join.js';
import { workerRecord } from '../../src/names.js';
import { parseHomeTag } from '../../src/workers/usage-key.js';
import { parseUsageAnswer, type UsageEstimates } from '../../src/workers/usage.js';
import { currentTokenmeterAnswer, currentTokenmeterRun } from '../helpers/tokenmeter-fake.js';

const fixtureTag = parseHomeTag('0a1b2c3d');
if (!fixtureTag.ok) throw new Error('Expected a valid fixture tag.');
const homeTag = fixtureTag.value;
const row = { ...currentTokenmeterAnswer.data.estimates[0], high_pct: 12.2 };
const worker = { id: 'one', itemId: 'B-1' };
const empty = { state: 'none', estimate: null } as const;
const unknown = { state: 'unknown', estimate: null } as const;

const estimatesOf = (estimates: readonly unknown[]): UsageEstimates | null => {
  const read = parseUsageAnswer(currentTokenmeterRun((answer) => ({ ...answer, data: { ...answer.data, estimates } })));
  if (read.state !== 'ok') throw new Error('Expected a usable meter answer.');
  return read.estimates;
};

const join = (rows: readonly unknown[], workers: readonly TokenWorker[] = [worker]) =>
  joinTokens({ workers, estimates: estimatesOf(rows), homeTag, fresh: true });

const cell = (rows: readonly unknown[]) => join(rows).cells.get(worker.id);

const claudeRange = { key: row.key, subscription: 'claude', basis: 'similar', low_pct: row.low_pct, high_pct: row.high_pct } as const;

describe('joinTokens', () => {
  it('matches the exact key after bare, other-home and case decoys', () => {
    const result = join([
      { ...row, key: worker.itemId, high_pct: 80 },
      { ...row, key: 'factory:00abcdef:B-1', high_pct: 40 },
      { ...row, key: 'factory:0a1b2c3d:b-1', high_pct: 25 },
      row,
    ]);
    expect(result.cells.get(worker.id)).toEqual({ state: 'range', estimate: claudeRange });
    expect(result.notes).toEqual([]);
  });

  it('preserves a positive value below one percent without rounding the fact', () => {
    expect(cell([{ ...row, low_pct: 0, high_pct: 0.2 }])).toEqual({
      state: 'range', estimate: { ...claudeRange, low_pct: 0, high_pct: 0.2 },
    });
  });

  it('keeps a valid range with no upper bound', () => {
    expect(cell([{ ...row, high_pct: null }])).toEqual({
      state: 'range', estimate: { ...claudeRange, high_pct: null },
    });
  });

  it('gives no estimate for basis none', () => {
    expect(cell([{ ...row, basis: 'none' }])).toEqual(empty);
  });

  it('gives unknown for a duplicate key instead of the first or last value', () => {
    expect(cell([row, { ...row, high_pct: 40 }])).toEqual(unknown);
  });

  it.each([true, false])('gives unknown for a mixed duplicate in either order (%s)', (validFirst) => {
    const bad = { ...row, low_pct: row.high_pct + 1 };
    expect(cell(validFirst ? [row, bad] : [bad, row])).toEqual(unknown);
  });

  it('keeps an invalid row apart from an absent row and does not try bare keys', () => {
    const result = join([
      { ...row, low_pct: row.high_pct + 1 },
      { ...row, key: 'B-2' },
    ], [worker, { id: 'two', itemId: 'B-2' }]);
    expect(result.cells).toEqual(new Map<string, TokenCell>([[worker.id, unknown], ['two', empty]]));
  });

  it('does not use inherited properties or a constructor row as a fallback', () => {
    const worker = { id: 'constructor', itemId: 'constructor' };
    const result = join([{ ...row, key: 'constructor' }], [worker]);
    expect(result.cells.get(worker.id)).toEqual(empty);
    expect(result.cells.get('toString')).toBeUndefined();
  });

  it('keeps the checked Codex subscription and drops meter free text', () => {
    expect(cell([{ ...row, subscription: 'codex', high_pct: 6 }])).toEqual({
      state: 'range', estimate: { ...claudeRange, subscription: 'codex', high_pct: 6 },
    });
  });

  it('gives no estimate for another known subscription', () => {
    expect(cell([{ ...row, subscription: 'cursor' }])).toEqual(empty);
  });

  it('gives unknown for an unknown subscription', () => {
    expect(cell([{ ...row, subscription: 'constructor' }])).toEqual(unknown);
  });

  it('gives no estimate for a worker with no item', () => {
    const result = join([row], [{ ...worker, itemId: null }]);
    expect(result.cells.get(worker.id)).toEqual(empty);
    expect(result.notes).toEqual([]);
  });

  it('gives no estimate and one note for the board when the tag is absent', () => {
    const workers = [worker, { id: 'two', itemId: 'B-2' }];
    const result = joinTokens({ workers, estimates: estimatesOf([row]), homeTag: null, fresh: true });
    expect(result.cells).toEqual(new Map([[worker.id, empty], ['two', empty]]));
    expect(result.notes).toEqual(['No usable folder tag. No token estimates match this factory folder.']);
  });

  it('gives no estimate for invalid keys with one note and keeps the valid match', () => {
    const long = 'x'.repeat(48);
    const workers = [worker, { id: 'two', itemId: long }, { id: 'three', itemId: 'B/2' }];
    const result = join([
      { ...row, key: long },
      { ...row, key: 'factory:0a1b2c3d:B-2' },
      row,
    ], workers);
    expect(result.cells).toEqual(new Map<string, TokenCell>([
      [worker.id, { state: 'range', estimate: claudeRange }], ['two', empty], ['three', empty],
    ]));
    expect(result.notes).toEqual(['An item key does not match the meter label rule.']);
  });

  it('gives unknown for stale data even if the key matches', () => {
    const result = joinTokens({ workers: [worker], estimates: estimatesOf([row]), homeTag, fresh: false });
    expect(result.cells.get(worker.id)).toEqual(unknown);
    expect(result.notes).toEqual([]);
  });

  it.each([true, false])('gives unknown for an unavailable estimates part (fresh: %s)', (fresh) => {
    const result = joinTokens({ workers: [worker], estimates: null, homeTag, fresh });
    expect(result.cells.get(worker.id)).toEqual(unknown);
    expect(result.notes).toEqual([]);
  });

  it('does not join a partial list when the worker cap is exceeded', () => {
    const workers = Array.from({ length: workerRecord.maxEntries + 1 }, (_, i) => ({ ...worker, id: `w${i}` }));
    const result = join([row], workers);
    expect(result.cells.size).toBe(0);
    expect(result.notes).toEqual(['Too many workers for token estimates.']);
  });
});
