import { describe, expect, it } from 'vitest';
import { runUsage, usageFactsOf, usageLines } from '../../src/commands/usage.js';
import { ok } from '../../src/core/result.js';
import { maxDisplayWidth, usageNames as names } from '../../src/names.js';
import { parseUsageAnswer, usageCallOf } from '../../src/workers/usage.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { tokenmeterAnswer, tokenmeterRun } from '../helpers/tokenmeter-fake.js';

const { data } = tokenmeterAnswer;
const { d7, d30 } = data.rolling;
const now = new Date(data.collect.at);
const stale = new Date(data.collect.at + 16 * 60_000);
const answerOf = (patch: Record<string, unknown> = {}) =>
  parseUsageAnswer(tokenmeterRun((answer) => ({ ...answer, data: { ...data, ...patch } })));
const withD7 = (patch: Record<string, unknown>) => answerOf({ rolling: { ...data.rolling, d7: { ...d7, ...patch } } });
const linesOf = (read = answerOf(), width = maxDisplayWidth, at = now) => usageLines(read, width, at).map(({ text }) => text);
const atWidth = (modelWidth: number, count: number) => {
  const row = (id: string, seven: string, thirty: string) => `${id.padEnd(modelWidth)}  ${seven.padEnd(3)}  ${thirty}`;
  return [
    row('Model', '7d', '30d'),
    ...['1k', '950', '900', '850', '800', '750', '700', '650', '600', '550'].slice(0, count)
      .map((total, i) => row(`model-${i + 1}`, total, total)),
    row('Total', '30k', '60k'),
    `${19 - count} more models`,
    'Claude cache 7d: 75%',
    'Codex cache 7d: 50%',
  ];
};

