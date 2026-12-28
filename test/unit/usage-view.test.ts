import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runUsage, usageFactsOf, usageLines } from '../../src/commands/usage.js';
import { ok } from '../../src/core/result.js';
import { maxDisplayWidth, usageNames as names } from '../../src/names.js';
import { parseUsageAnswer, usageCallOf, usageHistoryOf, type UsageHighlightHistory } from '../../src/workers/usage.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { devinLimit, devinRolling, forecastRow, tokenmeterAnswer, tokenmeterRun } from '../helpers/tokenmeter-fake.js';

it('shows the exact hourly burn line when no end time is known', () => {
  const limits = data.limits.map((row) => row.id === 'claude'
    ? { ...row, forecast: { five_hour: null, seven_day: { ...forecastRow, runs_out_at: null } } }
    : row);
  const claude = linesOf(answerOf({ limits })).find((line) => line.startsWith('Claude 7d '));
  expect(claude).toBe('Claude 7d [####......] 42% 1h burn 2%/h | 5h 25% 1h');
});

const { data } = tokenmeterAnswer;
const { d7, d30 } = data.rolling;
const now = new Date(data.collect.at);
const stale = new Date(data.collect.at + 16 * 60_000);
const answerOf = (patch: Record<string, unknown> = {}) =>
  parseUsageAnswer(tokenmeterRun((answer) => ({ ...answer, data: { ...data, ...patch } })));
const withD7 = (patch: Record<string, unknown>) => answerOf({ rolling: { ...data.rolling, d7: { ...d7, ...patch } } });
const linesOf = (read = answerOf(), width = maxDisplayWidth, at = now) => usageLines(read, width, at).map(({ text }) => text);

const expectedHistory = z.object({ n: z.number(), low: z.number(), high: z.number(), now: z.number(), mark: z.number() })
  .or(z.object({ n: z.literal(0) })).nullable();
const fixture = z.object({
  cells: z.number(),
  cases: z.array(z.object({
    name: z.string(),
    data: z.object({ rolling: z.object({ d7: z.object({}).passthrough(), d30: z.object({}).passthrough() }) }).passthrough(),
    expect: z.object({ d7_in: expectedHistory, d7_out: expectedHistory, d30_in: expectedHistory, d30_out: expectedHistory }),
  })),
}).parse(JSON.parse(readFileSync(new URL('../fixtures/highlights-days.json', import.meta.url), 'utf8')));
const historyAnswer = ({ data: sample }: (typeof fixture.cases)[number], patch: Record<string, unknown> = {}) => answerOf({
  ...sample,
  rolling: { d7: { ...d7, ...sample.rolling.d7 }, d30: { ...d30, ...sample.rolling.d30 } },
  ...patch,
});
const shortSample = fixture.cases.find(({ name }) => name === 'short_history_43_days');
const longSample = fixture.cases.find(({ name }) => name === 'cap_long_history');
if (shortSample === undefined || longSample === undefined) throw new Error('A required history fixture case is absent.');

const modelRows = (count: number, others: readonly [string, string]) => {
  const row = (id: string, seven: string, thirty: string) => `${id.padEnd(7)}  ${seven.padEnd(5)}  ${thirty}`;
  return [
    row('Model', '7d', '30d'),
    ...['1k', '950', '900', '850', '800', '750', '700', '650', '600', '550'].slice(0, count)
      .map((total, i) => row(`model-${i + 1}`, total, total)),
    row('Others', ...others),
    row('Total', '30k', '60k'),
    'Claude cache 7d: 75%',
    'Codex cache 7d: 50%',
  ];
};

