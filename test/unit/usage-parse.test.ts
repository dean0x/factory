import { describe, expect, it, vi } from 'vitest';
import { exitCodeFor, failure } from '../../src/cli/errors.js';
import { GROUP_OUTPUT_TOO_LARGE, GROUP_STOP_SIGNAL } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { parseUsageAnswer, readUsage, usageCallOf, usageIsFresh, type UsageSourceQueueRow } from '../../src/workers/usage.js';
import { createFakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import {
  currentTokenmeterAnswer, currentTokenmeterRun, devinLimit, devinRolling, forecastRow, sourceQueueRow, tokenmeterAnswer, tokenmeterError, tokenmeterRun,
} from '../helpers/tokenmeter-fake.js';

const { data } = tokenmeterAnswer;
const { d7 } = data.rolling;
const day = { start: '2025-12-31', full: true, subs: { total: { raw: {}, in: 100, out: 2 } }, models: 'unused models' };
const nextDay = { ...day, start: '2026-01-01' };
const validHistory = { periods: { days: [day, nextDay] }, periods_error: null };
const checkedDay = ({ start, full }: typeof day) => ({ start, full, subs: { total: { in: 100, out: 2 } } });
const patchData = (patch: Record<string, unknown>) => tokenmeterRun((answer) => ({ ...answer, data: { ...data, ...patch } }));
const patchD7 = (patch: Record<string, unknown>) => patchData({ rolling: { ...data.rolling, d7: { ...d7, ...patch } } });
const bad = { state: 'bad_answer', reason: 'bad_answer', line: 'No usable answer from tokenmeter.' };
const old = { state: 'too_old', reason: 'too_old', line: 'Use tokenmeter 0.7.0 or newer.' };
const notInstalled = { state: 'not_installed', reason: 'not_installed', line: 'Tokenmeter is not installed or cannot start. Check the program path.' };
const notCollected = { state: 'not_collected', reason: 'not_collected', line: 'No usage data. Run factory usage refresh.' };

const knownErrors = [
  ['node_too_old', 'Use Node 22 or newer for tokenmeter.'],
  ['usage_error', 'Tokenmeter refused the call. Check the usage options.'],
  ['internal_error', 'Tokenmeter could not read usage. Check tokenmeter status.'],
  ['not_installed', notInstalled.line],
  ['not_collected', notCollected.line],
  ['store_corrupt', 'Tokenmeter could not read its store. Check the usage data.'],
  ['store_newer', 'The usage store needs a newer tokenmeter. Update tokenmeter.'],
  ['store_too_large', 'The tokenmeter store is too large. Check the usage data.'],
  ['data_dir_unsafe', 'Tokenmeter refused the data folder. Check the usage data path.'],
  ['root_missing', 'Tokenmeter could not find its source folder. Check tokenmeter setup.'],
  ['lock_held', 'Tokenmeter is busy. Try again after collect ends.'],
] as const;

const tool = '/Users/example/Local Tools/tokenmeter';
const folder = '/Users/example/usage data; test';

const depsWithTool = (run: RunHandler = () => ok(tokenmeterRun())) => {
  const deps = createFakeDeps({ run });
  deps.seed(tool, '');
  deps.modes.set(tool, 0o755);
  return deps;
};

const read = async (deps: ReturnType<typeof createFakeDeps>, program?: string, dataDir?: string) => {
  const call = usageCallOf(program, dataDir);
  expect(call.ok).toBe(true);
  return call.ok ? readUsage(deps, call.value) : undefined;
};

describe('the tokenmeter answer', () => {
  it('keeps only the checked values from the status answer', () => {
    expect(parseUsageAnswer(tokenmeterRun())).toEqual({
      state: 'ok', collect: data.collect, rollingError: null, periods: null,
      estimates: null, sourceQueue: null,
      rollingEnds: { d7: { end: d7.end }, d30: { end: data.rolling.d30.end } },
      rolling: {
        d7: {
          complete: true, total: { in: 24_000, out: 6_000 },
          providers: d7.providers, models: d7.models, models_other: { count: 3 },
          skippedModels: 0, skippedProviders: 0,
        },
        d30: {
          complete: true, total: { in: 48_000, out: 12_000 },
          providers: d7.providers, models: data.rolling.d30.models, models_other: { count: 3 },
          skippedModels: 0, skippedProviders: 0,
        },
      },
      limits: {
        rows: data.limits.map((row) => {
          if (!row.has_limit) return { id: row.id, has_limit: false };
          return {
            id: row.id, has_limit: true,
            five_hour: { pct: row.five_hour?.pct, at: row.five_hour?.at, resets_at: row.five_hour?.resets_at },
            seven_day: { pct: row.seven_day?.pct, at: row.seven_day?.at, resets_at: row.seven_day?.resets_at },
            forecast: { five_hour: null, seven_day: null },
          };
        }),
        noPercent: [], skippedProviders: 0,
      },
    });
  });

  const datedDays = Array.from({ length: 212 }, (_, i) => ({
    ...day, start: new Date(Date.UTC(2026, 0, i - 208)).toISOString().slice(0, 10),
  }));
  const [oldest, ...recentDays] = datedDays;
  const currentDays = recentDays.slice(0, 210);

  it.each([
    ['valid rows', datedDays.slice(0, 211)],
    ['an invalid oldest row', [{ ...oldest, full: 'true' }, ...currentDays]],
    ['a row after the rolling end', datedDays],
  ])('keeps only the 210 days through the rolling end with %s', (_name, days) => {
    const parsed = parseUsageAnswer(patchData({ periods: { days, weeks: 'unused weeks' } }));
    expect(parsed.state).toBe('ok');
    if (parsed.state === 'ok') expect(parsed.periods).toEqual({ days: currentDays.map(checkedDay) });
  });

  it.each([
    ['valid rows', {}, { days: [day, nextDay].map(checkedDay) }],
    ['a missing key', { periods: undefined }, null],
    ['a null value', { periods: null }, null],
    ['a bad date', { periods: { days: [{ ...day, start: '2025-12-32' }, nextDay] } }, null],
    ['a bad total', { periods: { days: [{ ...day, subs: { total: { ...day.subs.total, out: -1 } } }, nextDay] } }, null],
    ['a bad full flag', { periods: { days: [{ ...day, full: 'true' }, nextDay] } }, null],
    ['days out of order', { periods: { days: [nextDay, day] } }, null],
    ['a repeated day', { periods: { days: [day, { ...nextDay, start: day.start }] } }, null],
    ['a history error', { periods_error: 'store_corrupt' }, null],
  ])('checks history and keeps rolling values with %s', (_name, patch, expected) => {
    const run = patchData({ ...validHistory, ...patch });
    const parsed = parseUsageAnswer(run);
    expect(parsed).toMatchObject({ state: 'ok', rolling: { d7: { total: { in: 24_000, out: 6_000 } } } });
    if (parsed.state === 'ok') expect(parsed.periods).toEqual(expected);
  });

  it.each(knownErrors)('uses fixed text for the %s error', (code, line) => {
    const run = tokenmeterRun(() => ({ ...tokenmeterError, error: { ...tokenmeterError.error, code } }), 1);
    expect(parseUsageAnswer(run)).toEqual({ state: code, reason: code, line });
  });

  it('accepts a known error with exit 2', () => {
    expect(parseUsageAnswer(tokenmeterRun(() => tokenmeterError, 2))).toEqual(notCollected);
  });

  it.each([
    ['a different schema', tokenmeterRun((answer) => ({ ...answer, schema: 'tokenmeter.v2' }))],
    ['a non-boolean ok', tokenmeterRun((answer) => ({ ...answer, ok: 'true' }))],
    ['a success with exit 1', tokenmeterRun(undefined, 1)],
    ['an error with exit 0', tokenmeterRun(() => tokenmeterError)],
    ['an error with exit 127', tokenmeterRun(() => tokenmeterError, 127)],
    ['an unknown code', tokenmeterRun(() => ({ ...tokenmeterError, error: { ...tokenmeterError.error, code: 'toString' } }), 1)],
    ['bad collect data', patchData({ collect: { ...data.collect, state: 'unknown' } })],
    ['an unsafe collect time', patchData({ collect: { ...data.collect, at: Number.MAX_SAFE_INTEGER + 1 } })],
    ['non-JSON output', { ...tokenmeterRun(), stdout: 'not JSON' }],
    ['empty output', { ...tokenmeterRun(), stdout: '' }],
    ['cut output', { ...tokenmeterRun(), stdout: tokenmeterRun().stdout.slice(0, -1) }],
  ])('refuses %s', (_name, run) => {
    expect(parseUsageAnswer(run)).toEqual(bad);
  });

  it('gives the exit code when the program exits 127 without an envelope', () => {
    const run = { ...tokenmeterRun(undefined, 127), stdout: '' };
    expect(parseUsageAnswer(run)).toEqual({ state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter (exit 127).' });
  });

  it.each(['rolling', 'limits'] as const)('asks for an update when %s is absent', (key) => {
    expect(parseUsageAnswer(patchData({ [key]: undefined }))).toEqual(old);
  });

  it.each(['store_corrupt', 'store_newer', 'store_too_large'])('keeps limits with no rolling data and a %s reason', (code) => {
    const run = patchData({ rolling: null, rolling_error: code });
    expect(parseUsageAnswer(run)).toMatchObject({ state: 'ok', rolling: null, rollingError: code, limits: { rows: expect.any(Array) } });
  });

  it('refuses an unknown reason for absent rolling data', () => {
    const valid = patchData({ rolling: null, rolling_error: 'store_corrupt' });
    expect(parseUsageAnswer({ ...valid, stdout: valid.stdout.replace('store_corrupt', 'unknown') })).toEqual(bad);
  });

  it.each(['', 'éclair', 'model\n', 'model\u001b', 'A'.repeat(65)])('substitutes and counts a bad model id %j', (model) => {
    const models = d7.models.map((row, i) => i === 0 ? { ...row, model } : row);
    expect(parseUsageAnswer(patchD7({ models }))).toMatchObject({
      state: 'ok', rolling: { d7: { models: [{ ...d7.models[0], model: '?' }, ...d7.models.slice(1)], skippedModels: 1 } },
    });
  });

  it('skips and counts unknown provider ids without retaining their text', () => {
    const providers = d7.providers.map((row) => row.id === 'cursor' ? { ...row, id: 'unused provider' } : row);
    const limits = data.limits.map((row) => row.id === 'cursor' ? { ...row, id: 'unused provider' } : row);
    const rolling = { ...data.rolling, d7: { ...d7, providers } };
    expect(parseUsageAnswer(patchData({ rolling }))).toMatchObject({
      state: 'ok', rolling: { d7: { providers: providers.filter((row) => row.id !== 'unused provider'), skippedProviders: 1 } },
    });
    expect(parseUsageAnswer(patchData({ limits }))).toMatchObject({
      state: 'ok', limits: { rows: [expect.any(Object), expect.any(Object), { id: 'kimi', has_limit: false }], skippedProviders: 1 },
    });
  });

  const maxInput = patchD7({ total: { ...d7.total, in: 1e15 } });
  it.each([
    ['more than 16 models', patchD7({ models: [...d7.models, { model: 'extra', in: 1, out: 1 }] })],
    ['more than 8 providers', patchD7({ providers: [...d7.providers, ...['gemini', 'together', 'proxy_other', 'extra', 'extra-2'].map((id) => ({ ...d7.providers[0], id }))] })],
    ['a duplicate model', patchD7({ models: d7.models.map((row, i) => i === 0 ? { ...row, model: 'model-2' } : row) })],
    ['a duplicate provider', patchD7({ providers: d7.providers.map((row) => row.id === 'cursor' ? { ...row, id: 'kimi' } : row) })],
    ['too many tokens', patchD7({ total: { ...d7.total, in: 1e15 + 1 } })],
    ['negative tokens', patchD7({ total: { ...d7.total, in: -1 } })],
    ['non-finite tokens', { ...maxInput, stdout: maxInput.stdout.replace('1000000000000000', '1e999') }],
    ['a hit rate over one', patchD7({ providers: d7.providers.map((row) => row.id === 'claude' ? { ...row, cache_hit_rate: 1.1 } : row) })],
  ])('keeps limits but no rolling values with %s', (_name, run) => {
    expect(parseUsageAnswer(run)).toMatchObject({ state: 'ok', rolling: null, rollingError: null, limits: { rows: expect.any(Array) } });
  });

  const patchLimit = (patch: Record<string, unknown>) => patchData({ limits: data.limits.map((row) => row.id === 'claude' ? { ...row, ...patch } : row) });
  it.each([
    ['more than 8 limits', patchData({ limits: [...data.limits, ...['gemini', 'together', 'proxy_other', 'extra', 'extra-2'].map((id) => ({ id, has_limit: false }))] })],
    ['a duplicate limit', patchLimit({ id: 'codex' })],
    ['a duplicate id on an unsupported row', patchData({ limits: [...data.limits, { id: 'claude', has_limit: true, windows: [] }] })],
    ['a duplicate Devin row', patchData({ limits: [...data.limits, devinLimit(), devinLimit({ prompts: -1 })] })],
    ['a duplicate unknown id', patchData({ limits: [...data.limits, { id: 'future' }, { id: 'future' }] })],
  ])('keeps rolling but no limits with %s', (_name, run) => {
    expect(parseUsageAnswer(run)).toMatchObject({ state: 'ok', rolling: { d7: { total: { in: 24_000, out: 6_000 } } }, limits: null });
  });
  it.each([
    ['percent over the bound', { five_hour: { ...data.limits[0]?.five_hour, pct: 1e6 + 1 } }],
    ['an unsafe reset time', { five_hour: { ...data.limits[0]?.five_hour, resets_at: Number.MAX_SAFE_INTEGER + 1 } }],
  ])('keeps the other limits when one row has %s', (_name, patch) => {
    expect(parseUsageAnswer(patchLimit(patch))).toMatchObject({
      state: 'ok', limits: { rows: [{ id: 'codex' }, { id: 'cursor' }, { id: 'kimi' }] },
    });
  });
});

describe('the Devin use', () => {
  const limitsOf = (row: unknown) => {
    const parsed = parseUsageAnswer(patchData({ limits: [...data.limits, row] }));
    return parsed.state === 'ok' ? parsed.limits : null;
  };
  const others = ['claude', 'codex', 'cursor', 'kimi'];

  it.each([
    ['no token count', devinLimit(), 12, false],
    ['token counts', devinLimit({ in: 33, out: 21, prompts_without_count: 2, estimated: true }), 12, false],
    ['zero prompts', devinLimit({ in: 0, out: 0, prompts: 0 }), 0, false],
    ['no use object', devinLimit({}, { use_d30: null }), null, false],
    ['a last limit', devinLimit({}, { last_limit: { at: data.collect.at, retry_at: null } }), 12, true],
    ['a prompt with no full count', devinLimit({}, { last_uncounted_at: data.collect.at }), 12, true],
  ])('keeps the 30d prompts with %s', (_name, row, prompts, usedBefore) => {
    const limits = limitsOf(row);
    expect(limits?.noPercent).toEqual([{ id: 'devin', prompts, usedBefore }]);
    expect(limits?.rows.map(({ id }) => id)).toEqual(others);
    expect(limits?.skippedProviders).toBe(0);
  });

  it.each([
    ['prompts that are text', { prompts: '12' }],
    ['negative prompts', { prompts: -1 }],
    ['text prompts with good token counts', { prompts: '12', in: 33, out: 21 }],
    ['prompts that are not whole', { prompts: 1.5 }],
    ['unsafe prompts', { prompts: Number.MAX_SAFE_INTEGER + 1 }],
    ['no prompts', { prompts: null }],
    ['in with no out', { in: 33 }],
    ['out with no in', { out: 21 }],
    ['in that is text', { in: '33', out: 21 }],
    ['a negative out', { in: 33, out: -1 }],
  ])('refuses only the Devin row with %s', (_name, use) => {
    const limits = limitsOf(devinLimit(use));
    expect(limits?.noPercent).toEqual([]);
    expect(limits?.rows.map(({ id }) => id)).toEqual(others);
  });

  it('refuses only the Devin row with an empty use object', () => {
    const limits = limitsOf(devinLimit({}, { use_d30: {} }));
    expect(limits).toMatchObject({ noPercent: [], rows: others.map((id) => ({ id })) });
  });

  it('keeps all eight providers of the meter', () => {
    const more = ['gemini', 'together', 'proxy_other'];
    const counted = [...d7.providers, ...more.map((id) => ({ id, in: 0, out: 0, cache_hit_rate: null }))];
    const window = { ...d7, providers: [...counted, devinRolling] };
    const parsed = parseUsageAnswer(patchData({
      rolling: { ...data.rolling, d7: window, d30: window },
      limits: [...data.limits, ...more.map((id) => ({ id, has_limit: false })), devinLimit()],
    }));
    expect(parsed).toMatchObject({
      state: 'ok', rolling: { d7: { providers: counted, skippedProviders: 0 }, d30: { providers: counted } },
      limits: { rows: [...others, ...more].map((id) => ({ id })), noPercent: [{ id: 'devin', prompts: 12 }] },
    });
  });

  it.each([
    ['no token count', {}], ['token counts', { in: 33, out: 21 }], ['a bad count', { in: -1, out: 'text', prompts: '12' }],
  ])('keeps the other rolling values next to a Devin row with %s', (_name, patch) => {
    const read = parseUsageAnswer(patchD7({ providers: [...d7.providers, { ...devinRolling, ...patch }] }));
    expect(read).toEqual(parseUsageAnswer(tokenmeterRun()));
  });

  it('refuses rolling values with a duplicate Devin row', () => {
    const read = parseUsageAnswer(patchD7({ providers: [...d7.providers, devinRolling, devinRolling] }));
    expect(read).toMatchObject({ state: 'ok', rolling: null, limits: { rows: expect.any(Array) } });
  });
});

const current = currentTokenmeterAnswer.data;
const [similar, wide, none] = current.estimates;
const patchCurrent = (patch: Record<string, unknown>) => currentTokenmeterRun((answer) => ({
  ...answer, data: { ...answer.data, ...patch },
}));

const checkedForecast = { burn_pct_per_h: forecastRow.burn_pct_per_h, runs_out_at: forecastRow.runs_out_at, at: forecastRow.at };

describe('the current meter answer', () => {
  it('skips a windows-only row and keeps the checked forecast for each legacy window', () => {
    const read = parseUsageAnswer(currentTokenmeterRun());
    expect(read).toMatchObject({ state: 'ok', limits: { rows: [
      { id: 'claude', forecast: { five_hour: null, seven_day: checkedForecast } },
      { id: 'codex', forecast: { five_hour: checkedForecast, seven_day: checkedForecast } },
      { id: 'kimi', has_limit: false },
    ] } });
    if (read.state === 'ok' && read.limits?.rows[0]?.has_limit) {
      expect(read.limits.rows[0].forecast.seven_day).toEqual(checkedForecast);
    }
  });

  it.each([
    ['burn over the bound', { burn_pct_per_h: 1e6 + 1 }],
    ['non-finite burn', { burn_pct_per_h: 1e6 + 2 }],
    ['unsafe forecast time', { at: Number.MAX_SAFE_INTEGER + 1 }],
    ['negative run-out time', { runs_out_at: -1 }],
  ])('keeps a valid forecast next to a forecast with %s', (_name, patch) => {
    const limits = current.limits.map((row) => row.id === 'claude' ? {
      ...row, forecast: { five_hour: { ...forecastRow, ...patch }, seven_day: forecastRow },
    } : row);
    const run = patchCurrent({ limits });
    const read = parseUsageAnswer({ ...run, stdout: run.stdout.replace('1000002', '1e999') });
    expect(read).toMatchObject({ state: 'ok', limits: { rows: [
      { id: 'claude', forecast: { five_hour: null, seven_day: checkedForecast } },
      { id: 'codex', forecast: { five_hour: checkedForecast } },
      { id: 'kimi' },
    ] } });
  });

  it('keeps a negative burn and null forecast times as facts', () => {
    const seven_day = { ...forecastRow, burn_pct_per_h: -2, at: null, runs_out_at: null };
    const limits = current.limits.map((row) => row.id === 'claude' ? { ...row, forecast: { five_hour: null, seven_day } } : row);
    expect(parseUsageAnswer(patchCurrent({ limits }))).toMatchObject({ state: 'ok', limits: { rows: [
      { id: 'claude', forecast: { seven_day: { burn_pct_per_h: -2, at: null, runs_out_at: null } } },
      { id: 'codex' }, { id: 'kimi' },
    ] } });
  });

  it.each([undefined, null, 'bad forecast'])('keeps both quotas when the forecast part is %j', (forecast) => {
    const limits = current.limits.map((row) => row.id === 'claude' ? { ...row, forecast } : row);
    expect(parseUsageAnswer(patchCurrent({ limits }))).toMatchObject({ state: 'ok', limits: { rows: [
      { id: 'claude', five_hour: { pct: 25 }, seven_day: { pct: 42 }, forecast: { five_hour: null, seven_day: null } },
      { id: 'codex', forecast: { seven_day: checkedForecast } }, { id: 'kimi' },
    ] } });
  });

  it('keeps only checked estimate facts for all three bases and uses exact keys', () => {
    const read = parseUsageAnswer(currentTokenmeterRun());
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.estimates).toEqual({ rawKeyCount: 3, byKey: new Map([
      [similar.key, { status: 'valid', estimate: { key: similar.key, subscription: 'claude', basis: 'similar', low_pct: 3, high_pct: 6 } }],
      [wide.key, { status: 'valid', estimate: { key: wide.key, subscription: 'codex', basis: 'wide', low_pct: 3, high_pct: null } }],
      [none.key, { status: 'valid', estimate: { key: none.key, subscription: 'claude', basis: 'none' } }],
    ]) });
    expect(read.estimates?.byKey.has('B-1')).toBe(false);
    expect(read.estimates?.byKey.has('constructor')).toBe(false);
  });

  it.each([
    ['an unknown subscription', { subscription: 'constructor' }],
    ['a reversed range', { low_pct: 7 }],
    ['an oversized percent', { high_pct: 1e6 + 1 }],
    ['an unknown basis', { basis: 'other' }],
  ])('marks a keyed row with %s invalid and keeps the other rows', (_name, patch) => {
    const read = parseUsageAnswer(patchCurrent({ estimates: [{ ...similar, ...patch }, wide, none] }));
    expect(read).toMatchObject({ state: 'ok', sourceQueue: expect.any(Map), limits: expect.any(Object) });
    if (read.state !== 'ok') return;
    expect(read.estimates?.rawKeyCount).toBe(3);
    expect(read.estimates?.byKey.get(similar.key)).toEqual({ status: 'invalid' });
    expect(read.estimates?.byKey.get(wide.key)?.status).toBe('valid');
  });

  it('marks a key duplicate even when one of its rows is malformed', () => {
    const read = parseUsageAnswer(patchCurrent({ estimates: [{ key: similar.key }, wide, similar] }));
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.estimates?.rawKeyCount).toBe(3);
    expect(read.estimates?.byKey.get(similar.key)).toEqual({ status: 'duplicate' });
  });

  it('counts string keys before it checks their form and never retains an invalid key', () => {
    const read = parseUsageAnswer(patchCurrent({ estimates: [{ ...similar, key: 'item\n' }, wide, null] }));
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.estimates?.rawKeyCount).toBe(2);
    expect([...read.estimates?.byKey.keys() ?? []]).toEqual([wide.key]);
  });

  it.each([500, 501])('applies the whole-list cap to %s estimate rows', (length) => {
    const estimates = Array.from({ length }, (_, i) => ({ ...similar, key: `item-${i}` }));
    const read = parseUsageAnswer(patchCurrent({ estimates }));
    expect(read).toMatchObject({ state: 'ok', sourceQueue: expect.any(Map), limits: expect.any(Object) });
    if (read.state !== 'ok') return;
    expect(read.estimates?.rawKeyCount ?? null).toBe(length === 500 ? 500 : null);
  });

  const { source, ...queue } = sourceQueueRow;
  const nullQueue = {
    count: 2, expected_pct: null, low_pct: null, high_pct: null,
    likely_low_pct: null, likely_high_pct: null, spent_pct: null,
  };
  it('keeps null totals in a source row and never uses the all-client queue', () => {
    const read = parseUsageAnswer(patchCurrent({ queue_by_source: [sourceQueueRow, { ...nullQueue, source: 'other' }] }));
    expect(read.state).toBe('ok');
    if (read.state === 'ok') expect(read.sourceQueue).toEqual(new Map<string, UsageSourceQueueRow>([
      [source, queue], ['other', nullQueue],
    ]));
  });

  it('keeps the valid source rows and range when another row or range is malformed', () => {
    const read = parseUsageAnswer(patchCurrent({ queue_by_source: [
      { ...sourceQueueRow, source: 'bad', count: -1 },
      { ...sourceQueueRow, likely_high_pct: 1 },
      { ...sourceQueueRow, source: 'other', high_pct: 'unknown' },
    ] }));
    expect(read.state).toBe('ok');
    if (read.state === 'ok') expect(read.sourceQueue).toEqual(new Map([
      [source, { ...queue, likely_low_pct: null, likely_high_pct: null }],
      ['other', { ...queue, low_pct: null, high_pct: null }],
    ]));
  });

  it('drops a duplicate source even when one row has a bad count', () => {
    const read = parseUsageAnswer(patchCurrent({ queue_by_source: [sourceQueueRow, { ...sourceQueueRow, count: -1 }] }));
    expect(read).toMatchObject({ state: 'ok', sourceQueue: new Map() });
  });

  it.each([{}, null, Array.from({ length: 501 }, () => sourceQueueRow)])('keeps the other parts with an invalid source list', (queue_by_source) => {
    expect(parseUsageAnswer(patchCurrent({ queue_by_source }))).toMatchObject({
      state: 'ok', sourceQueue: null, estimates: { rawKeyCount: 3 }, limits: expect.any(Object),
    });
  });

  it.each([
    ['ok', 0, true], ['ok', 15 * 60_000, true], ['ok', 15 * 60_000 + 1, false],
    ['ok', -1, false], ['ok', NaN, false], ['never', 0, false], ['stopped', 0, false],
  ] as const)('checks freshness for %s at age %s ms', (state, age, fresh) => {
    const read = parseUsageAnswer(patchCurrent({ collect: { ...current.collect, state } }));
    expect(usageIsFresh(read, new Date(current.collect.at + age))).toBe(fresh);
  });

  it('does not treat a usage fault as fresh', () => {
    const read = parseUsageAnswer(tokenmeterRun(() => tokenmeterError, 1));
    expect(usageIsFresh(read, new Date(current.collect.at))).toBe(false);
  });
});

