import { usageSourceOf } from '../board/usage-source.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { usageNames } from '../names.js';
import { syncUsage } from '../workers/usage-sync.js';
import { withinUsageDeadline } from './usage-deadline.js';

/** An item or worker change has succeeded. Sync does not change that result. */
export const syncUsageAfterChange = async (deps: Deps, home: string, config: FactoryConfig): Promise<void> => {
  const message = 'Usage sync did not finish in time.';
  const note = await (async () => {
    try {
      const result = await withinUsageDeadline(deps, { at: deps.now().getTime() + usageNames.syncTimeoutMs, message },
        (timed, signal) => syncUsage(timed, home, usageSourceOf(config), {}, signal));
      if (!result.ok) return result.error.message === message ? message : 'Cannot sync usage. Check tokenmeter and its data folder.';
      return result.value.kind === 'synced' ? result.value.notes[0] : undefined;
    } catch {
      return 'Cannot sync usage. Check tokenmeter and its data folder.';
    }
  })();
  if (note !== undefined) deps.warn(note);
};
