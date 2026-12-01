import type { RunOutput } from '../../src/core/deps.js';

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
    endpoint: 'unused endpoint', tasks: ['unused task'], estimates: ['unused estimate'], periods: ['unused period'],
  },
};

export const tokenmeterRun = (
  patch: (answer: typeof tokenmeterAnswer) => unknown = (answer) => answer,
  exitCode = 0,
): RunOutput => ({ exitCode, stdout: JSON.stringify(patch(tokenmeterAnswer)), stderr: 'unused child error' });

export const tokenmeterError = {
  schema: 'tokenmeter.v1', ok: false, error: { code: 'not_collected', hint: 'unused child hint' },
};
