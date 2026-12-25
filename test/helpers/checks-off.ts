import type { Deps } from '../../src/core/deps.js';
import { guardValues } from '../../src/names.js';

/** The deps on which the checks of these guard ids do not run, for a test of a rule that such a check hides. */
export const withChecksOff = <T extends Deps>(deps: T, ids: readonly string[]): T => ({
  ...deps,
  guards: { read: async () => Object.fromEntries(ids.map((id) => [id, guardValues.off])) },
});
