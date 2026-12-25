import { failure } from '../../src/cli/errors.js';
import { ok } from '../../src/core/result.js';
import type { WorkHost } from '../../src/recipes/entry.js';

export type WorkHostCall = { [K in keyof WorkHost]: readonly [K, ...Parameters<WorkHost[K]>] }[keyof WorkHost];

export interface FakeWorkHost {
  readonly work: WorkHost;
  readonly calls: readonly WorkHostCall[];
}

/** Each override supplies one step result. The log lists every call, also when the step refuses. */
export const fakeWorkHost = (overrides: Partial<WorkHost> = {}): FakeWorkHost => {
  const calls: WorkHostCall[] = [];
  return {
    calls,
    work: {
      project: (id) => {
        calls.push(['project', id]);
        return overrides.project?.(id) ?? failure('the test gives no project');
      },
      find: async (query) => {
        calls.push(['find', query]);
        return overrides.find?.(query) ?? ok({ kind: 'lookup', cause: 'no item matches the reference or head branch' });
      },
      facts: async (target) => {
        calls.push(['facts', target]);
        return overrides.facts?.(target) ?? failure('the test gives no work facts');
      },
      record: async (target) => {
        calls.push(['record', target]);
        return overrides.record?.(target) ?? failure('the test gives no record result');
      },
      writeEvent: async (event) => {
        calls.push(['writeEvent', event]);
        return overrides.writeEvent?.(event) ?? failure('the test gives no event write result');
      },
    },
  };
};
