import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { commandLines, commandText } from '../names.js';

export interface UsageDeadline {
  readonly at: number;
  readonly message: string;
}

type TimedWork<T> = (deps: Deps, signal: AbortSignal) => Promise<CliResult<T>>;

export const withinUsageDeadline = async <T>(
  deps: Deps, limit: UsageDeadline, work: TimedWork<T>, parent?: AbortSignal,
): Promise<CliResult<T>> => {
  const controller = new AbortController();
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal]);
  const remaining = () => limit.at - deps.now().getTime();
  const expired = () => signal.aborted || remaining() <= 0;
  const late = () => failure(limit.message, `Run "${commandText(commandLines.usageRefresh)}" again.`);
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
