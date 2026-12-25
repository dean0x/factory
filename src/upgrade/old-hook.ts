import { join } from 'node:path';
import type { CliResult } from '../cli/errors.js';
import type { OutLine } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { absoluteGitDirOf, GIT_ENTRY, stateConfigValue, unsetStateConfig } from '../core/git.js';
import { ok } from '../core/result.js';
import { dirs, oldStateHook } from '../names.js';

const { configKey, folder } = oldStateHook;
const HOOK_FOLDER = join(dirs.state, GIT_ENTRY, folder);

/** Whether the config file of the state repo names the hook folder of an earlier version. Any other value is a choice of the user. */
const namesOldHook = async (deps: Deps, stateDir: string): Promise<CliResult<boolean>> => {
  const value = await stateConfigValue(deps, stateDir, configKey);
  if (!value.ok) return value;
  if (value.value === null) return ok(false);
  const gitDir = await absoluteGitDirOf(deps, stateDir);
  return gitDir.ok ? ok(value.value === join(gitDir.value, folder)) : gitDir;
};

/**
 * Take the Git hook of an earlier version out of use: remove the setting that names its folder. The hook stops each manual commit
 * when its program is gone. The hook files stay on disk. `remove` false only names the step. The result is the line to print, or
 * null when there is nothing to do. A fault is a line of the level `warn`, and the command goes on.
 */
export const removeOldHook = async (deps: Deps, stateDir: string, remove: boolean): Promise<OutLine | null> => {
  const warning = (cause: string): OutLine => ({
    level: 'warn',
    text: `The check for an old Git hook of ${dirs.state} did not finish: ${cause}. Look at "git -C ${dirs.state} config --get-all ${configKey}".`,
  });
  const entry = await deps.fs.lstat(join(stateDir, GIT_ENTRY));
  if (!entry.ok) return warning(entry.error.message);
  if (entry.value === null) return null;
  const found = await namesOldHook(deps, stateDir);
  if (!found.ok) return warning(found.error.message);
  if (!found.value) return null;
  if (!remove) return { level: 'text', text: `remove the setting ${configKey} of ${dirs.state}, because it names the old Git hook in ${HOOK_FOLDER}` };
  const removed = await unsetStateConfig(deps, stateDir, configKey);
  if (!removed.ok) return warning(removed.error.message);
  // Git gives the same exit code for a setting with more than one value as for a setting that is not there.
  const left = await namesOldHook(deps, stateDir);
  if (!left.ok) return warning(left.error.message);
  if (left.value) return warning(`${configKey} has more than one value`);
  return { level: 'ok', text: `Removed the setting ${configKey} of ${dirs.state}. The old Git hook in ${HOOK_FOLDER} does not run now.` };
};
