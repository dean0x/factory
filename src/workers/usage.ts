import { z } from 'zod';
import type { Deps, RunOutput } from '../core/deps.js';
import { GROUP_OUTPUT_TOO_LARGE, GROUP_STOP_SIGNAL, MAX_RUN_OUTPUT_BYTES, OUTPUT_TOO_LARGE, RUN_NOT_FOUND, TIME_LIMIT_SIGNAL } from '../core/node-deps.js';
import { usageNames as names } from '../names.js';
import { parseJsonText } from '../state/load.js';
import { meterLabelSchema } from './usage-key.js';
import { isUsageExecutable, runMeter, type UsageCall } from './usage-target.js';

export { usageCallOf, type UsageCall } from './usage-target.js';

export type UsageProviderId = keyof typeof names.providerLabels;
export type NoPercentId = keyof typeof names.noPercentLabels;
type TokenmeterCode = keyof typeof names.errorLines;
type UsageFaultState = keyof typeof names.faultLines | TokenmeterCode;

const wholeMatch = (pattern: RegExp, value: string): boolean => pattern.exec(value)?.[0] === value;
const boundedList = <T extends z.ZodType>(row: T, cap: number) =>
  z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= cap).pipe(z.array(row));
const unique = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;
const providerId = (value: string): value is UsageProviderId => Object.hasOwn(names.providerLabels, value);
const noPercentId = (value: unknown): value is NoPercentId => typeof value === 'string' && Object.hasOwn(names.noPercentLabels, value);
const hasKnownProvider = <T extends { id: string }>(row: T): row is T & { id: UsageProviderId } => providerId(row.id);
const knownProviders = <T extends { id: string }>(rows: readonly T[]) => {
  const known = rows.filter(hasKnownProvider);
  return { rows: known, skippedProviders: rows.length - known.length };
};

const count = z.number().int().nonnegative();
const tokens = z.number().min(0).max(names.maxTokens);
const pct = z.number().min(0).max(names.maxPct);
const totals = z.object({ in: tokens, out: tokens });
const collect = z.object({ at: count, state: z.enum(names.collectStates), progress_pct: pct });
const model = totals.extend({ model: z.string() });
const provider = totals.extend({ id: z.string(), cache_hit_rate: z.number().min(0).max(1).nullable() });
const models = boundedList(model, names.maxModels).refine((rows) => unique(rows.map((row) => row.model)));
// No panel part uses the rolling counts of a no-percent provider. Keep only its id for the check for duplicates.
const noPercentProvider = z.object({ id: z.custom<NoPercentId>(noPercentId) });
const providers = boundedList(z.union([noPercentProvider, provider]), names.maxProviders)
  .refine((rows) => unique(rows.map((row) => row.id)))
  .transform((rows) => rows.flatMap((row) => 'in' in row ? [row] : []));
const window = z.object({ complete: z.boolean(), total: totals, models, providers, models_other: z.object({ count }) })
  .transform(({ models, providers, ...facts }) => {
    const known = knownProviders(providers);
    const checked = models.map((row) => wholeMatch(names.modelId, row.model) ? row : { ...row, model: names.unknownModel });
    return {
      ...facts,
      models: checked,
      providers: known.rows,
      skippedModels: checked.filter((row) => row.model === names.unknownModel).length,
      skippedProviders: known.skippedProviders,
    };
  });
const rolling = z.object({ d7: window, d30: window });
const historyWindows = { d7: { days: 7, cap: 12 }, d30: { days: 30, cap: 6 } } as const;
type HistoryWindow = keyof typeof historyWindows;
const maxDayRows = historyWindows.d30.days * (1 + historyWindows.d30.cap);
const date = z.iso.date();
const dayMs = 86_400_000;
const dayNumber = (start: string): number => Date.parse(start) / dayMs;
const windowEnd = z.object({ end: date }).nullable().catch(null);
const rollingEnds = z.object({ d7: windowEnd, d30: windowEnd });
const dayStart = z.object({ start: date });
const day = dayStart.extend({ full: z.boolean(), subs: z.object({ total: totals }) });
const days = boundedList(day, maxDayRows)
  .refine((rows) => rows.every((row, i) => i === 0 || row.start > (rows[i - 1]?.start ?? '')));
