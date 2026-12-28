import { visibleLine } from '../cli/output.js';
import { isRecord } from '../migrate/inspect.js';
import { boardKeys } from '../names.js';
import { parseJsonText } from '../state/load.js';

/**
 * The queue rows of a board file. Earlier versions of the program wrote them. Each write keeps the queue key with its rows, and
 * `upgrade` prints the open rows. No other command reads them.
 */

/** The ids of the closed items of the board. A setup with no closed state has none. */
const closedIdsOf = (items: unknown, closed: string | undefined): ReadonlySet<unknown> =>
  new Set((Array.isArray(items) ? items : []).flatMap((item: unknown): unknown[] =>
    closed !== undefined && isRecord(item) && item[boardKeys.status] === closed ? [item[boardKeys.id]] : []));

/** The queue rows that are open, as they are stored. A row is closed only when it lists items and each of them is closed. */
export const openQueueRowsOf = (boardText: string, queueKey: string, closed: string | undefined): readonly unknown[] => {
  const top = parseJsonText(boardText);
  if (!top.ok || !isRecord(top.value)) return [];
  const rows = top.value[queueKey];
  const closedIds = closedIdsOf(top.value[boardKeys.items], closed);
  return (Array.isArray(rows) ? rows : []).filter((row: unknown) => {
    const items = isRecord(row) ? row[boardKeys.items] : undefined;
    return !(Array.isArray(items) && items.length > 0 && items.every((id) => closedIds.has(id)));
  });
};

const valueText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return JSON.stringify(value);
  return value.length === 0 ? 'none' : value.join(', ');
};

/** One row on one line: its name, then each other key with its value. */
export const queueRowLine = (row: unknown): string => {
  if (!isRecord(row)) return visibleLine(valueText(row));
  const { [boardKeys.name]: name = 'no name', ...rest } = row;
  const parts = Object.entries(rest).map(([key, value]) => `${key}: ${valueText(value)}`);
  return visibleLine([valueText(name), ...parts].join('; '));
};
