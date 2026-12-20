import { failure, type CliResult } from '../cli/errors.js';
import type { BoardConfig, FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commandLines, commandText, usageNames as names } from '../names.js';
import { queueKeyOf } from '../recipes/index.js';
import { workCopyOf } from '../workers/registry.js';
import { keyOf, meterLabelSchema, type HomeTag } from '../workers/usage-key.js';
import type { UsageSourceBuilder } from '../workers/usage-sync.js';
import type { BoardItem } from './contract.js';
import { parseBoard } from './files.js';
import { readTaskAssignment, readTaskWindows, taskHorizonOf, taskWorkerOf, workerProjectOf } from './task-windows.js';

interface Tags {
  readonly stage?: string;
  readonly project?: string;
}
interface OpenTask {
  readonly key: string;
  readonly tags: Tags;
}
interface TaskWindow {
  readonly label: string;
  readonly start: string;
  readonly end: string;
  readonly match: { readonly folders: readonly [string] };
  readonly tags: Tags;
}
interface BuiltUsageSync {
  readonly payload: { readonly windows: readonly TaskWindow[]; readonly open: readonly OpenTask[] };
  readonly notes: readonly string[];
}

const tagsOf = (stage: unknown, project: unknown): Tags => ({
  ...(meterLabelSchema.safeParse(stage).success && typeof stage === 'string' ? { stage } : {}),
  ...(meterLabelSchema.safeParse(project).success && typeof project === 'string' ? { project } : {}),
});

const overCap = (cap: number, kind: string) => failure(
  `There are more than ${cap} ${kind}. No source was sent.`,
  `Reduce the source size. Then run "${commandText(commandLines.usageRefresh)}".`,
);

/** The full source or a refusal. An invalid key has no other form. */
export const buildUsageSync = (
  tag: HomeTag, items: readonly BoardItem[], closed: string | undefined, home: string, now: Date,
  projects?: ReadonlyMap<string, string>,
): CliResult<BuiltUsageSync> => {
  const horizon = taskHorizonOf(now);
  if (!Number.isFinite(horizon)) return failure('Cannot read the current month. No source was sent.');
  const windows: TaskWindow[] = [];
  const open: OpenTask[] = [];
  let openCount = 0;
  let skipped = false;
  for (const item of items) {
    const isOpen = item.status !== closed;
    if (isOpen && ++openCount > names.syncOpenCap) return overCap(names.syncOpenCap, 'open items');
    const key = keyOf(tag, item.id);
    if (!key.ok) {
      skipped = true;
      continue;
    }
    if (isOpen) {
      const assignment = readTaskAssignment(item);
      if (!assignment.ok) return assignment;
      const project = assignment.value?.project ?? projects?.get(item.id) ?? item.record.project;
      open.push({ key: key.value, tags: tagsOf(item.stage, project) });
    }
    const history = readTaskWindows(item);
    if (!history.ok) return history;
    for (const { project, worker, start, end, stage } of history.value) {
      const finished = Date.parse(end);
      if (finished < horizon || finished > now.getTime()) continue;
      if (windows.length >= names.syncWindowCap) return overCap(names.syncWindowCap, 'task windows');
      windows.push({
        label: key.value,
        start,
        end,
        match: { folders: [workCopyOf(home, project, worker)] },
        tags: tagsOf(stage, project),
      });
    }
  }
  return ok({ payload: { windows, open }, notes: skipped ? ['Some item keys are invalid. Tokenmeter did not get those items.'] : [] });
};

/** A worker can start after the assignment. Read its project once per snapshot. */
const projectsOf = async (deps: Deps, home: string, config: BoardConfig | undefined, items: readonly BoardItem[]) => {
  const byItem = new Map<string, string>();
  if (config?.worker_field === undefined) return byItem;
  const byWorker = new Map<string, string | undefined>();
  for (const item of items) {
    const worker = taskWorkerOf(item, config);
    if (worker === undefined) continue;
    const assignment = readTaskAssignment(item);
    if (!assignment.ok || assignment.value?.project !== undefined) continue;
    if (!byWorker.has(worker)) {
      if (byWorker.size >= names.syncOpenCap) break; // The builder refuses the whole source above this cap.
      byWorker.set(worker, await workerProjectOf(deps, home, worker));
    }
    const project = byWorker.get(worker);
    if (project !== undefined) byItem.set(item.id, project);
  }
  return byItem;
};

export const usageSourceOf = (config: FactoryConfig): UsageSourceBuilder => (text) => {
  const board = parseBoard(text, queueKeyOf(config.entry));
  if (!board.ok) return board;
  const { items } = board.value;
  return ok(async (deps, tag, home) => {
    const projects = await projectsOf(deps, home, config.core.board, items);
    return buildUsageSync(tag, items, config.core.board?.closed, home, deps.now(), projects);
  });
};
