import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Sandbox } from '../integration/harness.js';

/** The hook files that earlier versions wrote in the state repo. */
const HOOK_FILES = ['pre-commit', 'pre-merge-commit', 'pre-applypatch'] as const;

/** The text of the hook of the earlier versions, with the paths of node and of the program in it. */
const hookText = (node: string, script: string): string => `#!/bin/sh
# Written by factory from the text of the package. Git does not track this file. Run "factory upgrade" to write it again.
if [ ! -x '${node}' ] || [ ! -f '${script}' ]; then
  printf '%s\\n' 'factory: the program of the delete guard is not there. Run "factory upgrade" to write the guard again.' >&2
  exit 1
fi
exec '${node}' '${script}' state guard
`;

/**
 * Put the Git hook of an earlier version in a state repo: the hook files that start `script`, and the setting that names their
 * folder. The result is that folder.
 */
export const writeOldStateHook = async (box: Sandbox, stateDir: string, script: string): Promise<string> => {
  const folder = join(await realpath(stateDir), '.git', 'factory-guard');
  await mkdir(folder);
  for (const name of HOOK_FILES) {
    await writeFile(join(folder, name), hookText(process.execPath, script));
    await chmod(join(folder, name), 0o755);
  }
  const set = await box.git(stateDir, ['config', '--local', 'core.hooksPath', folder]);
  if (set.code !== 0) throw new Error(set.stderr);
  return folder;
};