describe('the usage panel', () => {
  it.each([100, 120])('shows the full-width panel at width %s', (width) => {
    expect(linesOf(answerOf(), width, stale)).toEqual([
      'counted 12:00 UTC · data 16 min old',
      'Claude 5h 25% 44m | 7d [####......] 42% 44m',
      'Codex 5h 25% 44m | 7d [########..] 81% 44m',
      'no limit data: Cursor, Kimi',
      '7d in 24k  |  7d out 6k  |  30d in 48k  |  30d out 12k',
      ...atWidth(8, 10),
    ]);
  });

  it('fits the complete limit and highlight values at width 40', () => {
    const lines = linesOf(answerOf({ limits: [...data.limits].reverse() }), 40, stale);
    expect(lines).toEqual([
      'counted 12:00 UTC',
      'data 16 min old',
      'Claude 5h 25% 44m',
      '  7d [####......] 42% 44m',
      'Codex 5h 25% 44m',
      '  7d [########..] 81% 44m',
      'no limit data: Cursor, Kimi',
      '7d in 24k  |  7d out 6k',
      '30d in 48k  |  30d out 12k',
      ...atWidth(7, 6),
    ]);
    expect(lines.every((line) => line.length > 0 && line.length <= 40)).toBe(true);
  });

  it('fits all seven providers with no limit on two lines at width 40', () => {
    const limits = Object.keys(names.providerLabels).map((id) => ({ id, has_limit: false }));
    expect(linesOf(answerOf({ limits }), 40).slice(1, 3)).toEqual([
      'no limit data: Claude, Codex, Cursor,',
      '  Gemini, Kimi, Together, Other proxy',
    ]);
  });

  it('marks each count from an incomplete window', () => {
    const lines = linesOf(withD7({ complete: false }));
    expect(lines).toContain('7d in 24k+  |  7d out 6k+  |  30d in 48k  |  30d out 12k');
    expect(lines.find((line) => line.startsWith('model-1 '))).toMatch(/^model-1\s+1k\+\s+1k$/);
    expect(lines.find((line) => line.startsWith('Total'))).toMatch(/^Total\s+30k\+\s+60k$/);
  });

  it('shows progress and no rolling counts while the meter counts', () => {
    const read = answerOf({ collect: { ...data.collect, state: 'counting', progress_pct: 36.6 } });
    expect(linesOf(read)).toContain('counting, 37% done');
    expect(linesOf(read)).toContain('7d in ?  |  7d out ?  |  30d in ?  |  30d out ?');
    expect(linesOf(read).some((line) => line.startsWith('model-'))).toBe(false);
    expect(usageFactsOf(read)).toMatchObject({ collect: { state: 'counting', progressPct: 36.6 }, d7: null, d30: null, cache: null });
  });

  it('distinguishes no cache rate from no use in seven days', () => {
    const providers = [
      { id: 'claude', in: 1, out: 1, cache_hit_rate: null },
      { id: 'codex', in: 0, out: 0, cache_hit_rate: 0.5 },
    ];
    const read = withD7({ providers });
    expect(linesOf(read)).toContain('Claude cache 7d: -');
    expect(linesOf(read)).toContain('Codex cache 7d: no use in 7d');
    expect(usageFactsOf(read)).toMatchObject({ cache: { claude: { hitRate: null }, codex: null } });
  });

  it('keeps the limits when rolling totals have a store fault', () => {
    const read = answerOf({ rolling: null, rolling_error: 'store_corrupt' });
    expect(linesOf(read)).toContain('Claude 5h 25% 1h | 7d [####......] 42% 1h');
    expect(linesOf(read)).toContain('7d in ?  |  7d out ?  |  30d in ?  |  30d out ?');
    expect(linesOf(read)).toContain('Claude cache 7d: ?');
    expect(usageFactsOf(read)).toMatchObject({ state: 'ok', reason: 'store_corrupt', d7: null, d30: null, cache: null });
  });

  it('keeps the totals when the limits are bad', () => {
    const lines = linesOf(answerOf({ limits: 'bad limits' }));
    expect(lines).toContain('limits ?');
    expect(lines).toContain('7d in 24k  |  7d out 6k  |  30d in 48k  |  30d out 12k');
  });

  it('shows an absent window and a past reset without a false number', () => {
    const limits = data.limits.map((row) => row.id !== 'claude' ? row : {
      ...row, five_hour: null, seven_day: { ...row.seven_day, resets_at: data.collect.at },
    });
    expect(linesOf(answerOf({ limits }))).toContain('Claude 5h ? | 7d [####......] 42% reset');
  });

  it('joins by full id, cuts long ids, and keeps each unknown model apart', () => {
    const model = 'abcdefghijklmnopqrstuvwxyz';
    const rows = (values: readonly [string, number][]) => values.map(([model, value]) => ({ model, in: value, out: 0 }));
    const rolling = {
      d7: { ...d7, models: rows([[model, 190], ['bad\nid', 700], ['last', 990]]), models_other: { count: 0 } },
      d30: { ...d30, models: rows([['bad\tid', 300], ['older', 400], [model, 800], ['last', 900]]), models_other: { count: 0 } },
    };
    const lines = linesOf(answerOf({ rolling }));
    expect(lines.slice(6, 11).map((line) => line.trim().split(/\s+/))).toEqual([
      ['last', '990', '900'], ['?', '700', '?'], ['abcdefghijklmnopqrstuvwx', '190', '800'],
      ['older', '?', '400'], ['?', '?', '300'],
    ]);
    expect(lines.join('\n')).not.toContain(model);
  });

  it('shows only fixed provider labels and counts unknown providers in JSON', () => {
    const limits = data.limits.map((row) => row.id === 'cursor' ? { ...row, id: 'unused provider' } : row);
    const read = answerOf({ limits });
    expect(linesOf(read)).toContain('no limit data: Kimi');
    expect(linesOf(read).join('\n')).not.toContain('unused provider');
    expect(usageFactsOf(read)).toMatchObject({ noLimit: ['kimi'], skippedProviders: 1 });
  });

  it('drops the smallest 7d models first, not the last rows', () => {
    const models = [...d7.models.slice(1).reverse(), ...d7.models.slice(0, 1)];
    const lines = linesOf(withD7({ models }), 40);
    const shown = lines.filter((line) => line.startsWith('model-')).map((line) => line.split(/\s+/)[0]);
    expect(shown).toEqual(['model-1', 'model-2', 'model-3', 'model-4', 'model-5', 'model-6', 'model-7']);
    expect(lines).toContain('12 more models');
    expect(lines).toContain('Codex cache 7d: 50%');
  });

  it('sorts by 7d input plus output and keeps meter order for ties', () => {
    const models = d7.models.map((row) => row.model === 'model-1' ? { ...row, out: 0 } : row);
    const lines = linesOf(withD7({ models }));
    const shown = lines.filter((line) => line.startsWith('model-')).map((line) => line.split(/\s+/)[0]);
    expect(shown.slice(0, 3)).toEqual(['model-2', 'model-1', 'model-3']);
  });

  it('does not count a shown 7d model again in the 30d remainder', () => {
    const rolling = {
      d7: { ...d7, models: [{ model: 'recent', in: 100, out: 0 }], models_other: { count: 0 } },
      d30: { ...d30, models: d7.models, models_other: { count: 1 } },
    };
    const lines = linesOf(answerOf({ rolling }));
    expect(lines.find((line) => line.startsWith('recent'))).toMatch(/^recent\s+100\s+\?$/);
    // Ten rows fit. The 30d window has sixteen listed models and one other model.
    expect(lines).toContain('7 more models');
  });

  it('drops cache only after it drops all model rows and keeps limits and highlights', () => {
    const limits = Object.keys(names.providerLabels).map((id) => ({ ...data.limits[0], id }));
    const lines = linesOf(answerOf({ limits }), 40, stale);
    expect(lines).toHaveLength(20);
    expect(lines.filter((line) => line.includes(' 5h '))).toHaveLength(7);
    expect(lines.filter((line) => line.startsWith('  7d ['))).toHaveLength(7);
    expect(lines.slice(-4)).toEqual(['7d in 24k  |  7d out 6k', '30d in 48k  |  30d out 12k', 'Total  30k  60k', '19 more models']);
  });

  it('fits full highlights, reset values and percentages at the numeric bounds', () => {
    const time = 8_640_000_011_040_000;
    const total = { in: 1e15, out: 1e15 };
    const limits = [{ id: 'proxy_other', has_limit: true, five_hour: { pct: 1e6, at: time, resets_at: time }, seven_day: { pct: 1e6, at: time, resets_at: time } }];
    const read = answerOf({ collect: { ...data.collect, at: time }, rolling: { d7: { ...d7, total }, d30: { ...d30, total } }, limits });
    const lines = linesOf(read, 40);
    expect(lines).toContain('counted 03:04 UTC');
    expect(lines).toContain('7d in 1000000B  |  7d out 1000000B');
    expect(lines).toContain('  7d [##########] 1000000% 99979544d15h');
    expect(lines.find((line) => line.startsWith('Total'))).toMatch(/^Total\s+2000000B\s+2000000B$/);
    expect(lines.every((line) => line.length <= 40)).toBe(true);
  });

  it('clamps the bar even if the caller supplies a percent below zero', () => {
    const read = answerOf();
    expect(read.state).toBe('ok');
    if (read.state !== 'ok' || read.limits === null) return;
    const rows = read.limits.rows.map((row) => row.has_limit && row.seven_day !== null
      ? { ...row, seven_day: { ...row.seven_day, pct: -1 } } : row);
    expect(linesOf({ ...read, limits: { ...read.limits, rows } })[1]).toContain('[..........]');
  });
});

