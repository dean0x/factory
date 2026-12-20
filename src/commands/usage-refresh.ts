import { z } from 'zod';
import { usageSourceOf } from '../board/usage-source.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, roles, schemaIds, usageNames as names } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { parseJsonText } from '../state/load.js';
import { syncUsage } from '../workers/usage-sync.js';
import { meterIsBusy, resolveUsageTarget, runMeter, supportedUsageTarget, type UsageCall, type UsageTargetOptions } from '../workers/usage-target.js';
import { openNodeConfig } from './board-open.js';

interface RefreshOptions extends UsageTargetOptions {
  readonly home: string | undefined;
}

type RefreshState = 'collected' | 'busy' | 'unsupported' | 'not_due';
const resultLines: Readonly<Record<RefreshState, string>> = {
  collected: 'Usage refreshed.',
  busy: `Usage refresh skipped. The meter or this ${roles.node} is busy.`,
  unsupported: `Usage refresh skipped. Use ${names.program} 0.${names.syncMinMinor}.0 or newer.`,
  not_due: 'Usage refresh skipped. Usage is current.',
};
const refreshHint = 'Check the meter and its data folder before you refresh again.';

interface Deadline {
  readonly at: number;
  readonly message: string;
}

type TimedWork<T> = (deps: Deps, signal: AbortSignal) => Promise<CliResult<T>>;
const within = async <T>(deps: Deps, limit: Deadline, work: TimedWork<T>, parent?: AbortSignal): Promise<CliResult<T>> => {
  const controller = new AbortController();
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]);
  const remaining = () => limit.at - deps.now().getTime();
  const expired = () => signal.aborted || remaining() <= 0;
  const late = () => failure(limit.message, refreshHint);
  if (expired()) return late();
  const timed: Deps = {
    ...deps,
    run: (program, args, options) => {
      const left = remaining();
      if (signal.aborted || left <= 0) return Promise.resolve(late());
      return deps.run(program, args, {
        ...options, timeoutMs: Math.min(left, options?.timeoutMs ?? left), processGroup: true, signal,
      });
    },
  };
  try {
    return await Promise.race([
      deps.sleep(remaining(), signal).then(late),
      work(timed, signal).then((result) => expired() ? late() : result),
    ]);
  } finally {
    controller.abort();
  }
};

const phaseLimit = (deps: Deps, whole: Deadline, ms: number, message: string): Deadline => {
  const at = deps.now().getTime() + ms;
  return at < whole.at ? { at, message } : whole;
};

const collectAnswer = z.object({ schema: z.literal(names.schema), ok: z.literal(true), data: z.union([
  z.strictObject({ skipped: z.literal(true) }),
  z.object({ at: z.number().int().positive(), state: z.enum(['ok', 'counting']), progress_pct: z.number().min(0).max(100) }),
]) });

const collect = async (deps: Deps, call: UsageCall, signal: AbortSignal): Promise<CliResult<RefreshState>> => {
  const target = await supportedUsageTarget(deps, call);
  if (target === null) return ok('unsupported');
  const ran = await runMeter(deps, target, ['collect', '--min-age', String(names.collectMinAgeSeconds)], '', signal, names.collectTimeoutMs);
  const json = ran.ok ? parseJsonText(ran.value.stdout) : null;
  if (ran.ok && json?.ok === true) {
    if (meterIsBusy(ran.value, json.value)) return ok('busy');
    if (ran.value.exitCode === 0) {
      const parsed = collectAnswer.safeParse(json.value);
      if (parsed.success) return ok('skipped' in parsed.data.data ? 'not_due' : 'collected');
    }
  }
  return failure('Tokenmeter did not complete collect.', refreshHint);
};

const outputOf = (state: RefreshState, warnings: readonly string[] = []): CliResult<CommandOutput> => ok({
  lines: [{ level: 'text', text: resultLines[state] }], json: { schema: schemaIds.usageRefresh, state }, warnings, failed: false,
});

export const runUsageRefresh = async (deps: Deps, options: RefreshOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const call = resolveUsageTarget(options);
  if (!call.ok) return call;
  const whole = { at: deps.now().getTime() + names.refreshTimeoutMs, message: 'Usage refresh did not finish in time.' };
  return within(deps, whole, async (timed, signal) => {
    const node = await openNodeConfig(timed, options.home, registry, commands.usage);
    if (!node.ok) return node;
    const { home, config } = node.value;
    const synced = await within(deps, phaseLimit(deps, whole, names.syncTimeoutMs, 'Usage sync did not finish in time.'),
      (stage, phaseSignal) => syncUsage(stage, home, usageSourceOf(config), options, phaseSignal), signal);
    if (!synced.ok) return synced;
    if (synced.value.kind === 'skipped') return outputOf(synced.value.reason);
    const counted = await within(deps, phaseLimit(deps, whole, names.collectTimeoutMs, 'Tokenmeter collect did not finish in time.'),
      (stage, phaseSignal) => collect(stage, call.value, phaseSignal), signal);
    return counted.ok ? outputOf(counted.value, synced.value.notes) : counted;
  });
};