const periodsInput = z.object({
  days: z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= MAX_RUN_OUTPUT_BYTES),
});
type UsagePeriods = { readonly days: z.output<typeof days> };

const selectDayRows = (rows: readonly unknown[], end: string | undefined): unknown[] | null => {
  if (end === undefined) return rows.slice(-maxDayRows);
  const last = dayNumber(end);
  const first = last - maxDayRows + 1;
  const selected: unknown[] = [];
  // Check dates first. Check the full rows only within the date and row limits.
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const start = dayStart.safeParse(rows[i]);
    if (start.success) {
      const number = dayNumber(start.data.start);
      if (number < first || number > last) continue;
      if (selected.length === maxDayRows) return null;
    } else if (selected.length === maxDayRows) continue;
    selected.push(rows[i]);
  }
  return selected.reverse();
};

const readPeriods = (value: unknown, end: string | undefined): UsagePeriods | null => {
  const input = periodsInput.safeParse(value);
  if (!input.success) return null;
  const checked = days.safeParse(selectDayRows(input.data.days, end));
  return checked.success ? { days: checked.data } : null;
};
const periodsError = z.string().nullish();
const quota = z.object({ pct, resets_at: count, at: count }).nullable();
const forecastRow = z.object({
  burn_pct_per_h: z.number().max(names.maxBurnPctPerHour), runs_out_at: count.nullable(), at: count.nullable(),
}).nullable();
const forecastInput = z.object({ five_hour: z.unknown().optional(), seven_day: z.unknown().optional() });
const forecastOf = (value: unknown): UsageForecast => {
  const row = forecastRow.safeParse(value);
  return row.success ? row.data : null;
};
const readForecast = (value: unknown) => {
  const parts = forecastInput.safeParse(value);
  return { five_hour: forecastOf(parts.data?.five_hour), seven_day: forecastOf(parts.data?.seven_day) };
};
const limitId = z.object({ id: z.string() });
const limit = z.discriminatedUnion('has_limit', [
  limitId.extend({ has_limit: z.literal(true), five_hour: quota, seven_day: quota, forecast: z.unknown().optional() }),
  limitId.extend({ has_limit: z.literal(false) }),
]).transform((row) => row.has_limit ? { ...row, forecast: readForecast(row.forecast) } : row);
const promptCount = z.object({ prompts: count });
const noPercentLimit = z.object({
  has_limit: z.literal(true), reason: z.literal(names.noPercentReason),
  last_limit: z.object({ at: count }).nullable().catch(null), last_uncounted_at: count.nullable().catch(null),
  use_d30: z.union([promptCount.extend({ in: z.null(), out: z.null() }), promptCount.extend({ in: tokens, out: tokens })]).nullable(),
});
const limits = boundedList(z.unknown(), names.maxProviders).transform((raw) => {
  const ids = new Set<string>();
  const rows: (z.output<typeof limit> & { id: UsageProviderId })[] = [];
  const noPercent: { readonly id: NoPercentId; readonly prompts: number | null; readonly usedBefore: boolean }[] = [];
  let skippedProviders = 0;
  for (const entry of raw) {
    const key = limitId.safeParse(entry);
    if (!key.success) continue;
    const { id } = key.data;
    if (ids.has(id)) return null;
    ids.add(id);
    if (noPercentId(id)) {
      const row = noPercentLimit.safeParse(entry);
      if (!row.success) continue;
      const { use_d30, last_limit, last_uncounted_at } = row.data;
      noPercent.push({ id, prompts: use_d30?.prompts ?? null, usedBefore: last_limit !== null || last_uncounted_at !== null });
      continue;
    }
    if (!providerId(id)) {
      skippedProviders += 1;
      continue;
    }
    const row = limit.safeParse(entry);
    if (row.success) rows.push({ ...row.data, id });
  }
  return { rows, noPercent, skippedProviders };
});