describe('highlight history', () => {
  it.each(fixture.cases)('matches every highlight in $name', (sample) => {
    const statsOf = (history: UsageHighlightHistory) => {
      if (history === null || !('low' in history)) return history;
      const { markAt, ...stats } = history;
      return { ...stats, mark: markAt(fixture.cells) };
    };
    const read = historyAnswer(sample);
    const seven = usageHistoryOf(read, 'd7');
    const thirty = usageHistoryOf(read, 'd30');
    expect({ d7_in: statsOf(seven.in), d7_out: statsOf(seven.out), d30_in: statsOf(thirty.in), d30_out: statsOf(thirty.out) }).toEqual(sample.expect);
  });

  it.each([40, 100, 120])('shows the current window at the high end of its range at width %s', (width) => {
    const lines = linesOf(historyAnswer(shortSample), width);
    expect(lines).toContainEqual(expect.stringContaining('needs full 30d'));
    expect(lines.join('\n')).toMatch(/9\.7M ░+┃ 11\.6M/);
    expect(lines.join('\n')).toMatch(/93\.1k ░+┃░+ 103\.9k/);
  });

  it('shows all long history in two groups, five model rows and the cache rates at width 40', () => {
    expect(linesOf(historyAnswer(longSample), 40)).toEqual([
      'counted 12:00 UTC',
      'Claude 7d [####......] 42% 1h burn ?',
      '  5h 25% 1h',
      'Codex 7d [########..] 81% 1h burn ?',
      '  5h 25% 1h',
      'no limit data: Cursor, Kimi',
      '7d in 11.6M        |  7d out 101.7k',
      '7.3M ░░░░░┃ 11.6M     93.1k ░░┃░ 109.8k',
      '30d in 47M         |  30d out 424.1k',
      '36.3M ░░░┃░ 52.6M     424.1k ┃░░ 445.7k',
      'Model    7d     30d',
      'model-1  1k     1k',
      'model-2  950    950',
      'model-3  900    900',
      'model-4  850    850',
      'model-5  800    800',
      'Others   11.7M  47.4M',
      'Total    11.7M  47.4M',
      'Claude cache 7d: 75%',
      'Codex cache 7d: 50%',
    ]);
  });

  it('shows the complete long history and nine model rows at width 100', () => {
    const lines = linesOf(historyAnswer(longSample), 100);
    expect(lines).toHaveLength(20);
    expect(lines.filter((line) => line.startsWith('model-'))).toHaveLength(9);
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "counted 12:00 UTC
      Claude 7d [####......] 42% 1h burn ? | 5h 25% 1h
      Codex 7d [########..] 81% 1h burn ? | 5h 25% 1h
      no limit data: Cursor, Kimi
      7d in 11.6M            |  7d out 101.7k          |  30d in 47M             |  30d out 424.1k
      7.3M ░░░░░░░░░┃ 11.6M     93.1k ░░░░┃░░░ 109.8k     36.3M ░░░░░┃░░░ 52.6M     424.1k ┃░░░░░░ 445.7k
      Model    7d     30d
      model-1  1k     1k
      model-2  950    950
      model-3  900    900
      model-4  850    850
      model-5  800    800
      model-6  750    750
      model-7  700    700
      model-8  650    650
      model-9  600    600
      Others   11.7M  47.4M
      Total    11.7M  47.4M
      Claude cache 7d: 75%
      Codex cache 7d: 50%"
    `);
  });

  it('shows the complete long history and nine model rows at width 120', () => {
    const lines = linesOf(historyAnswer(longSample), 120);
    expect(lines).toHaveLength(20);
    expect(lines.filter((line) => line.startsWith('model-'))).toHaveLength(9);
    expect(lines.slice(4, 6)).toMatchInlineSnapshot(`
      [
        "7d in 11.6M            |  7d out 101.7k            |  30d in 47M              |  30d out 424.1k",
        "7.3M ░░░░░░░░░┃ 11.6M     93.1k ░░░░░┃░░░░ 109.8k     36.3M ░░░░░░┃░░░ 52.6M     424.1k ┃░░░░░░░░░ 445.7k",
      ]
    `);
    expect(lines.find((line) => line.startsWith('Others'))).toMatch(/^Others\s+11\.7M\s+47\.4M$/);
  });

  it('gives each bar as many cells as fit at width 40', () => {
    const lines = linesOf(historyAnswer(shortSample), 40);
    const first = lines.findIndex((line) => line.startsWith('7d in '));
    expect(lines.slice(first, first + 4)).toEqual([
      '7d in 11.6M        |  7d out 101.7k',
      '9.7M ░░░░░┃ 11.6M     93.1k ░░┃░ 103.9k',
      '30d in 47M      |  30d out 424.1k',
      'needs full 30d     needs full 30d',
    ]);
  });

  it('stops at a missing day before a complete older window', () => {
    const days = Array.from({ length: 28 }, (_, i) => ({
      start: new Date(Date.UTC(2026, 0, i - 25)).toISOString().slice(0, 10),
      full: true, subs: { total: { in: 100, out: 2 } },
    }));
    const read = answerOf({ periods: { days: days.filter((_, i) => i !== 8) } });
    const history = usageHistoryOf(read, 'd7');
    expect(history.in).toMatchObject({ n: 1, low: 700, high: 24_000, now: 24_000 });
  });

  const largeDays = Array.from({ length: 60 }, (_, i) => ({
    start: new Date(Date.UTC(2026, 0, i - 57)).toISOString().slice(0, 10),
    full: true, subs: { total: { in: names.maxTokens, out: names.maxTokens } },
  }));

  // An incomplete current window stays out of the range, so both ends are wide.
  const wideEnds = { rolling: { d7: { ...d7, complete: false }, d30: { ...d30, complete: false } }, periods: { days: largeDays } };

  it('keeps the full range on a line when two boxes cannot fit', () => {
    const lines = linesOf(answerOf(wideEnds), 40);
    const first = lines.findIndex((line) => line.startsWith('30d in '));
    expect(lines.slice(first, first + 4)).toEqual([
      '30d in 48k+', '30000000B ░░░░░░░░░░ 30000000B',
      '30d out 12k+', '30000000B ░░░░░░░░░░ 30000000B',
    ]);
  });

  it('fits the largest meter totals and all four ranges at width 100', () => {
    const total = { in: names.maxTokens, out: names.maxTokens };
    const rolling = { d7: { ...d7, total }, d30: { ...d30, total } };
    const lines = linesOf(answerOf({ rolling, periods: { days: largeDays } }), 100);
    expect(lines.find((line) => line.startsWith('7d in '))).toMatch(/^7d in 1000000B +\| +7d out 1000000B +\| +30d in 1000000B +\| +30d out 1000000B$/);
    expect(lines.filter((line) => line.includes('░'))).toEqual([
      '1000000B ┃░░ 7000000B     1000000B ┃░░ 7000000B     1000000B ┃░ 30000000B     1000000B ┃░ 30000000B',
    ]);
  });

  it('uses two groups if the four boxes exceed width 100', () => {
    const read = answerOf(wideEnds);
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.periods).not.toBeNull();
    if (read.periods === null) return;
    // Use longer labels than the meter permits to exercise the fallback.
    const total = { in: 10 * names.maxTokens, out: 10 * names.maxTokens };
    const days = read.periods.days.map((row) => ({ ...row, subs: { total } }));
    const lines = linesOf({ ...read, periods: { days } }, 100);
    expect(lines.filter((line) => line.includes('░'))).toEqual([
      '70000000B ░░░░░░░░░░ 70000000B     70000000B ░░░░░░░░░░ 70000000B',
      '300000000B ░░░░░░░░░░ 300000000B     300000000B ░░░░░░░░░░ 300000000B',
    ]);
  });

  it.each([
    { providers: 4, bars: 4 },
    { providers: 5, bars: 4 },
    { providers: 6, bars: 2 },
    { providers: 7, bars: 0 },
  ])('keeps all current values within the cap with $providers limits', ({ providers, bars }) => {
    const limits = Object.keys(names.providerLabels).slice(0, providers).map((id) => ({ ...data.limits[0], id }));
    const read = answerOf({ ...wideEnds, limits });
    const lines = linesOf(read, 40, stale);
    expect(lines).toHaveLength(20);
    expect(lines.filter((line) => line.includes(' 5h '))).toHaveLength(providers);
    expect(lines.filter((line) => /^(7d|30d) (in|out) /.test(line))).toEqual([
      '7d in 24k+', '7d out 6k+', '30d in 48k+', '30d out 12k+',
    ]);
    expect(lines.filter((line) => line.includes('░'))).toHaveLength(bars);
  });

  it('keeps every current total within the cap with stale data, count progress and seven limits', () => {
    const collect = { ...data.collect, state: 'counting', progress_pct: 50 };
    const limits = Object.keys(names.providerLabels).map((id) => ({ ...data.limits[0], id }));
    const lines = linesOf(historyAnswer(longSample, { collect, limits }), 40, stale);
    expect(lines).toHaveLength(20);
    expect(lines.slice(0, 3)).toEqual(['counted 12:00 UTC', 'data 16 min old', 'counting, 50% done']);
    expect(lines.filter((line) => line.includes(' 5h '))).toHaveLength(7);
    expect(lines.slice(-3)).toEqual(['7d in ?  |  7d out ?', '?           ?', '30d in ?  |  30d out ?']);
  });

  it('shows unknown history for both windows when rolling is null', () => {
    const rolling_error = 'store_corrupt';
    expect(usageHistoryOf(historyAnswer(longSample, { rolling_error }), 'd30').in).toMatchObject({ n: 6 });
    const read = historyAnswer(longSample, { rolling: null, rolling_error });
    expect(usageHistoryOf(read, 'd7')).toEqual({ in: null, out: null });
    expect(usageHistoryOf(read, 'd30')).toEqual({ in: null, out: null });
    expect(linesOf(read)[5]?.trim().split(/\s+/)).toEqual(['?', '?', '?', '?']);
  });

  it.each([
    ['absent', undefined], ['invalid', '2026-11-31'],
  ])('shows unknown 7d history but keeps 30d history when only the 7d end is %s', (_name, end) => {
    const { rolling } = longSample.data;
    const read = historyAnswer(longSample, { rolling: {
      d7: { ...d7, ...rolling.d7, end }, d30: { ...d30, ...rolling.d30 },
    } });
    expect(usageHistoryOf(read, 'd7')).toEqual({ in: null, out: null });
    expect(usageHistoryOf(read, 'd30').in).toMatchObject({ n: 6 });
    const words = linesOf(read)[5]?.trim().split(/\s+/) ?? [];
    expect([...words.slice(0, 3), words[4], words[5], words[7]]).toEqual(['?', '?', '36.3M', '52.6M', '424.1k', '445.7k']);
    expect([words[3], words[6]]).toEqual([expect.stringMatching(/^░+┃░+$/), expect.stringMatching(/^┃░+$/)]);
  });

  it('shows unknown history while the meter counts', () => {
    const collect = { ...data.collect, state: 'counting', progress_pct: 50 };
    const lines = linesOf(historyAnswer(shortSample, { collect }));
    const first = lines.findIndex((line) => line.startsWith('7d in '));
    expect(lines[first + 1]?.trim().split(/\s+/)).toEqual(['?', '?', '?', '?']);
  });

  it.each([
    ['unknown', { total: null }, /7d in \?/], ['incomplete', { complete: false }, /7d in 11\.6M\+/],
  ])('keeps the range of the earlier windows, with no mark, when the current total is %s', (_name, patch, title) => {
    const rolling = { d7: { ...d7, ...shortSample.data.rolling.d7, ...patch }, d30: { ...d30, ...shortSample.data.rolling.d30 } };
    const text = linesOf(historyAnswer(shortSample, { rolling })).join('\n');
    expect(text).toMatch(title);
    expect(text).toMatch(/9\.7M ░+ 11\.2M/);
    expect(text).not.toContain('┃');
  });

  it.each([
    ['below', 5_000_000, { low: 5_000_000, high: 11_436_545 }, 0],
    ['in the middle of', 9_380_561, { low: 7_324_576, high: 11_436_545 }, 5],
    ['above', 21_000_000, { low: 7_324_576, high: 21_000_000 }, 9],
  ])('marks a current total %s the earlier windows', (_name, now, ends, mark) => {
    const { rolling } = longSample.data;
    const total = { in: now, out: 1 };
    const read = historyAnswer(longSample, { rolling: { d7: { ...d7, ...rolling.d7, total }, d30: { ...d30, ...rolling.d30 } } });
    const history = usageHistoryOf(read, 'd7').in;
    if (history === null || !('low' in history)) throw new Error('7d in history is missing');
    expect(history).toMatchObject({ n: 12, now, ...ends });
    expect(history.markAt(10)).toBe(mark);
  });
});

describe('the usage panel', () => {
  it.each([100, 120])('shows the full-width panel at width %s', (width) => {
    expect(linesOf(answerOf(), width, stale)).toEqual([
      'counted 12:00 UTC · data 16 min old',
      'Claude 7d [####......] 42% 44m burn ? | 5h 25% 44m',
      'Codex 7d [########..] 81% 44m burn ? | 5h 25% 44m',
      'no limit data: Cursor, Kimi',
      '7d in 24k  |  7d out 6k  |  30d in 48k  |  30d out 12k',
      '?             ?             ?              ?',
      ...modelRows(9, ['22.8k', '52.8k']),
    ]);
  });

  it('fits the complete limit and highlight values at width 40', () => {
    const lines = linesOf(answerOf({ limits: [...data.limits].reverse() }), 40, stale);
    expect(lines).toEqual([
      'counted 12:00 UTC',
      'data 16 min old',
      'Claude 7d [####......] 42% 44m burn ?',
      '  5h 25% 44m',
      'Codex 7d [########..] 81% 44m burn ?',
      '  5h 25% 44m',
      'no limit data: Cursor, Kimi',
      '7d in 24k  |  7d out 6k',
      '?             ?',
      '30d in 48k  |  30d out 12k',
      '?              ?',
      ...modelRows(4, ['26.3k', '56.3k']),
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
    expect(linesOf(read)).toContain('Claude 7d [####......] 42% 1h burn ? | 5h 25% 1h');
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
    expect(linesOf(answerOf({ limits }))).toContain('Claude 7d [####......] 42% reset burn ?');
  });

  it('joins by full id, cuts long ids, and keeps each unknown model apart', () => {
    const model = 'abcdefghijklmnopqrstuvwxyz';
    const rows = (values: readonly [string, number][]) => values.map(([model, value]) => ({ model, in: value, out: 0 }));
    const rolling = {
      d7: { ...d7, models: rows([[model, 190], ['bad\nid', 700], ['last', 990]]), models_other: { count: 0 } },
      d30: { ...d30, models: rows([['bad\tid', 300], ['older', 400], [model, 800], ['last', 900]]), models_other: { count: 0 } },
    };
    const lines = linesOf(answerOf({ rolling }));
    const modelHeader = lines.findIndex((line) => line.startsWith('Model '));
    expect(lines.slice(modelHeader + 1, modelHeader + 6).map((line) => line.trim().split(/\s+/))).toEqual([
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
    expect(shown).toEqual(['model-1', 'model-2', 'model-3', 'model-4', 'model-5']);
    expect(lines.find((line) => line.startsWith('Others'))).toMatch(/^Others\s+25\.5k\s+55\.5k$/);
    expect(lines).toContain('Codex cache 7d: 50%');
  });

  it('sorts by 7d input plus output and keeps meter order for ties', () => {
    const models = d7.models.map((row) => row.model === 'model-1' ? { ...row, out: 0 } : row);
    const lines = linesOf(withD7({ models }));
    const shown = lines.filter((line) => line.startsWith('model-')).map((line) => line.split(/\s+/)[0]);
    expect(shown.slice(0, 3)).toEqual(['model-2', 'model-1', 'model-3']);
  });

  it('shows no others row when each model has a row', () => {
    const rolling = {
      d7: { ...d7, models: [{ model: 'recent', in: 100, out: 0 }], models_other: { count: 0 } },
      // The one other 30d model is the model of the 7d list.
      d30: { ...d30, models: d7.models.slice(0, 3), models_other: { count: 1 } },
    };
    const lines = linesOf(answerOf({ rolling }));
    expect(lines.find((line) => line.startsWith('recent'))).toMatch(/^recent\s+100\s+\?$/);
    expect(lines.filter((line) => line.startsWith('model-'))).toHaveLength(3);
    expect(lines.some((line) => line.startsWith('Others'))).toBe(false);
  });

  it('puts the total less the shown models in the others row, also for use only in the 30d window', () => {
    const rows = (values: readonly number[]) => values.map((value, i) => ({ model: `m-${i}`, in: value, out: 0 }));
    const rolling = {
      d7: { ...d7, complete: false, total: { in: 900, out: 100 }, models: rows([500, 300]), models_other: { count: 2 } },
      d30: { ...d30, total: { in: 5000, out: 1000 }, models: rows([1500, 500]), models_other: { count: 3 } },
    };
    const lines = linesOf(answerOf({ rolling }));
    const header = lines.findIndex((line) => line.startsWith('Model '));
    expect(lines.slice(header + 1, header + 5).map((line) => line.split(/\s+/))).toEqual([
      ['m-0', '500+', '1.5k'], ['m-1', '300+', '500'], ['Others', '200+', '4k'], ['Total', '1k+', '6k'],
    ]);
  });

  it('keeps limits and highlights when no model or cache rows fit', () => {
    const limits = Object.keys(names.providerLabels).map((id) => ({ ...data.limits[0], id }));
    const lines = linesOf(answerOf({ limits }), 40, stale);
    expect(lines).toHaveLength(20);
    expect(lines.filter((line) => line.includes(' 5h '))).toHaveLength(7);
    expect(lines.filter((line) => line.includes(' 7d ['))).toHaveLength(7);
    expect(lines.slice(-4)).toEqual([
      '7d in 24k  |  7d out 6k', '?             ?', '30d in 48k  |  30d out 12k', '?              ?',
    ]);
  });

  it('fits full highlights, reset values and percentages at the numeric bounds', () => {
    const time = 8_640_000_011_040_000;
    const total = { in: 1e15, out: 1e15 };
    const limits = [{ id: 'proxy_other', has_limit: true, five_hour: { pct: 1e6, at: time, resets_at: time }, seven_day: { pct: 1e6, at: time, resets_at: time } }];
    const read = answerOf({ collect: { ...data.collect, at: time }, rolling: { d7: { ...d7, total }, d30: { ...d30, total } }, limits });
    const lines = linesOf(read, 40);
    expect(lines).toContain('counted 03:04 UTC');
    expect(lines).toContain('7d in 1000000B  |  7d out 1000000B');
    expect(lines).toContain('Other proxy 7d [##########] 1000000%');
    expect(lines).toContain('  99979544d15h');
    expect(lines).toContain('  burn ? | 5h 1000000% 99979544d15h');
    expect(lines.find((line) => line.startsWith('Total'))).toMatch(/^Total\s+2000000B\s+2000000B$/);
    expect(lines.every((line) => line.length <= 40)).toBe(true);
  });

  it('keeps whole forecasts and current totals inside a 40-column board box at the numeric bounds', () => {
    const quota = { pct: names.maxPct, at: data.collect.at, resets_at: Number.MAX_SAFE_INTEGER };
    const seven_day = { burn_pct_per_h: names.maxBurnPctPerHour, runs_out_at: quota.resets_at, at: quota.at };
    const limits = Object.keys(names.providerLabels).map((id) => ({
      id, has_limit: true, five_hour: quota, seven_day: quota, forecast: { five_hour: null, seven_day },
    }));
    const lines = linesOf(answerOf({ limits }), 36);
    expect(lines).toHaveLength(names.lineCap);
    expect(lines).toContain('Claude 7d [##########] 1000000%');
    expect(lines).toContain('Codex 7d [##########] 1000000%');
    expect(lines.filter((line) => /burn 1000000%\/h, \d+d(?:\d+h)? left$/.test(line))).toHaveLength(4);
    expect(lines).toContain('3 more limits');
    expect(lines.slice(-2)).toEqual(['7d in 24k  |  7d out 6k', '30d in 48k  |  30d out 12k']);
    expect(lines.every((line) => line.length <= 36)).toBe(true);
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

describe('the Devin line', () => {
  const line = 'Devin 30d prompts: 12 (gives no percent)';
  const withDevin = (row: unknown = devinLimit()) => answerOf({ limits: [...data.limits, row] });

  it.each([40, 100, 120])('shows the 30d prompts after the limits at width %s', (width) => {
    const lines = linesOf(withDevin(), width);
    expect(lines.filter((text) => text.includes('Devin'))).toEqual([line]);
    expect(lines.indexOf(line)).toBe(lines.indexOf('no limit data: Cursor, Kimi') - 1);
  });

  it('puts the reason on its own line inside a 40-column board box', () => {
    const lines = linesOf(withDevin(), 36);
    const first = lines.indexOf('Devin 30d prompts: 12');
    expect(first).toBeGreaterThan(0);
    expect(lines[first + 1]).toBe('  (gives no percent)');
  });

  it('fits the largest count inside a 40-column board box', () => {
    const lines = linesOf(withDevin(devinLimit({ prompts: Number.MAX_SAFE_INTEGER })), 36);
    expect(lines).toContain('Devin 30d prompts: 9007199254740991');
    expect(lines.every((text) => text.length <= 36)).toBe(true);
  });

  it.each([
    ['no data yet', 'no earlier record', {}],
    ['no data yet', 'bad record times', { last_limit: { at: 'bad' }, last_uncounted_at: -1 }],
    ['no data now', 'an earlier limit', { last_limit: { at: data.collect.at, retry_at: null } }],
    ['no data now', 'an earlier prompt with no full count', { last_uncounted_at: data.collect.at }],
  ])('shows %s when the row has no use and %s', (words, _name, patch) => {
    const none = `Devin ${words} (gives no percent)`;
    const read = withDevin(devinLimit({}, { use_d30: null, ...patch }));
    expect(linesOf(read)).toContain(none);
    expect(linesOf(read, 36)).toContain(none);
  });

  it.each([data.collect.at + 3_600_000, data.collect.at - 60_000, null])('does not change the line for a last limit with retry time %s', (retry_at) => {
    const row = devinLimit({}, { last_limit: { at: data.collect.at - 120_000, retry_at } });
    expect(linesOf(withDevin(row))).toEqual(linesOf(withDevin()));
  });

  it('shows the usual panel when the Devin count is bad', () => {
    expect(linesOf(withDevin(devinLimit({ prompts: -1 })))).toEqual(linesOf());
  });

  it.each([40, 120])('changes no other line at width %s when the rolling windows hold a Devin row', (width) => {
    const providers = [...d7.providers, devinRolling];
    const rolling = { ...data.rolling, d7: { ...d7, providers }, d30: { ...d30, providers } };
    expect(linesOf(answerOf({ rolling }), width)).toEqual(linesOf(answerOf(), width));
  });

  it('does not displace a real limit', () => {
    const limits = [...Object.keys(names.providerLabels).map((id) => ({ ...data.limits[0], id })), devinLimit()];
    const lines = linesOf(answerOf({ limits }), 40);
    expect(lines).toHaveLength(names.lineCap);
    expect(lines.filter((text) => text.includes(' 5h '))).toHaveLength(7);
    expect(lines).toContain(line);
    expect(lines.filter((text) => /^(7d|30d) (in|out) /.test(text))).toEqual(['7d in 24k  |  7d out 6k', '30d in 48k  |  30d out 12k']);
  });

  it('gives the checked count in the facts and keeps the row out of the percent limits', () => {
    expect(usageFactsOf(withDevin())).toMatchObject({
      limits: [{ id: 'claude' }, { id: 'codex' }], noLimit: ['cursor', 'kimi'], noPercent: [{ id: 'devin', prompts30d: 12 }], skippedProviders: 0,
    });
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
    expect(linesOf(answerOf({ limits }))[1]).toContain(` | 5h ${text} `);
  });

  it('sets the text renderer width for the status command', async () => {
    const call = usageCallOf();
    if (!call.ok) return expect(call.ok).toBe(true);
    const deps = createFakeDeps({ now, run: () => ok(tokenmeterRun()) });
    expect(await runUsage(deps, call.value)).toMatchObject({ ok: true, value: { width: maxDisplayWidth, failed: false } });
  });
});
