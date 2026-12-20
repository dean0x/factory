import { usageSourceOf } from '../board/usage-source.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { commandLines, commandText, usageNames } from '../names.js';
import { syncUsage } from '../workers/usage-sync.js';
import type { UsageCall } from '../workers/usage-target.js';
import { withinUsageDeadline } from './usage-deadline.js';

/** An item or worker change has succeeded. Sync does not change that result. */
export const syncUsageAfterChange = async (deps: Deps, home: string, config: FactoryConfig, target: UsageCall): Promise<void> => {
  const message = 'Usage sync did not finish in time.';
  const failed = `Cannot sync usage. Run ${commandText(commandLines.usageRefresh)} for details.`;
  // A lock recovery can also give a warning. Report only the most useful note.
  let note: string | undefined;
  const quiet = { ...deps, warn: (warning: string) => { note ??= warning; } };
  try {
    const result = await withinUsageDeadline(quiet, { at: deps.now().getTime() + usageNames.syncTimeoutMs, message },
      (timed, signal) => syncUsage(timed, home, usageSourceOf(config), target, signal));
    if (!result.ok) note = result.error.message === message ? message : failed;
    else if (result.value.kind === 'synced') note = result.value.notes[0] ?? note;
  } catch {
    note = failed;
  }
  if (note !== undefined) deps.warn(note);
};