const openItemRows = boundedList(z.unknown(), names.maxOpenItems);
const estimateKey = z.object({ key: z.string() });
const estimateBase = z.object({
  subscription: z.custom<UsageProviderId>((value) => typeof value === 'string' && providerId(value)),
});
const estimateRow = z.discriminatedUnion('basis', [
  estimateBase.extend({ basis: z.literal('none') }),
  estimateBase.extend({ basis: z.enum(['similar', 'wide']), low_pct: pct, high_pct: pct.nullable() })
    .refine(({ low_pct, high_pct }) => high_pct === null || low_pct <= high_pct),
]);
export type UsageEstimate = Readonly<z.output<typeof estimateRow>> & { readonly key: string };
export type UsageEstimateEntry =
  | { readonly status: 'valid'; readonly estimate: UsageEstimate }
  | { readonly status: 'invalid' }
  | { readonly status: 'duplicate' };
export interface UsageEstimates {
  readonly rawKeyCount: number;
  readonly byKey: ReadonlyMap<string, UsageEstimateEntry>;
}

const readEstimates = (value: unknown): UsageEstimates | null => {
  const list = openItemRows.safeParse(value);
  if (!list.success) return null;
  const rawByKey = new Map<string, { count: number; entry: unknown }>();
  let rawKeyCount = 0;
  for (const entry of list.data) {
    const raw = estimateKey.safeParse(entry);
    if (!raw.success) continue;
    rawKeyCount += 1;
    const { key } = raw.data;
    rawByKey.set(key, { count: (rawByKey.get(key)?.count ?? 0) + 1, entry });
  }
  const byKey = new Map<string, UsageEstimateEntry>();
  for (const [key, raw] of rawByKey) {
    if (!meterLabelSchema.safeParse(key).success) continue;
    if (raw.count > 1) {
      byKey.set(key, { status: 'duplicate' });
      continue;
    }
    const row = estimateRow.safeParse(raw.entry);
    byKey.set(key, row.success ? { status: 'valid', estimate: { ...row.data, key } } : { status: 'invalid' });
  }
  return { rawKeyCount, byKey };
};

const sourceKey = z.object({ source: meterLabelSchema });
const nullablePct = pct.nullable().catch(null);
const checkedRange = (low: number | null, high: number | null): readonly [number | null, number | null] =>
  low !== null && high !== null && low <= high ? [low, high] : [null, null];
const queueRow = z.object({
  count: count.max(names.maxOpenItems), expected_pct: nullablePct, spent_pct: nullablePct,
  low_pct: nullablePct, high_pct: nullablePct, likely_low_pct: nullablePct, likely_high_pct: nullablePct,
}).transform(({ low_pct, high_pct, likely_low_pct, likely_high_pct, ...facts }) => {
  const [low, high] = checkedRange(low_pct, high_pct);
  const [likelyLow, likelyHigh] = checkedRange(likely_low_pct, likely_high_pct);
  return { ...facts, low_pct: low, high_pct: high, likely_low_pct: likelyLow, likely_high_pct: likelyHigh };
});
export type UsageSourceQueueRow = z.output<typeof queueRow>;
export type UsageSourceQueue = ReadonlyMap<string, UsageSourceQueueRow>;
const readSourceQueue = (value: unknown): UsageSourceQueue | null => {
  const list = openItemRows.safeParse(value);
  if (!list.success) return null;
  const sources = new Set<string>();
  const rows = new Map<string, UsageSourceQueueRow>();
  for (const entry of list.data) {
    const raw = sourceKey.safeParse(entry);
    if (!raw.success) continue;
    const { source } = raw.data;
    if (sources.has(source)) {
      rows.delete(source);
      continue;
    }
    sources.add(source);
    const row = queueRow.safeParse(entry);
    if (row.success) rows.set(source, row.data);
  }
  return rows;
};

