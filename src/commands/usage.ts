import type { CliResult } from '../cli/errors.js';
import { displayLine, tableLines, type CommandOutput, type OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { maxDisplayWidth, schemaIds, usageNames as names } from '../names.js';
import {
  readUsage, usageHistoryOf, type UsageCall, type UsageForecast, type UsageHighlightHistory,
  type UsageProviderId, type UsageQuota, type UsageRead, type UsageWindow,
} from '../workers/usage.js';

const providerOrder = Object.keys(names.providerLabels);
const cacheProviders = ['claude', 'codex'] as const;

const windowFactsOf = (window: UsageWindow) => ({
  complete: window.complete, in: window.total.in, out: window.total.out,
  models: window.models.map(({ model, in: input, out }) => ({ model, in: input, out })),
  modelsOther: window.models_other.count, skippedModels: window.skippedModels, skippedProviders: window.skippedProviders,
});
const quotaFactsOf = (quota: UsageQuota) => quota === null ? null : { pct: quota.pct, at: quota.at, resetsAt: quota.resets_at };
const forecastFactsOf = (row: UsageForecast) => row === null ? null : {
  burnPctPerHour: row.burn_pct_per_h, runsOutAt: row.runs_out_at, at: row.at,
};
const cacheFactOf = (window: UsageWindow, id: UsageProviderId) => {
  const row = window.providers.find((provider) => provider.id === id);
  return row === undefined || row.in + row.out === 0 ? null : { hitRate: row.cache_hit_rate };
};

const usageViewOf = (read: UsageRead) => {
  if (read.state !== names.ok) {
    return {
      faultLine: read.line,
      facts: {
        state: read.state, reason: read.reason, collect: null, [names.limitsKey]: null, noLimit: null, noPercent: null,
        skippedProviders: null, d7: null, d30: null, cache: null,
      },
    } as const;
  }
  const { collect, limits } = read;
  const rolling = collect.state === 'counting' ? null : read.rolling;
  const rows = limits === null ? null : providerOrder.flatMap((id) => limits.rows.filter((row) => row.id === id));
  return {
    faultLine: null,
    facts: {
      state: read.state, reason: read.rollingError,
      collect: { at: collect.at, state: collect.state, progressPct: collect.progress_pct },
      [names.limitsKey]: rows?.flatMap((row) => row.has_limit ? [{
        id: row.id, fiveHour: quotaFactsOf(row.five_hour), sevenDay: quotaFactsOf(row.seven_day),
        forecast: { fiveHour: forecastFactsOf(row.forecast.five_hour), sevenDay: forecastFactsOf(row.forecast.seven_day) },
      }] : []) ?? null,
      noLimit: rows?.flatMap((row) => row.has_limit ? [] : [row.id]) ?? null,
      noPercent: limits?.noPercent.map(({ id, prompts, usedBefore }) => ({ id, prompts30d: prompts, usedBefore })) ?? null,
      skippedProviders: limits?.skippedProviders ?? null,
      d7: rolling === null ? null : windowFactsOf(rolling.d7),
      d30: rolling === null ? null : windowFactsOf(rolling.d30),
      cache: rolling === null ? null : {
        claude: cacheFactOf(rolling.d7, 'claude'), codex: cacheFactOf(rolling.d7, 'codex'),
      },
    },
  } as const;
};

type UsageView = ReturnType<typeof usageViewOf>;
type UsageFacts = UsageView['facts'];

/** The same checked facts serve both the status command and the board. */
export const usageFactsOf = (read: UsageRead): UsageFacts => usageViewOf(read).facts;

type WindowFacts = NonNullable<UsageFacts['d7']>;
type QuotaFacts = ReturnType<typeof quotaFactsOf>;
const minuteMs = 60_000;
const hourMinutes = 60;
const dayHours = 24;
const barChars = 10;
const unknown = '?';
const tokenUnits = [[1e3, 'k'], [1e6, 'M'], [1e9, 'B']] as const;

export const formatNumber = (value: number | null, kind: 'tokens' | 'percent'): string => {
  if (value === null || !Number.isFinite(value) || value < 0) return unknown;
  if (kind === 'percent') return value > 0 && value < 0.5 ? '<1%' : `${Math.round(value)}%`;
  if (Math.round(value) < 1000) return String(Math.round(value));
  for (const [scale, suffix] of tokenUnits) {
    const rounded = Math.round(value / (scale / 10)) / 10;
    if (rounded < 1000 || suffix === 'B') return `${rounded}${suffix}`;
  }
  return unknown;
};

const tokensOf = (value: number | null, window: WindowFacts | null): string => {
  const shown = formatNumber(value, 'tokens');
  return displayLine(shown === unknown || window?.complete !== false ? shown : `${shown}+`);
};

const clockPart = (value: number): string => String(value).padStart(2, '0');
const collectLines = (collect: NonNullable<UsageFacts['collect']>, width: number, now: number): readonly string[] => {
  const minutes = Math.floor(collect.at / minuteMs);
  const hh = clockPart(Math.floor(minutes / hourMinutes) % dayHours);
  const mm = clockPart(minutes % hourMinutes);
  const counted = `counted ${hh}:${mm} UTC`;
  const age = now - collect.at;
  const time = age > names.staleAfterMs ? `data ${Math.floor(age / minuteMs)} min old` : null;
  const header = [counted];
  if (time !== null) {
    if (width < names.oneLineWidth) header.push(time);
    else header[0] = `${counted} · ${time}`;
  }
  return collect.state === 'counting'
    ? [...header, `counting, ${displayLine(formatNumber(collect.progressPct, 'percent'))} done`]
    : header;
};

export const durationText = (minutes: number): string => {
  const hours = Math.floor(minutes / hourMinutes);
  const days = Math.floor(hours / dayHours);
  if (days > 0) return hours % dayHours === 0 ? `${days}d` : `${days}d${hours % dayHours}h`;
  if (hours > 0) return minutes % hourMinutes === 0 ? `${hours}h` : `${hours}h${minutes % hourMinutes}m`;
  return `${minutes}m`;
};

export const resetText = (at: number, now: number): string =>
  !Number.isFinite(now) || at <= now ? 'reset' : durationText(Math.ceil((at - now) / minuteMs));

export const burnText = (forecast: ReturnType<typeof forecastFactsOf>, now: number): string => {
  if (forecast === null) return `burn ${unknown}`;
  const rate = formatNumber(Math.max(0, forecast.burnPctPerHour), 'percent');
  if (forecast.runsOutAt === null || !Number.isFinite(now)) return `burn ${rate}/h`;
  const minutes = Math.max(0, Math.ceil((forecast.runsOutAt - now) / minuteMs));
  return `burn ${rate}/h, ${durationText(minutes)} left`;
};

export const barOf = (pct: number): string => {
  const safe = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  const fill = Math.round(safe * barChars / 100);
  return `[${'#'.repeat(fill)}${'.'.repeat(barChars - fill)}]`;
};
const quotaText = (quota: QuotaFacts, now: number): string => quota === null
  ? unknown : `${displayLine(formatNumber(quota.pct, 'percent'))} ${displayLine(resetText(quota.resetsAt, now))}`;

const noLimitLines = (ids: readonly UsageProviderId[], width: number): readonly string[] => {
  if (ids.length === 0) return [];
  const lines: string[] = [];
  let line = 'no limit data:';
  ids.forEach((id, index) => {
    const label = displayLine(names.providerLabels[id]);
    const value = `${label}${index < ids.length - 1 ? ',' : ''}`;
    if (line.length + 1 + value.length > width) {
      lines.push(line);
      line = `  ${value}`;
    } else {
      line += ` ${value}`;
    }
  });
  return [...lines, line];
};

type LimitFacts = NonNullable<UsageFacts[typeof names.limitsKey]>[number];

const providerLines = ({ id, fiveHour, sevenDay, forecast }: LimitFacts, width: number, now: number): string[] => {
  const label = names.providerLabels[id];
  const bar = sevenDay === null ? '' : `${barOf(sevenDay.pct)} `;
  const weekly = `${label} 7d ${bar}${quotaText(sevenDay, now)}`;
  const burn = burnText(forecast.sevenDay, now);
  const five = fiveHour === null ? null : `5h ${quotaText(fiveHour, now)}`;
  const weeklyWithBurn = `${weekly} ${burn}`;
  const whole = five === null ? weeklyWithBurn : `${weeklyWithBurn} | ${five}`;
  if ((five === null || width >= names.oneLineWidth) && whole.length <= width) return [whole];

  const shortWindow = five === null ? [] : [`  ${five}`];
  if (weeklyWithBurn.length <= width) return [weeklyWithBurn, ...shortWindow];
  const lines = weekly.length <= width || sevenDay === null ? [weekly] : [
    `${label} 7d ${bar}${formatNumber(sevenDay.pct, 'percent')}`,
    `  ${resetText(sevenDay.resetsAt, now)}`,
  ];
  const detail = five === null ? null : `  ${burn} | ${five}`;
  if (detail !== null && detail.length <= width) return [...lines, detail];
  return [...lines, burn.length + 2 <= width ? `  ${burn}` : burn, ...shortWindow];
};

type NoPercentFacts = NonNullable<UsageFacts['noPercent']>[number];

const noPercentLines = ({ id, prompts30d, usedBefore }: NoPercentFacts, width: number): string[] => {
  const noData = usedBefore ? 'no data now' : 'no data yet';
  const use = `${names.noPercentLabels[id]} ${prompts30d === null ? noData : `30d prompts: ${prompts30d}`}`;
  const whole = `${use} ${names.noPercentText}`;
  return whole.length <= width ? [whole] : [use, `  ${names.noPercentText}`];
};

const limitLines = ({ limits, noLimit, noPercent }: UsageFacts, width: number, now: number, budget: number): readonly string[] => {
  if (limits === null) return ['limits ?'];
  const notes = noLimitLines(noLimit ?? [], width);
  const groups = [
    ...limits.map((row) => providerLines(row, width, now)),
    ...(noPercent ?? []).map((row) => noPercentLines(row, width)),
  ];
  const lines: string[] = [];
  // Keep whole providers in priority order. A long forecast must not displace the current totals.
  for (const [index, group] of groups.entries()) {
    const reserve = index + 1 < groups.length ? 1 : 0;
    if (lines.length + group.length + notes.length + reserve > budget) {
      const more = groups.length - index;
      lines.push(`${more} more limit${more === 1 ? '' : 's'}`);
      break;
    }
    lines.push(...group);
  }
  return [...lines, ...notes];
};

const highlightBox = (label: '7d' | '30d', direction: 'in' | 'out', window: WindowFacts | null, history: UsageHighlightHistory) => {
  const title = `${label} ${direction} ${tokensOf(window?.[direction] ?? null, window)}`;
  if (history === null) return { title, note: unknown, range: null };
  if (!('low' in history)) return { title, note: `needs full ${label}`, range: null };
  return {
    title, note: '',
    range: { low: tokensOf(history.low, null), high: tokensOf(history.high, null), markAt: history.markAt },
  };
};

type HighlightBox = ReturnType<typeof highlightBox>;
const highlightGap = '  |  ';
const barLabelWidth = ({ low, high }: NonNullable<HighlightBox['range']>): number => low.length + high.length + 2;
const minBoxWidth = ({ title, note, range }: HighlightBox): number =>
  Math.max(title.length, note.length, range === null ? 0 : barLabelWidth(range) + 1);

type HighlightGroup = readonly [HighlightBox, ...HighlightBox[]];
const boxWidthOf = (boxes: HighlightGroup, width: number): number =>
  Math.floor((width - (boxes.length - 1) * highlightGap.length) / boxes.length);
const groupFits = (boxes: HighlightGroup, width: number): boolean =>
  boxes.every((box) => minBoxWidth(box) <= boxWidthOf(boxes, width));

const highlightGroup = (boxes: HighlightGroup, width: number) => {
  const boxWidth = boxWidthOf(boxes, width);
  const columns = boxes.map(({ title, note, range }) => {
    if (range === null) return [title, note] as const;
    const cells = Math.min(barChars, Math.max(1, boxWidth - barLabelWidth(range)));
    const mark = range.markAt(cells);
    const bar = mark === null ? '░'.repeat(cells) : `${'░'.repeat(mark)}┃${'░'.repeat(cells - mark - 1)}`;
    return [title, `${range.low} ${bar} ${range.high}`] as const;
  });
  const widths = columns.map((lines) => Math.max(...lines.map((line) => line.length)));
  const detailsGap = ' '.repeat(highlightGap.length);
  const rowOf = (row: 0 | 1, gap: string): string =>
    columns.map((lines, i) => lines[row].padEnd(widths[i] ?? 0)).join(gap).trimEnd();
  return [rowOf(0, highlightGap), rowOf(1, detailsGap)] as const;
};

const highlightGroups = (read: UsageRead, { d7, d30 }: UsageFacts, width: number) => {
  const seven = usageHistoryOf(read, 'd7');
  const thirty = usageHistoryOf(read, 'd30');
  const boxes7 = [highlightBox('7d', 'in', d7, seven.in), highlightBox('7d', 'out', d7, seven.out)] as const;
  const boxes30 = [highlightBox('30d', 'in', d30, thirty.in), highlightBox('30d', 'out', d30, thirty.out)] as const;
  const boxes = [...boxes7, ...boxes30] as const;
  if (width >= names.oneLineWidth && groupFits(boxes, width)) return [highlightGroup(boxes, width)];
  return [boxes7, boxes30].flatMap((pair) => groupFits(pair, width)
    ? [highlightGroup(pair, width)] : pair.map((box) => highlightGroup([box], width)));
};

const cacheLines = (cache: UsageFacts['cache']): readonly string[] => cacheProviders.map((id) => {
  const rate = cache?.[id];
  let value = unknown;
  if (rate === null) value = 'no use in 7d';
  else if (rate !== undefined) value = rate.hitRate === null ? '-' : formatNumber(rate.hitRate * 100, 'percent');
  return `${displayLine(names.providerLabels[id])} cache 7d: ${displayLine(value)}`;
});

interface JoinedModel {
  readonly model: string;
  readonly seven: number | null;
  readonly thirty: number | null;
}

const compareModelUse = (a: JoinedModel, b: JoinedModel): number => {
  if (a.seven === null && b.seven === null) return (b.thirty ?? 0) - (a.thirty ?? 0);
  if (a.seven === null) return 1;
  if (b.seven === null) return -1;
  return b.seven - a.seven;
};

const joinedModels = (d7: WindowFacts | null, d30: WindowFacts | null): readonly JoinedModel[] => {
  const joined = new Map<string | number, JoinedModel>();
  // A replacement mark is not an id. Each replacement has its own key.
  d7?.models.forEach(({ model, in: input, out }, i) => {
    joined.set(model === names.unknownModel ? i : model, { model, seven: input + out, thirty: null });
  });
  d30?.models.forEach(({ model, in: input, out }, i) => {
    const key = model === names.unknownModel ? names.maxModels + i : model;
    joined.set(key, { model, seven: joined.get(key)?.seven ?? null, thirty: input + out });
  });
  return [...joined.values()].sort(compareModelUse).slice(0, names.maxJoinedModels);
};

// Both windows end on the same day. Models from the shorter window also count in the longer one.
const outsideJoin = (window: WindowFacts | null, joined: number): number =>
  window === null ? 0 : Math.max(0, window.modelsOther - (joined - window.models.length));

const sumOf = (values: readonly (number | null)[]): number => values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
const restOf = (window: WindowFacts | null, shown: readonly (number | null)[]): number | null =>
  window === null ? null : Math.max(0, window.in + window.out - sumOf(shown));

const modelLines = ({ d7, d30 }: UsageFacts, width: number, budget: number): readonly OutLine[] => {
  const rows = joinedModels(d7, d30);
  const allListed = outsideJoin(d7, rows.length) === 0 && outsideJoin(d30, rows.length) === 0;
  const allFit = allListed && rows.length + 2 <= budget;
  const shown = allFit ? rows : rows.slice(0, Math.max(0, budget - 3));
  const counts = (seven: number | null, thirty: number | null) => [tokensOf(seven, d7), tokensOf(thirty, d30)] as const;
  const total = counts(d7 === null ? null : d7.in + d7.out, d30 === null ? null : d30.in + d30.out);
  // With no model row, this row would repeat the total.
  const others = allFit || shown.length === 0 ? [] : [{
    model: 'Others', counts: counts(restOf(d7, shown.map((row) => row.seven)), restOf(d30, shown.map((row) => row.thirty))),
  }];
  const values = [...shown.map(({ model, seven, thirty }) => ({ model, counts: counts(seven, thirty) })), ...others];
  const title = ['Model', '7d', '30d'];
  const sevenWidth = Math.max(2, total[0].length, ...values.map((row) => row.counts[0].length));
  const thirtyWidth = Math.max(3, total[1].length, ...values.map((row) => row.counts[1].length));
  const modelWidth = Math.min(names.modelChars, width - sevenWidth - thirtyWidth - 4);
  const table = tableLines(title, [...values.map((row) => [displayLine(row.model, modelWidth), ...row.counts]), ['Total', ...total]]);
  return shown.length === 0 ? table.slice(1) : table;
};

const textLine = (text: string): OutLine => ({ level: 'text', text });

const renderUsage = (read: UsageRead, view: UsageView, width: number, now: number): readonly OutLine[] => {
  if (view.faultLine !== null) return [textLine(displayLine(view.faultLine, width))];
  const { facts } = view;
  const collect = collectLines(facts.collect, width, now);
  const groups = highlightGroups(read, facts, width);
  const available = names.lineCap - collect.length - groups.length;
  const limits = limitLines(facts, width, now, available);
  const historySlots = available - limits.length;
  const highlights = groups.flatMap(([title, history], i) => i < historySlots ? [title, history] : [title]);
  const fixed = [...collect, ...limits, ...highlights];
  const cache = cacheLines(facts.cache);
  const budget = Math.max(0, names.lineCap - fixed.length);
  const models = modelLines(facts, width, Math.max(0, budget - cache.length)).slice(0, budget);
  const shown = [...fixed.map(textLine), ...models, ...cache.slice(0, Math.max(0, budget - models.length)).map(textLine)];
  return shown.map((line) => ({ ...line, text: displayLine(line.text, width) }));
};

export const usageLines = (read: UsageRead, width: number, now: Date): readonly OutLine[] =>
  renderUsage(read, usageViewOf(read), width, now.getTime());

export const runUsage = async (deps: Deps, call: UsageCall): Promise<CliResult<CommandOutput>> => {
  const read = await readUsage(deps, call);
  const view = usageViewOf(read);
  return ok({
    lines: renderUsage(read, view, maxDisplayWidth, deps.now().getTime()),
    json: { schema: schemaIds.usage, ...view.facts },
    warnings: [], failed: view.faultLine !== null, width: maxDisplayWidth,
  });
};
