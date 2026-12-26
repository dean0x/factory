import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { slug } from '../config/primitives.js';
import type { BoardConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { boardKeys, commandLines, commandText, usageNames } from '../names.js';
import { readWorkerRecord, workerProjectOf as projectOfRecord } from '../workers/registry.js';
import type { BoardItem } from './contract.js';
import type { BoardDoc } from './files.js';
import { storedTimeOf } from './stored-time.js';

const time = z.string().refine((value) => storedTimeOf(value) !== null);
const assignment = z.strictObject({ worker: slug, start: time, project: slug.optional() });
const window = assignment.extend({ project: slug, end: time, stage: z.string().nullable() })
  .refine(({ start, end }) => start < end);
const windows = z.array(window).default([]);
type StoredAssignment = z.output<typeof assignment>;
export type StoredTaskWindow = z.output<typeof window>;

const invalidTask = () => failure(
  'The board has invalid task times.',
  `Check the task fields of the board item. Then run "${commandText(commandLines.usageRefresh)}".`,
);

export const readTaskWindows = (item: BoardItem): CliResult<readonly StoredTaskWindow[]> => {
  const parsed = windows.safeParse(item.record[boardKeys.taskWindows]);
  return parsed.success ? ok(parsed.data) : invalidTask();
};

export const readTaskAssignment = (item: BoardItem): CliResult<StoredAssignment | undefined> => {
  const parsed = assignment.optional().safeParse(item.record[boardKeys.taskAssignment]);
  return parsed.success ? ok(parsed.data) : invalidTask();
};

export const taskHorizonOf = (now: Date): number =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1 - usageNames.syncHorizonDays);

export const taskWorkerOf = (item: BoardItem | undefined, config: BoardConfig): string | undefined => {
  if (item === undefined || item.status === config.closed || config.worker_field === undefined) return undefined;
  const worker = slug.safeParse(item.record[config.worker_field]);
  return worker.success ? worker.data : undefined;
};

export const workerProjectOf = async (deps: Deps, home: string, worker: string): Promise<string | undefined> => {
  const record = await readWorkerRecord(deps, home, worker);
  return record.ok && record.value.state === 'valid' ? (projectOfRecord(record.value.record) ?? undefined) : undefined;
};

const changeAssignment = async (
  deps: Deps, home: string, config: BoardConfig, before: BoardItem | undefined, after: BoardItem, now: Date,
): Promise<CliResult<BoardItem['record']>> => {
  const from = taskWorkerOf(before, config);
  const to = taskWorkerOf(after, config);
  if (from === to) return ok(after.record);
  const at = now.toISOString();
  const next = { ...after.record };
  const active = readTaskAssignment(after);
  if (!active.ok) return active;
  delete next[boardKeys.taskAssignment];
  if (from !== undefined && active.value?.worker === from && active.value.start < at) {
    // Keep the registry's project from assignment time, or get it once the worker exists.
    const project = active.value.project ?? await workerProjectOf(deps, home, from);
    if (project !== undefined) {
      const past = readTaskWindows(after);
      if (!past.ok) return past;
      const horizon = taskHorizonOf(now);
      next[boardKeys.taskWindows] = [
        ...past.value.filter(({ end }) => Date.parse(end) >= horizon),
        { worker: from, project, start: active.value.start, end: at, stage: before?.stage ?? null },
      ];
    }
  }
  if (to !== undefined) {
    const project = await workerProjectOf(deps, home, to);
    next[boardKeys.taskAssignment] = { worker: to, start: at, ...(project === undefined ? {} : { project }) };
  }
  return ok(next);
};

/** The board edit owner calls this under its lock, before the board write. */
export const trackTaskWindows = async (
  deps: Deps, home: string, config: BoardConfig, before: BoardDoc, after: BoardDoc,
): Promise<CliResult<BoardDoc['top']>> => {
  const byId = new Map(before.items.map((item) => [item.id, item]));
  const items: BoardItem['record'][] = [];
  let changed = false;
  const now = deps.now();
  for (const item of after.items) {
    const next = await changeAssignment(deps, home, config, byId.get(item.id), item, now);
    if (!next.ok) return next;
    if (next.value !== item.record) changed = true;
    items.push(next.value);
  }
  return ok(changed ? { ...after.top, [boardKeys.items]: items } : after.top);
};