const rollingError = z.enum(names.rollingErrors);
const unchecked = z.unknown().optional();
const body = z.object({
  collect: unchecked, rolling: unchecked, limits: unchecked, rolling_error: unchecked, periods: unchecked, periods_error: unchecked,
  estimates: unchecked, queue_by_source: unchecked,
});
const errorBody = z.object({ code: z.custom<TokenmeterCode>((value) => typeof value === 'string' && Object.hasOwn(names.errorLines, value)) });
const envelope = z.object({ schema: z.literal(names.schema), ok: z.boolean(), data: unchecked, error: unchecked });

export type UsageWindow = z.output<typeof window>;
export type UsageQuota = z.output<typeof quota>;
export type UsageForecast = z.output<typeof forecastRow>;
export type UsageRead =
  | {
    readonly state: typeof names.ok;
    readonly collect: z.output<typeof collect>;
    readonly rolling: z.output<typeof rolling> | null;
    readonly rollingError: z.output<typeof rollingError> | null;
    readonly rollingEnds: z.output<typeof rollingEnds> | null;
    readonly periods: UsagePeriods | null;
    readonly limits: z.output<typeof limits>;
    readonly estimates: UsageEstimates | null;
    readonly sourceQueue: UsageSourceQueue | null;
  }
  | { readonly state: UsageFaultState; readonly reason: UsageFaultState; readonly line: string };

const lines = { ...names.errorLines, ...names.faultLines };
const fault = (state: UsageFaultState, line: string = lines[state]): UsageRead => ({ state, reason: state, line });
const BAD_ANSWER = fault('bad_answer');

const parseBody = (value: unknown): UsageRead => {
  const parsed = body.safeParse(value);
  if (!parsed.success) return BAD_ANSWER;
  const data = parsed.data;
  if (data.rolling === undefined || data.limits === undefined) return fault('too_old');
  const collected = collect.safeParse(data.collect);
  if (!collected.success) return BAD_ANSWER;
  const issue = rollingError.safeParse(data.rolling_error);
  if (data.rolling === null && !issue.success) return BAD_ANSWER;
  const rolls = rolling.safeParse(data.rolling);
  const ends = rollingEnds.safeParse(data.rolling);
  const checkedEnds = ends.success ? ends.data : null;
  const end = checkedEnds?.d30?.end ?? checkedEnds?.d7?.end;
  const historyError = periodsError.safeParse(data.periods_error);
  const caps = limits.safeParse(data.limits);
  return {
    state: names.ok,
    collect: collected.data,
    rolling: rolls.success ? rolls.data : null,
    rollingError: data.rolling === null && issue.success ? issue.data : null,
    rollingEnds: checkedEnds,
    periods: historyError.success && historyError.data == null ? readPeriods(data.periods, end) : null,
    limits: caps.success ? caps.data : null,
    estimates: readEstimates(data.estimates),
    sourceQueue: readSourceQueue(data.queue_by_source),
  };
};

export const usageIsFresh = (read: UsageRead, now: Date): boolean => {
  if (read.state !== names.ok || read.collect.state === 'never' || read.collect.state === 'stopped') return false;
  const age = now.getTime() - read.collect.at;
  return age >= 0 && age <= names.staleAfterMs;
};

/** `n` counts the earlier full windows. The range covers them and `now`, the total of the current window. */
export type UsageHighlightHistory = null | { readonly n: 0 } | {
  readonly n: number;
  readonly low: number;
  readonly high: number;
  /** Null if the current total is unknown or incomplete. Then the range covers only the earlier windows. */
  readonly now: number | null;
  readonly markAt: (cells: number) => number | null;
};
type HistoryPair = Readonly<Record<'in' | 'out', UsageHighlightHistory>>;
const unknownHistory = { in: null, out: null } as const;

