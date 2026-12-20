import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { userFileLock } from '../core/private-file.js';
import { processStartOf } from '../core/process-start.js';
import { ok } from '../core/result.js';
import { withFolderLock } from '../core/safe-write.js';
import { commandLines, commandText, privateFile, usageNames as names } from '../names.js';
import { boardAtHead } from '../state/head-board.js';
import { layoutOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { sourceOf, writeHomeTag, type HomeTag } from './usage-key.js';
import { meterIsBusy, runMeter, supportedUsageTarget, type UsageCall } from './usage-target.js';

interface BuiltSource {
  readonly payload: object;
  readonly notes: readonly string[];
}

type BuildSource = (deps: Deps, tag: HomeTag, home: string) => Promise<CliResult<BuiltSource>>;
export type UsageSourceBuilder = (committed: string) => CliResult<BuildSource>;

export type UsageSyncOutcome =
  | { readonly kind: 'synced'; readonly notes: readonly string[] }
  | { readonly kind: 'skipped'; readonly reason: 'busy' | 'unsupported' };

const syncLock = {
  ...userFileLock, attempts: 1, waitMs: 0,
  liveness: { startToleranceMs: 0 },
};
const count = z.number().int().nonnegative();
const syncAnswer = z.object({
  schema: z.literal(names.schema), ok: z.literal(true),
  data: z.object({
    windows: count, open: count,
    refused: z.object({ windows: z.literal(0), open: z.literal(0), features: z.literal(0) }).optional(),
  }),
});
const syncDeadline = () => failure('Usage sync did not finish in time.');

const sendSource = async (
  deps: Deps, home: string, readSource: UsageSourceBuilder, target: UsageCall, signal?: AbortSignal,
): Promise<CliResult<UsageSyncOutcome>> => {
  if (signal?.aborted === true) return syncDeadline();
  const board = await boardAtHead(deps, layoutOf(home).stateDir, true);
  if (!board.ok || board.value.kind !== 'text') {
    return failure(
      'Cannot read the committed board. No source was sent.',
      `Check the board state. Then run "${commandText(commandLines.usageRefresh)}".`,
    );
  }
  const build = readSource(board.value.text);
  if (!build.ok) return build;
  if (signal?.aborted) return syncDeadline();
  const tag = await writeHomeTag(deps, home);
  if (!tag.ok) return tag;
  const source = sourceOf(tag.value);
  if (!source.ok) return failure('The meter source name is invalid. No source was sent.');
  const built = await build.value(deps, tag.value, home);
  if (!built.ok) return built;
  const input = JSON.stringify(built.value.payload);
  if (Buffer.byteLength(input) > names.syncMaxBytes) {
    return failure(
      'The meter source is too large. No source was sent.',
      `Reduce the source size. Then run "${commandText(commandLines.usageRefresh)}".`,
    );
  }
  const ran = await runMeter(deps, target, ['tasks', 'sync-source', source.value], input, signal, names.syncTimeoutMs);
  const json = ran.ok ? parseJsonText(ran.value.stdout) : null;
  if (ran.ok && json?.ok === true && meterIsBusy(ran.value, json.value)) return ok({ kind: 'skipped', reason: 'busy' });
  if (!ran.ok || ran.value.exitCode !== 0 || json?.ok !== true || !syncAnswer.safeParse(json.value).success) {
    return failure(
      'Tokenmeter did not accept the source.',
      `Check the meter and its data folder. Then run "${commandText(commandLines.usageRefresh)}".`,
    );
  }
  return ok({ kind: 'synced', notes: built.value.notes });
};

/** Call after the board commit and outside its state lock. Never collect here. */
export const syncUsage = async (
  deps: Deps, home: string, readSource: UsageSourceBuilder, target: UsageCall, signal?: AbortSignal,
): Promise<CliResult<UsageSyncOutcome>> => {
  try {
    const supported = await supportedUsageTarget(deps, target);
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
    }, syncLock, () => sendSource(deps, home, readSource, supported, signal), {
      liveness: { ownStartMs: start.value }, onHeld: () => ok({ kind: 'skipped', reason: 'busy' }),
    });
  } catch {
    return failure(
      'Cannot finish the meter sync.',
      `Check the board and the meter. Then run "${commandText(commandLines.usageRefresh)}".`,
    );
  }
};
