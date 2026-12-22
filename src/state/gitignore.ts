import { join } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import { displayLine, visibleLine } from '../cli/output.js';
import type { Deps, TextDecode } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commandText, dirs, files, maxFileBytes, shareListLabel, shareListWarning, type CommandName } from '../names.js';
import { droppedShareLines, withAddedLines, withShareList } from './files.js';
import type { Layout } from './layout.js';

/** A `.gitignore` as it is now, and as it is with the lines that the tool writes. */
export interface GitignoreTexts {
  /** The text of the file, or null when the file is not there. */
  readonly original: string | null;
  /** The new text. Every line that the tool does not write stays as it is. */
  readonly text: string;
}

export interface RootGitignoreTexts extends GitignoreTexts {
  readonly dropped: readonly string[];
}

/** The `.gitignore` of the state repo: the texts, and the lines that the new text adds to an existing file. */
export interface StateGitignoreTexts extends GitignoreTexts {
  readonly added: readonly string[];
}

/**
 * The text of a `.gitignore`, or null when the file is not there. `label` names the file for a person. A path that is not
 * a file and a file that is too large are errors (exit 1) with a remedy line.
 */
export const readGitignore = async (
  deps: Deps,
  path: string,
  label: string,
  command: CommandName,
  decode?: TextDecode,
): Promise<CliResult<string | null>> => {
  const kind = await deps.fs.stat(path);
  if (!kind.ok) return kind;
  if (kind.value !== null && kind.value !== 'file') {
    return failure(`${label} is not a file`, `Move it away, then run "${commandText(command)}" again.`);
  }
  return kind.value === 'file' ? deps.fs.readTextLimited(path, maxFileBytes, decode) : ok(null);
};

/**
 * Read the root `.gitignore` and make its text with the current share list. `init` and `upgrade` use this one function,
 * so both keep the lines of a person the same way. It writes nothing. A path that is not a file, a file that is too
 * large and a marker line with no pair are errors (exit 1) with a remedy line.
 */
export const rootGitignoreOf = async (
  deps: Deps,
  layout: Layout,
  command: CommandName,
): Promise<CliResult<RootGitignoreTexts>> => {
  const original = await readGitignore(deps, layout.gitignoreFile, files.gitignore, command, 'fatal');
  if (!original.ok) return original;
  const withList = withShareList(original.value);
  if (!withList.ok) {
    return failure(withList.error, `Remove the marker lines from ${files.gitignore}, then run "${commandText(command)}" again.`);
  }
  return ok({ original: original.value, text: withList.value, dropped: droppedShareLines(original.value) });
};

/** Owner lines are shown only in a local run. */
export const shareDropWarning = (dropped: readonly string[], showLines: boolean, backup?: string): string | null => {
  if (dropped.length === 0) return null;
  const { maxLines, maxWidth, remedy } = shareListWarning;
  const start = `${files.gitignore}: render the ${shareListLabel} again and drop ${dropped.length} ${dropped.length === 1 ? 'line' : 'lines'}`;
  const end = backup === undefined ? remedy : `Backup: ${backup}. ${remedy}`;
  if (!showLines) return `${start}. ${end}`;
  const shown = dropped.slice(0, maxLines).map((line) => {
    const visible = visibleLine(line.replaceAll('\\', '\\\\').replaceAll('"', '\\"'));
    const clipped = visible.length > maxWidth ? `${displayLine(visible, maxWidth - 1)}…` : visible;
    return `"${clipped}"`;
  });
  const more = dropped.length - shown.length;
  return `${start}: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}. ${end}`;
};

/**
 * Read the `.gitignore` of the state repo and make its text with each line that a later version added (the workers folder and
 * the inbox). Every other line stays as it is. It writes nothing. A path that is not a file and a file that is too large are
 * errors (exit 1) with a remedy line.
 */
export const stateGitignoreOf = async (
  deps: Deps,
  layout: Layout,
  command: CommandName,
): Promise<CliResult<StateGitignoreTexts>> => {
  const original = await readGitignore(deps, layout.stateGitignoreFile, join(dirs.state, files.gitignore), command, 'fatal');
  if (!original.ok) return original;
  return ok({ original: original.value, ...withAddedLines(original.value) });
};