export const usageHistoryOf = (read: UsageRead, key: HistoryWindow): HistoryPair => {
  if (read.state !== names.ok || read.collect.state === 'counting' || read.periods === null) return unknownHistory;
  const end = read.rollingEnds?.[key]?.end;
  if (end === undefined) return unknownHistory;
  const { days, cap } = historyWindows[key];
  const today = dayNumber(end);
  const byDay = new Map(read.periods.days.map((row) => [dayNumber(row.start), row]));
  const windows: { in: number; out: number }[] = [];
  earlier: for (let k = 1; k <= cap; k += 1) {
    const last = today - days * k;
    let input = 0;
    let output = 0;
    for (let offset = 0; offset < days; offset += 1) {
      const row = byDay.get(last - offset);
      if (row?.full !== true) break earlier;
      input += row.subs.total.in;
      output += row.subs.total.out;
    }
    windows.push({ in: input, out: output });
  }

  const current = read.rolling?.[key];
  const rangeOf = (direction: 'in' | 'out'): UsageHighlightHistory => {
    const n = windows.length;
    if (n === 0) return { n: 0 };
    const now = current?.complete === true ? current.total[direction] : null;
    const values = [...windows.map((totals) => totals[direction]), ...(now === null ? [] : [now])];
    const low = Math.min(...values);
    const high = Math.max(...values);
    /** The bar cell of the current window. */
    const markAt = (cells: number): number | null => {
      if (now === null || !Number.isSafeInteger(cells) || cells < 1) return null;
      const last = cells - 1;
      return high === low ? Math.floor(last / 2) : Math.round((now - low) / (high - low) * last);
    };
    return { n, low, high, now, markAt };
  };
  return { in: rangeOf('in'), out: rangeOf('out') };
};

/** Keep only checked status values. Never keep the child's hint or standard error. */
export const parseUsageAnswer = ({ stdout, exitCode }: RunOutput): UsageRead => {
  const json = parseJsonText(stdout);
  const parsed = envelope.safeParse(json.ok ? json.value : undefined);
  if (!parsed.success) {
    if (Number.isSafeInteger(exitCode) && exitCode > 2) return fault('cannot_run', names.cannotRunLine(`exit ${exitCode}`));
    return BAD_ANSWER;
  }
  if (parsed.data.ok) return exitCode === 0 ? parseBody(parsed.data.data) : BAD_ANSWER;
  if (exitCode !== 1 && exitCode !== 2) return BAD_ANSWER;
  const error = errorBody.safeParse(parsed.data.error);
  return error.success ? fault(error.data.code) : BAD_ANSWER;
};

const runnerFault = (program: string, message: string): UsageRead => {
  const prefix = `cannot run ${program}: `;
  const code = message.startsWith(prefix) ? message.slice(prefix.length) : '';
  switch (code) {
    case RUN_NOT_FOUND: return fault('not_installed');
    case GROUP_OUTPUT_TOO_LARGE:
    case OUTPUT_TOO_LARGE: return fault('too_large');
    case TIME_LIMIT_SIGNAL:
    case GROUP_STOP_SIGNAL: return fault('timed_out');
    default: return wholeMatch(names.runnerCode, code) ? fault('cannot_run', names.cannotRunLine(code)) : fault('cannot_run');
  }
};

/** Run the status call once, with no shell. */
export const readUsage = async (deps: Deps, call: UsageCall, signal?: AbortSignal): Promise<UsageRead> => {
  if (call.program !== names.program && !(await isUsageExecutable(deps, call.program))) return fault('not_installed');
  try {
    const run = await runMeter(deps, call, names.args, '', signal);
    return run.ok ? parseUsageAnswer(run.value) : runnerFault(call.program, run.error.message);
  } catch {
    return fault('cannot_run');
  }
};
