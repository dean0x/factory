import { z } from 'zod';
import type { BoardItem } from '../board/contract.js';
import { parseBoard, type BoardDoc } from '../board/files.js';
import { readTaskAssignment, readTaskWindows, taskHorizonOf } from '../board/task-windows.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { userFileLock } from '../core/private-file.js';
import { processStartOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { privateFile, usageNames as names } from '../names.js';
import { queueKeyOf } from '../recipes/index.js';
import { boardAtHead } from '../state/head-board.js';
import { layoutOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { withFolderLock } from '../core/safe-write.js';
import { workCopyOf } from './registry.js';
import { keyOf, meterLabelSchema, sourceOf, writeHomeTag, type HomeTag } from './usage-key.js';
import { meterIsBusy, resolveUsageTarget, runMeter, supportedUsageTarget, type UsageCall, type UsageTargetOptions } from './usage-target.js';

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
interface SourcePayload {
  readonly windows: readonly TaskWindow[];
  readonly open: readonly OpenTask[];
}
interface BuiltUsageSync {
  readonly payload: SourcePayload;
  readonly notes: readonly string[];
}

const tagsOf = (stage: unknown, project: unknown): Tags => ({
  ...(meterLabelSchema.safeParse(stage).success && typeof stage === 'string' ? { stage } : {}),
  ...(meterLabelSchema.safeParse(project).success && typeof project === 'string' ? { project } : {}),
});

const overCap = (cap: number, kind: string) =>
  failure(`There are more than ${cap} ${kind}. No source was sent.`, 'Reduce the source size before you sync again.');

/** The full source or a refusal. An invalid key has no other form. */
export const buildUsageSync = (
  tag: HomeTag, items: readonly BoardItem[], closed: string | undefined, home: string, now: Date,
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
      open.push({ key: key.value, tags: tagsOf(item.stage, assignment.value?.project ?? item.record.project) });
    }
    const history = readTaskWindows(item);
    if (!history.ok) return history;
    for (const { project, worker, start, end, stage } of history.value) {
      if (Date.parse(end) < horizon) continue;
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

export type UsageSyncOutcome =
  | { readonly kind: 'synced'; readonly notes: readonly string[] }
  | { readonly kind: 'skipped'; readonly reason: 'busy' | 'unsupported' };

const syncLock = {
  ...userFileLock, attempts: 1, waitMs: 0,
  liveness: { startToleranceMs: 0 },
};
const syncAnswer = z.object({ schema: z.literal(names.schema), ok: z.literal(true), data: z.object({}) });
const syncDeadline = () => failure('Usage sync did not finish in time.');

const committedBoard = async (deps: Deps, stateDir: string, config: FactoryConfig): Promise<CliResult<BoardDoc>> => {
  const board = await boardAtHead(deps, stateDir, true);
  if (!board.ok || board.value.kind !== 'text') {
    return failure('Cannot read the committed board. No source was sent.', 'Check the board state before you sync again.');
  }
  return parseBoard(board.value.text, queueKeyOf(config.entry));
};

const sendSource = async (
  deps: Deps, home: string, config: FactoryConfig, target: UsageCall, signal?: AbortSignal,
): Promise<CliResult<UsageSyncOutcome>> => {
  if (signal?.aborted === true) return syncDeadline();
  const board = await committedBoard(deps, layoutOf(home).stateDir, config);
  if (!board.ok) return board;
  if (signal?.aborted) return syncDeadline();
  const tag = await writeHomeTag(deps, home);
  if (!tag.ok) return tag;
  const source = sourceOf(tag.value);
  if (!source.ok) return failure('The meter source name is invalid. No source was sent.');
  const built = buildUsageSync(tag.value, board.value.items, config.core.board?.closed, home, deps.now());
  if (!built.ok) return built;
  const input = JSON.stringify(built.value.payload);
  if (Buffer.byteLength(input) > names.syncMaxBytes) {
    return failure('The meter source is too large. No source was sent.', 'Reduce the source size before you sync again.');
  }
  const ran = await runMeter(deps, target, ['tasks', 'sync-source', source.value], input, signal, names.syncTimeoutMs);
  const json = ran.ok ? parseJsonText(ran.value.stdout) : null;
  if (ran.ok && json?.ok === true && meterIsBusy(ran.value, json.value)) return ok({ kind: 'skipped', reason: 'busy' });
  if (!ran.ok || ran.value.exitCode !== 0 || json?.ok !== true || !syncAnswer.safeParse(json.value).success) {
    return failure('Tokenmeter did not accept the source.', 'Check the meter and its data folder before you sync again.');
  }
  return ok({ kind: 'synced', notes: built.value.notes });
};

/** Call after the board commit and outside its state lock. Never collect here. */
export const syncUsage = async (
  deps: Deps, home: string, config: FactoryConfig, options: UsageTargetOptions = {}, signal?: AbortSignal,
): Promise<CliResult<UsageSyncOutcome>> => {
  const call = resolveUsageTarget(options);
  if (!call.ok) return call;
  try {
    const supported = await supportedUsageTarget(deps, call.value);
    if (supported === null) return ok({ kind: 'skipped', reason: 'unsupported' });
    const layout = layoutOf(home);
    const state = await deps.fs.lstat(layout.stateDir);
    if (!state.ok || state.value !== 'dir') return failure('Cannot use the state folder. No source was sent.');
    const start = await processStartOf(deps, deps.pid);
    if (!start.ok) return failure('Cannot check the sync process. No source was sent.');
    if (signal?.aborted) return syncDeadline();
    return await withFolderLock<UsageSyncOutcome>(deps, {
      parent: layout.stateDir, folder: layout.runtimeDir, name: 'usage-sync',
      mode: privateFile.fileMode, folderMode: privateFile.folderMode,
    }, syncLock, () => sendSource(deps, home, config, supported), {
      liveness: { ownStartMs: start.value }, onHeld: () => ok({ kind: 'skipped', reason: 'busy' }),
    });
  } catch {
    return failure('Cannot finish the meter sync.', 'Check the board and the meter before you sync again.');
  }
};
