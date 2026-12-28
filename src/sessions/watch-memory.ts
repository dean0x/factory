import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { changePrivateFile, readPrivateText, userStatePathOf } from '../core/private-file.js';
import { err, ok } from '../core/result.js';
import { watchMemoryFiles } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { LiveSession } from './live.js';

const maxBytes = 1_048_576;
const panePattern = /^%[0-9]{1,10}$/;
const markState = z.enum(['seen', 'ready', 'done', 'waits']);
const markSchema = z.object({
  state: markState,
  atMs: z.number().int().nullable(),
});
const memorySchema = z.record(z.string().regex(/^(?:%[0-9]{1,10}|-):[1-9][0-9]{0,9}$/), markSchema);
export type WatchMarkState = z.infer<typeof markState>;
export type WatchMark = Readonly<z.infer<typeof markSchema>>;
type Marks = ReadonlyMap<string, WatchMark>;

export const watchKey = ({ paneId, pid }: LiveSession): string => `${paneId ?? '-'}:${pid}`;

export const watchMemoryPath = (deps: Deps, pane: string, parent: number): string | null =>
  userStatePathOf(deps, panePattern.test(pane) ? watchMemoryFiles.pane(pane.slice(1)) : watchMemoryFiles.parent(parent));

const parseMarks = (text: string | null): Marks | null => {
  if (text === null) return null;
  const json = parseJsonText(text);
  if (!json.ok) return null;
  const parsed = memorySchema.safeParse(json.value);
  return parsed.success ? new Map(Object.entries(parsed.data)) : null;
};

export const readWatchMemory = async (deps: Deps, path: string): Promise<Marks | null> => {
  const read = await readPrivateText(deps, path, maxBytes);
  return read.ok ? parseMarks(read.value) : null;
};

export interface WatchUpdates {
  readonly seed: Marks | null;
  readonly reports: Marks;
  /** Remove only these rows, and only if another watch did not change them. */
  readonly gone: Marks;
}

export const saveWatchMemory = async (deps: Deps, path: string, updates: WatchUpdates): Promise<CliResult<void>> => {
  if (updates.seed === null && updates.reports.size === 0 && updates.gone.size === 0) return ok(undefined);
  const saved = await changePrivateFile(deps, path, maxBytes, async (text) => {
    const rows = new Map(parseMarks(text));
    for (const [key, gone] of updates.gone) {
      const mark = rows.get(key);
      if (mark?.state === gone.state && mark.atMs === gone.atMs) rows.delete(key);
    }
    for (const [key, seed] of updates.seed ?? []) {
      if (!rows.has(key) && !updates.gone.has(key)) rows.set(key, seed);
    }
    for (const [key, report] of updates.reports) {
      const mark = rows.get(key);
      if (mark?.atMs != null && (report.atMs === null || report.atMs < mark.atMs)) continue;
      rows.set(key, report);
    }
    const next = JSON.stringify(Object.fromEntries(rows));
    return Buffer.byteLength(next) < maxBytes ? ok(`${next}\n`) : err('the watch memory is full');
  });
  return saved.ok ? saved : failure('cannot save the watch memory');
};
