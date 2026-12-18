import { printable } from '../cli/output.js';
import type { Deps } from '../core/deps.js';
import { homeTrustWords, localFileModes, privateFile } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { freshSessionPrefix } from './argv.js';

/** Open the question in the owner's terminal. This local record says only that the program exited with code 0. */
export const runHomeTrust = async (deps: Deps, home: string, agent: string): Promise<void> => {
  const { stateDir, runtimeDir, homeTrustFile } = layoutOf(home);
  const label = printable(home);
  const warn = (): void => deps.warn(homeTrustWords.remedy(label, agent));
  const state = await deps.fs.lstat(stateDir);
  if (!state.ok || state.value !== 'dir') return warn();
  const runtime = await deps.fs.lstat(runtimeDir);
  if (!runtime.ok || (runtime.value !== 'dir' && runtime.value !== null)) return warn();
  const record = await deps.fs.lstat(homeTrustFile);
  if (!record.ok) return warn();
  if (record.value === 'file') return;
  if (record.value !== null || !deps.stdinIsTTY || !deps.stdoutIsTTY) return warn();

  const notice = await deps.writeStdout(`${homeTrustWords.notice(label)}\n`);
  if (!notice.ok) return warn();
  const [command, ...prefix] = freshSessionPrefix;
  const end = await deps.runAttached(command, [...prefix, agent, '/exit'], { cwd: home });
  if (end.kind !== 'code' || end.code !== 0) return warn();

  // Check again after the attached run, because the owner can leave the question open.
  const current = await deps.fs.lstat(stateDir);
  if (!current.ok || current.value !== 'dir') return warn();
  const made = await deps.fs.mkdirOne(runtimeDir, privateFile.folderMode);
  if (!made.ok) return warn();
  const saved = await deps.fs.writeTextAtomic(homeTrustFile, '0\n', stateDir, localFileModes.private);
  if (!saved.ok) warn();
};
