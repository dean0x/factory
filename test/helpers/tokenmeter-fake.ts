import type { RunOutput } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';

const at = Date.UTC(2026, 0, 2, 12);
const quota = { pct: 25, resets_at: at + 3_600_000, at, source: 'record' };
const totals = { in: 24_000, out: 6_000, raw: {} };
const providers = [
  { id: 'claude', in: 18_000, out: 4_000, cache_hit_rate: 0.75 },
  { id: 'codex', in: 4_000, out: 1_000, cache_hit_rate: 0.5 },
  { id: 'cursor', in: 1_500, out: 750, cache_hit_rate: null },
  { id: 'kimi', in: 500, out: 250, cache_hit_rate: null },
];
const models = Array.from({ length: 16 }, (_, i) => ({ model: `model-${i + 1}`, in: 900 - 50 * i, out: 100 }));
const d7 = {
  start: '2025-12-27', end: '2026-01-02', complete: true, total: totals,
  providers, models, models_other: { count: 3 },
};

/** A status answer in the tokenmeter 0.7.0 wire shape. Gemini has no use in either window. */
export const tokenmeterAnswer = {
  schema: 'tokenmeter.v1',
  ok: true,
  data: {
    collect: { at, state: 'ok', progress_pct: 100 },
    rolling: {
      today: d7.end,
      d1: { ...d7, start: d7.end },
      d7,
      d30: {
        ...d7, start: '2025-12-04', total: { ...totals, in: 48_000, out: 12_000 },
        models: [{ model: 'older-model', in: 100, out: 50 }, ...models.slice(0, 15).reverse()],
      },
    },
    rolling_error: null,
    limits: [
      { id: 'claude', has_limit: true, use_d30: providers[0], five_hour: quota, seven_day: { ...quota, pct: 42 } },
      { id: 'codex', has_limit: true, use_d30: providers[1], five_hour: quota, seven_day: { ...quota, pct: 81 } },
      { id: 'cursor', has_limit: false, use_d30: providers[2] },
      { id: 'kimi', has_limit: false, use_d30: providers[3] },
    ],
    endpoint: 'unused endpoint', tasks: ['unused task'], periods: ['unused period'],
  },
};

export const forecastRow = {
  burn_pct_per_h: 2, at_reset_pct: 44, runs_out_at: at + 1_800_000, at, basis: 'two samples',
};
const range = {
  subscription: 'claude', low_pct: 3, high_pct: 6, raw_low: 100, raw_high: 200,
  count: 5, typical_pct: 4, budget_pct: 5, basis_project: null, basis_name: 'unused basis name',
};
export const sourceQueueRow = {
  source: 'factory-0a1b2c3d', count: 3, expected_pct: 13, low_pct: 6, high_pct: 20,
  likely_low_pct: 9, likely_high_pct: 17, spent_pct: 2,
};

export const currentTokenmeterAnswer = {
  ...tokenmeterAnswer,
  data: {
    ...tokenmeterAnswer.data,
    limits: tokenmeterAnswer.data.limits.map((row) => {
      if (row.id === 'claude') return { ...row, forecast: { five_hour: null, seven_day: forecastRow }, windows: [] };
      if (row.id === 'codex') return { ...row, forecast: { five_hour: forecastRow, seven_day: forecastRow }, windows: [] };
      if (row.id === 'cursor') return {
        id: row.id, has_limit: true, state: 'known',
        windows: [{ window: 'unused window label', unit: 'percent', pct: 20, at, resets_at: at + 3_600_000 }],
      };
      return row;
    }),
    estimates: [
      { ...range, key: 'factory:0a1b2c3d:B-1', basis: 'similar' },
      { ...range, key: 'factory:0a1b2c3d:B-2', subscription: 'codex', basis: 'wide', high_pct: null, raw_high: null, typical_pct: null, budget_pct: null },
      { key: 'factory:0a1b2c3d:B-3', subscription: 'claude', basis: 'none', basis_name: null },
    ] as const,
    queue: { count: 30, expected_pct: 80, low_pct: 70, high_pct: 89, likely_low_pct: 75, likely_high_pct: 85, spent_pct: 7 },
    queue_by_source: [sourceQueueRow],
  },
};

export const currentTokenmeterRun = (patch: (answer: typeof currentTokenmeterAnswer) => unknown = (answer) => answer): RunOutput =>
  tokenmeterRun(() => patch(currentTokenmeterAnswer));

export const tokenmeterRun = (
  patch: (answer: typeof tokenmeterAnswer) => unknown = (answer) => answer,
  exitCode = 0,
): RunOutput => ({ exitCode, stdout: JSON.stringify(patch(tokenmeterAnswer)), stderr: 'unused child error' });

export const tokenmeterSyncRun = () => ok(tokenmeterRun(() => ({
  schema: 'tokenmeter.v1', ok: true, data: { windows: 0, open: 1 },
})));

export const tokenmeterError = {
  schema: 'tokenmeter.v1', ok: false, error: { code: 'not_collected', hint: 'unused child hint' },
};

/** The Devin use in the tokenmeter 0.15.0 wire shape. No token count is known, so `in` and `out` are null. */
export const devinUse = {
  in: null, out: null, estimated: false, prompts: 12, prompts_without_count: 12,
  prompts_by_model: { 'unused-model': 12 }, note: 'unused note', uncounted: false,
};
export const devinRolling = { id: 'devin', raw: null, cache_hit_rate: null, ...devinUse };
/** The Devin limit row. Devin gives no percent, so the row has no windows. */
export const devinLimit = (use: Record<string, unknown> = {}, patch: Record<string, unknown> = {}) => ({
  id: 'devin', has_limit: true, state: 'unknown', reason: 'no_percent', last_good_at: null, windows: [],
  use_d30: { ...devinUse, ...use }, scope: 'unused scope', root: 'ok', last_limit: null, last_uncounted_at: null, ...patch,
});
