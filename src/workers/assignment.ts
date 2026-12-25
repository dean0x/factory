import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { comparable, leadsToUserClaudeFolder } from '../core/paths.js';
import { ok } from '../core/result.js';
import { assignmentSource, commandText, places } from '../names.js';

/** The mark of the decoder for a byte sequence that is not UTF-8. */
const REPLACEMENT = '\ufffd';
const NUL = '\0';

export interface AssignmentRequest {
  /** The factory folder. */
  readonly home: string;
  /**
   * The path as the person wrote it. A path that is not absolute starts at the working folder, except a path whose first parts are
   * the orders folder, with no climb: it starts at the factory folder.
   */
  readonly path: string;
  /** The command to run again, without the program name: for example `worker new alpha --project web --assignment FILE`. */
  readonly again: string;
}

/**
 * The absolute path of the file. A relative path whose first parts are the orders folder names a file of the orders folder of the
 * factory folder, from any working folder: the help and the coordinator block name it so. Every other relative path starts at the
 * working folder. `normalize` makes `./.factory/orders/x` the same as `.factory/orders/x`, but it also folds a climb. So the check of
 * the raw path for a `..` part stops a climb: a path with a `..` part starts at the working folder, also when the climb ends in the
 * orders folder.
 */
const sourceOf = (deps: Deps, home: string, path: string): string => {
  if (isAbsolute(path)) return resolve(path);
  const parts = normalize(path).split(sep);
  const orders = assignmentSource.ordersParts;
  const isSame = (a: string, b: string): boolean => comparable(deps, a) === comparable(deps, b);
  const inOrders = parts.length > orders.length && orders.every((part, index) => isSame(parts[index] ?? '', part));
  return inOrders && !path.split(sep).includes('..') ? resolve(home, path) : resolve(deps.cwd, path);
};

/**
 * The text of the source file of a task, for `worker new --assignment` and `node send`. The file can be anywhere on this machine, also
 * behind a link, but not in the user settings folder of Claude Code (exit 4). It is a plain file of at most
 * `assignmentSource.maxBytes`, with UTF-8 text and no NUL (else exit 2). A fault of the file system is exit 1. The text is read one time: the caller copies the text that this call returns, and never reads the file
 * again. A message never holds a part of the text. Nothing is written.
 */
export const readAssignment = async (deps: Deps, request: AssignmentRequest): Promise<CliResult<string>> => {
  const { path, again } = request;
  const { maxBytes } = assignmentSource;
  const line = commandText(again);
  if (path === '') return usageError('the path of the assignment file is empty', `Name a file. Then run "${line}".`);
  const source = sourceOf(deps, request.home, path);
  if (await leadsToUserClaudeFolder(deps, source)) {
    return safetyRefusal(
      `cannot use ${source}: it is in the settings folder of Claude Code`,
      `Copy the task into ${assignmentSource.ordersShown} of the ${places.folder}. Then run "${line}" with the path of the copy.`,
    );
  }
  const named = await deps.fs.lstat(source);
  if (!named.ok) return named;
  const info = named.value === null ? ok(null) : await deps.fs.statInfo(source);
  if (!info.ok) return info;
  if (info.value === null) return usageError(`the assignment file ${source} does not exist`, `Check the path. Then run "${line}".`);
  const plainFile = `Name a plain text file of at most ${maxBytes} bytes. Then run "${line}".`;
  if (info.value.kind !== 'file') return usageError(`cannot use ${source}: the assignment file is not a file`, plainFile);
  if (info.value.size > maxBytes) return usageError(`cannot use ${source}: larger than ${maxBytes} bytes`, plainFile);

  const text = await deps.fs.readTextLimited(source, maxBytes);
  if (!text.ok) return text;
  if (text.value.includes(NUL) || text.value.includes(REPLACEMENT)) {
    return usageError(
      `cannot use ${source}: it is not plain UTF-8 text`,
      `Name a text file with no NUL byte and no byte that is not UTF-8. Then run "${line}".`,
    );
  }
  return text;
};
