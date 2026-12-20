import { z } from 'zod';
import { usageSourceOf } from '../board/usage-source.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commandLines, commandText, commands, roles, schemaIds, usageNames as names } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { parseJsonText } from '../state/load.js';
import { syncUsage } from '../workers/usage-sync.js';
import { meterIsBusy, resolveUsageTarget, runMeter, supportedUsageTarget, type UsageCall, type UsageTargetOptions } from '../workers/usage-target.js';
import { openNodeConfig } from './board-open.js';
import { withinUsageDeadline, type UsageDeadline } from './usage-deadline.js';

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
const refreshHint = `Check the meter and its data folder. Then run "${commandText(commandLines.usageRefresh)}".`;

const phaseLimit = (deps: Deps, whole: UsageDeadline, ms: number, message: string): UsageDeadline => {
  const at = deps.now().getTime() + ms;
  return at < whole.at ? { ...whole, at, message } : whole;
};

const collectAnswer = z.object({ schema: z.literal(names.schema), ok: z.literal(true), data: z.union([
  z.strictObject({ skipped: z.literal(true) }),
  z.object({ at: z.number().int().positive(), state: z.enum(['ok', 'counting']), progress_pct: z.number().min(0).max(100) }),
]) });

const collectFailed = () => failure('Tokenmeter did not complete collect.', refreshHint);

const collect = async (deps: Deps, call: UsageCall, signal: AbortSignal): Promise<CliResult<RefreshState>> => {
  try {
    const target = await supportedUsageTarget(deps, call);
    if (target === null) return ok('unsupported');
    const args = ['collect', '--min-age', String(names.collectMinAgeSeconds)];
    const ran = await runMeter(deps, target, args, '', signal, names.collectTimeoutMs);
    if (!ran.ok) return collectFailed();
    const json = parseJsonText(ran.value.stdout);
    if (!json.ok) return collectFailed();
    if (meterIsBusy(ran.value, json.value)) return ok('busy');
    const parsed = collectAnswer.safeParse(json.value);
    if (ran.value.exitCode !== 0 || !parsed.success) return collectFailed();
    return ok('skipped' in parsed.data.data ? 'not_due' : 'collected');
  } catch {
    return collectFailed();
  }
};

const outputOf = (state: RefreshState, warnings: readonly string[] = []): CliResult<CommandOutput> => ok({
  lines: [{ level: 'text', text: resultLines[state] }], json: { schema: schemaIds.usageRefresh, state }, warnings, failed: false,
});

export const runUsageRefresh = async (deps: Deps, options: RefreshOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const call = resolveUsageTarget(options);
  if (!call.ok) return call;
  const whole = { at: deps.now().getTime() + names.refreshTimeoutMs, message: 'Usage refresh did not finish in time.' };
  return withinUsageDeadline(deps, whole, async (timed, signal) => {
    const node = await openNodeConfig(timed, options.home, registry, commands.usage);
    if (!node.ok) return node;
    const { home, config } = node.value;
    const synced = await withinUsageDeadline(deps, phaseLimit(deps, whole, names.syncTimeoutMs, 'Usage sync did not finish in time.'),
      (stage, phaseSignal) => syncUsage(stage, home, usageSourceOf(config), call.value, phaseSignal), signal);
    if (!synced.ok) return synced;
    if (synced.value.kind === 'skipped') return outputOf(synced.value.reason);
    const counted = await withinUsageDeadline(deps, phaseLimit(deps, whole, names.collectTimeoutMs, 'Tokenmeter collect did not finish in time.'),
      (stage, phaseSignal) => collect(stage, call.value, phaseSignal), signal);
    return counted.ok ? outputOf(counted.value, synced.value.notes) : counted;
  });
};