describe('the tokenmeter call', () => {
  it('reads status once with empty input and no environment overrides', async () => {
    const deps = createFakeDeps({ cwd: '/Users/example/work', env: { HOME: '/Users/example', TOKENMETER: tool }, run: () => ok(tokenmeterRun()) });
    const runner = vi.spyOn(deps, 'run');
    expect(await read(deps)).toMatchObject({ state: 'ok' });
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).not.toHaveProperty('utc');
    expect(runner.mock.calls).toStrictEqual([
      ['tokenmeter', ['status'], { cwd: '/Users/example', timeoutMs: 10_000, input: '', processGroup: true }],
    ]);
  });

  it.each([undefined, 'relative/home'])('uses the root folder when HOME is %s', async (HOME) => {
    const deps = createFakeDeps({ cwd: '/Users/example/work', env: HOME === undefined ? {} : { HOME }, run: () => ok(tokenmeterRun()) });
    await read(deps);
    expect(deps.calls[0]?.cwd).toBe('/');
  });

  it('passes an absolute executable and the data folder as separate arguments', async () => {
    const deps = depsWithTool();
    const stat = vi.spyOn(deps.fs, 'statInfo');
    expect(await read(deps, tool, folder)).toMatchObject({ state: 'ok' });
    expect(stat.mock.calls).toEqual([[tool]]);
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({ command: tool, args: ['status', '--data-dir', folder] });
  });

  const programHint = 'Set --tokenmeter to tokenmeter or an absolute program path.';
  const dataDirHint = 'Set --usage-data-dir to an absolute folder path.';
  it.each([
    ['relative/tool', folder, programHint],
    ['another-tool', folder, programHint],
    ['tokenmeter --help', folder, programHint],
    [tool, 'relative/data', dataDirHint],
    [tool, `${folder}\0`, dataDirHint],
  ])('refuses program %j and data folder %j with invalid syntax', (program, dataDir, hint) => {
    const call = usageCallOf(program, dataDir);
    expect(call).toEqual({ ok: false, error: { kind: 'usage', message: 'Invalid usage option.', hint } });
    if (!call.ok) expect(exitCodeFor(call.error)).toBe(2);
  });

  it.each(['folder', 'not executable', 'path with arguments', 'stat fault'])('does not start a program with %s', async (problem) => {
    const program = problem === 'path with arguments' ? `${tool} --help` : tool;
    const deps = depsWithTool();
    if (problem === 'folder') {
      deps.files.delete(tool);
      deps.seedDir(tool);
    }
    if (problem === 'not executable') deps.modes.set(tool, 0o644);
    if (problem === 'stat fault') vi.spyOn(deps.fs, 'statInfo').mockResolvedValue(failure(`cannot stat ${tool}: ENOTDIR`));
    expect(await read(deps, program, folder)).toEqual(notInstalled);
    expect(deps.calls).toEqual([]);
  });

  it('does not start the program when the file check rejects', async () => {
    const deps = depsWithTool();
    vi.spyOn(deps.fs, 'statInfo').mockRejectedValue(new Error(tool));
    expect(await read(deps, tool)).toEqual(notInstalled);
    expect(deps.calls).toEqual([]);
  });

  it('uses fixed text when the runner rejects the call', async () => {
    const deps = createFakeDeps({ run: () => ok(tokenmeterRun()) });
    vi.spyOn(deps, 'run').mockRejectedValue(new Error('unused child error'));
    expect(await read(deps)).toEqual({ state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter.' });
  });

  it.each([
    ['ENOENT', notInstalled],
    ['SIGTERM', { state: 'timed_out', reason: 'timed_out', line: 'Tokenmeter did not answer in time.' }],
    [GROUP_STOP_SIGNAL, { state: 'timed_out', reason: 'timed_out', line: 'Tokenmeter did not answer in time.' }],
    [GROUP_OUTPUT_TOO_LARGE, { state: 'too_large', reason: 'too_large', line: 'The tokenmeter answer is too large.' }],
    ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', { state: 'too_large', reason: 'too_large', line: 'The tokenmeter answer is too large.' }],
    ['EACCES', { state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter (EACCES).' }],
    ['/Users/example/unused', { state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter.' }],
    ['EACCES\n', { state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter.' }],
  ])('gives fixed text for the %j run result', async (code, expected) => {
    const deps = depsWithTool(() => failure(`cannot run ${tool}: ${code}`));
    expect(await read(deps, tool)).toEqual(expected);
    expect(deps.calls).toHaveLength(1);
  });
});
