import type { guardValues } from '../names.js';

/** The value of a guard: its check is on, or it is off. */
export type GuardValue = (typeof guardValues)[keyof typeof guardValues];

/** Guard values by id. An absent value means on. */
export type GuardValues = Readonly<Record<string, GuardValue>>;

/** The guard values of one command line. */
export interface GuardSource {
  read(): Promise<GuardValues>;
}
