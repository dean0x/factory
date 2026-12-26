import type { TokenCell, TokenJoin } from '../board/token-join.js';
import { createStyle, displayLine, tableLines, type OutLine } from '../cli/output.js';
import { boardWords, itemWords, roles, usageNames, workerListWords } from '../names.js';
import { sourceOf, type HomeTag } from '../workers/usage-key.js';
import type { UsageSourceQueue } from '../workers/usage.js';
import { durationText, formatNumber } from './usage.js';
import type { workerRowsOf } from './worker-list.js';

type WorkerRow = ReturnType<typeof workerRowsOf>[number];
type Column = keyof typeof boardWords.workerColumns;
const columns = boardWords.workerColumns;
const columnKeys = boardWords.workerColumnKeys;
const columnOrder = Object.values(columnKeys);
const columnDropOrder = [columnKeys.mark, columnKeys.pane, columnKeys.project, columnKeys.tokens];
const text = (value: string): OutLine => ({ level: 'text', text: value });
const divider = '─';
const plain = createStyle({ color: false, unicode: false });
export const boxInnerWidth = (width: number): number => width - 4;

/** The frame is text, so the markers stay at the start of the line. */
export const boardBox = (heading: string, lines: readonly OutLine[], width: number): readonly OutLine[] => {
  const inner = boxInnerWidth(width);
  const top = `┌${divider} ${heading} `;
  return [
    text(`${top}${divider.repeat(width - 1 - top.length)}┐`),
    ...lines.map(({ text: value, level }) => text(`│ ${plain.paint(level, value, inner).padEnd(inner)} │`)),
    text(`└${divider.repeat(width - 2)}┘`),
  ];
};

const phaseText = (stageAt: string | null, now: Date): string => {
  const age = stageAt === null ? NaN : now.getTime() - Date.parse(stageAt);
  return Number.isFinite(age) && age >= 0 ? durationText(Math.floor(age / 60_000)) : '-';
};

const tokensText = (cell: TokenCell | undefined): string => {
  if (cell?.state !== 'range') return cell?.state === 'none' ? '-' : '?';
  const { high_pct, subscription } = cell.estimate;
  if (high_pct === null) return 'open';
  const range = formatNumber(high_pct, 'percent');
  return subscription === 'codex' ? `${range} ${usageNames.providerLabels.codex}` : range;
};

const workerCellsOf = (row: WorkerRow, tokens: TokenJoin, now: Date): Readonly<Record<Column, string>> => ({
  id: row.id, title: row.itemTitle ?? '-', state: row.state, phase: phaseText(row.stageAt, now), tokens: tokensText(tokens.cells.get(row.id)),
  project: row.project ?? '-', pane: row.pane === null ? workerListWords.pane.none : row.dead ? workerListWords.pane.dead : row.pane,
  mark: row.mark ?? '',
});

const cellGap = 2;
const wholeWidth = (shown: readonly Column[], widths: Readonly<Record<Column, number>>): number =>
  shown.reduce((sum, column) => sum + widths[column], cellGap * (shown.length - 1));

const crop = (value: string, width: number): string =>
  value.length <= width ? value : `${displayLine(value, width - 1)}…`;

/** Cut the title first. Drop optional columns before the Tokens column. */
export const boardWorkersView = (rows: readonly WorkerRow[], tokens: TokenJoin, now: Date, width: number): readonly OutLine[] => {
  if (rows.length === 0) return [text(`No ${roles.worker}s yet.`)];
  const cells = rows.map((row) => workerCellsOf(row, tokens, now));
  const widths = {
    id: columns.id.length, title: columns.title.length, state: columns.state.length, phase: columns.phase.length,
    tokens: columns.tokens.length, project: columns.project.length, pane: columns.pane.length, mark: columns.mark.length,
  };
  for (const column of columnOrder) {
    if (column !== columnKeys.title) widths[column] = Math.max(widths[column], ...cells.map((row) => displayLine(row[column]).length));
  }
  const shown = columnOrder.slice();
  for (const drop of columnDropOrder) {
    if (wholeWidth(shown, widths) <= width) break;
    shown.splice(shown.indexOf(drop), 1);
  }
  const spare = width - wholeWidth(shown, widths);
  const idWidth = widths.id + Math.min(0, spare);
  const titleWidth = widths.title + Math.max(0, spare);
  return tableLines(shown.map((column) => columns[column]), cells.map((row) => shown.map((column) => {
    const value = displayLine(row[column]);
    if (column === columnKeys.title) return crop(value, titleWidth);
    return column === columnKeys.id ? crop(value, idWidth) : value;
  })));
};

export const boardQueueLines = (queue: UsageSourceQueue | null, homeTag: HomeTag | null, width: number): readonly OutLine[] => {
  if (queue === null || homeTag === null) return [];
  const source = sourceOf(homeTag);
  if (!source.ok) return [];
  const row = queue.get(source.value);
  if (row === undefined || row.count === 0) return [];
  const { likely_low_pct: low, likely_high_pct: high } = row;
  const range = low === null || high === null ? '?' : `${formatNumber(low, 'percent').slice(0, -1)}-${formatNumber(high, 'percent')}`;
  const label = `Queue: ${row.count} ${row.count === 1 ? itemWords.item : itemWords.items}, likely`;
  const tail = `${range} of 7d`;
  const line = `${label} ${tail}`;
  return line.length <= width ? [text(line)] : [text(label), text(`  ${tail}`)];
};
