import { exitCodeOf } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';

/**
 * The result of a run for its sessions that did not come back. `waiting` has one entry for each of them: true when its new pane
 * waits on a folder trust question or at another dialog. When all of them wait, the run is not ready (exit 3): the owner answers in
 * each pane. Any other fault keeps the common failure code. With no entry, the run did not fail.
 */
export const comeBackExit = (waiting: readonly boolean[]): Pick<CommandOutput, 'failed' | 'exitCode'> => {
  if (waiting.length === 0) return { failed: false };
  return { failed: true, ...(waiting.every(Boolean) ? { exitCode: exitCodeOf['not-ready'] } : {}) };
};
