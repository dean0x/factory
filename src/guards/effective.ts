import type { Deps } from '../core/deps.js';
import { guardValues } from '../names.js';
import type { GuardSource, GuardValues } from './types.js';

/** An absent value means on. This constant has no file or environment dependency. */
export const allOn: GuardValues = Object.freeze({});

/** The one source of guard values: every guard is on, and it reads no file. */
export const allGuardsOn: GuardSource = Object.freeze({ read: async () => allOn });

/** The guard values that a caller with the deps gives as a parameter to a site that has none. */
export const guardValuesFor = (deps: Deps): Promise<GuardValues> => deps.guards.read();

/** True unless the values hold the guard off. */
export const isGuardOn = (values: GuardValues, id: string): boolean => values[id] !== guardValues.off;

/** `isGuardOn` for a site that has the deps. */
export const guardOn = async (deps: Deps, id: string): Promise<boolean> => isGuardOn(await guardValuesFor(deps), id);
