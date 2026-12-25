import { relative } from 'node:path';
import type { CliResult } from '../cli/errors.js';
import { requireHookTarget } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands } from '../names.js';
import { coordinatorSettingsOf, settleSessionSettings } from '../state/session-settings.js';

/**
 * The hook settings of the coordinator folder in `init`. The check of their target comes before the first write of the command,
 * like every other check. The write comes last, because the coordinator folder exists then.
 */

/** Stop before the first write when the settings file can not get the entries later. */
export const checkHookTarget = (deps: Deps, home: string, idleCompaction: boolean): Promise<CliResult<void>> =>
  requireHookTarget(deps, coordinatorSettingsOf(home, commands.init, idleCompaction));

/** Write the hook settings, after the last write of the command. The value is the file, relative to the factory folder, or nothing when it was in place. */
export const writeHookSettings = async (deps: Deps, home: string, idleCompaction: boolean): Promise<CliResult<readonly string[]>> => {
  const done = await settleSessionSettings(deps, coordinatorSettingsOf(home, commands.init, idleCompaction));
  if (!done.ok) return done;
  return ok(done.value.kind === 'written' ? [relative(home, done.value.file)] : []);
};