describe('usage number text', () => {
  it.each([
    [0, '0'], [999, '999'], [1000, '1k'], [99_949, '99.9k'], [99_950, '100k'],
    [999_950, '1M'], [9_950_000_000, '10B'], [null, '?'],
  ])('shows %s tokens as %s', (value, text) => {
    const read = withD7({ total: { ...d7.total, in: value } });
    expect(linesOf(read).find((line) => line.startsWith('7d in'))).toMatch(new RegExp(`^7d in ${text.replace('?', '\\?').replace('.', '\\.')}(?: |$)`));
  });

  it.each([[0, '0%'], [0.4, '<1%'], [0.5, '1%'], [27.8, '28%']])('shows %s percent as %s', (pct, text) => {
    const limits = data.limits.map((row) => row.id !== 'claude' ? row : { ...row, five_hour: { ...row.five_hour, pct } });
    expect(linesOf(answerOf({ limits }))[1]).toContain(`Claude 5h ${text} `);
  });

  it('sets the text renderer width for the status command', async () => {
    const call = usageCallOf();
    if (!call.ok) return expect(call.ok).toBe(true);
    const deps = createFakeDeps({ now, run: () => ok(tokenmeterRun()) });
    expect(await runUsage(deps, call.value)).toMatchObject({ ok: true, value: { width: maxDisplayWidth, failed: false } });
  });
});
