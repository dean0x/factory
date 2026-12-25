import { relative } from 'node:path';
import { holdsBlockMarker } from '../blocks/managed.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { leadsToUserClaudeFolder } from '../core/paths.js';
import { err, ok, type Result } from '../core/result.js';
import { commandText, maxSetupTextBytes, setupFaults, type CommandText } from '../names.js';
import type { SetupTexts } from '../templates/types.js';
import type { Layout } from './layout.js';

/** Why a setup file gives no text. Each fault has its words in `setupFaults`. */
export type SetupFault = keyof typeof setupFaults;

/** The file and its fault as a part of a sentence. `shown` is the path of the file from the factory folder. */
export const setupFaultText = (shown: string, fault: SetupFault): string => `${shown} ${setupFaults[fault]}`;

/** The text with LF line ends. */
export const withLineFeeds = (text: string): string => text.replace(/\r\n?/g, '\n');

/**
 * The text of one setup file with LF line ends, or null when the file is absent. The file can be a link, but not one into the user
 * settings folder of Claude Code: that is a fault, and nothing is read there. The read is bounded. A text that is not UTF-8 is a
 * fault. So is a text with a managed-block marker, because a marker in the body of a block would break the parse of the block.
 */
export const readSetupText = async (deps: Deps, path: string): Promise<Result<string | null, SetupFault>> => {
  const named = await deps.fs.lstat(path);
  if (!named.ok) return err('readFailed');
  if (named.value === null) return ok(null);
  if (await leadsToUserClaudeFolder(deps, path)) return err('claudeFolder');
  const info = await deps.fs.statInfo(path);
  if (!info.ok) return err('readFailed');
  if (info.value === null) return ok(null);
  if (info.value.kind !== 'file') return err('readFailed');
  if (info.value.size > maxSetupTextBytes) return err('tooLarge');
  const read = await deps.fs.readTextLimited(path, maxSetupTextBytes, 'fatal');
  if (!read.ok) {
    // The strict read does not tell a wrong byte from a read that failed. A lenient read of the same file does.
    const lenient = await deps.fs.readTextLimited(path, maxSetupTextBytes);
    return err(lenient.ok ? 'notUtf8' : 'readFailed');
  }
  return holdsBlockMarker(read.value) ? err('blockMarker') : ok(withLineFeeds(read.value));
};

/** As `readSetupText`, for a command: a fault is an error (exit 1) that names the file, and a remedy line that names `command`. */
export const readSetupFile = async (
  deps: Deps,
  layout: Layout,
  path: string,
  command: CommandText,
): Promise<CliResult<string | null>> => {
  const read = await readSetupText(deps, path);
  if (read.ok) return read;
  const shown = relative(layout.home, path);
  return failure(setupFaultText(shown, read.error), `Correct ${shown}, then run "${commandText(command)}" again.`);
};

/** The text for a block: null when the file is absent or holds nothing but white space. */
export const renderableSetupText = (text: string | null): string | null => (text === null || text.trim() === '' ? null : text);

/** The setup texts of a factory folder as the blocks need them. A file that is absent or empty gives null. */
export const readSetupTexts = async (deps: Deps, layout: Layout, command: CommandText): Promise<CliResult<SetupTexts>> => {
  const coordinator = await readSetupFile(deps, layout, layout.setupCoordinatorFile, command);
  if (!coordinator.ok) return coordinator;
  const worker = await readSetupFile(deps, layout, layout.setupWorkerFile, command);
  if (!worker.ok) return worker;
  return ok({ coordinator: renderableSetupText(coordinator.value), worker: renderableSetupText(worker.value) });
};
