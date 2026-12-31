import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { lastSeen, roles, schemaIds, workerRecord, workerStopMark } from '../names.js';
import { workerPathsOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { flushLastSeen, readLastSeen, readSessionPointer } from './last-seen.js';
import { readWorkerFile } from './registry.js';

/**
 * The stop mark of a worker (design 4.6): the file `stopped` in the folder of the worker says that a person stopped it. It holds
 * the newest session of the worker and the last event of that session at the stop. A later event or another session cancels the
 * mark. Clock times are never compared, because the clock can change at a restart. Only `worker stop` writes the file: the other
 * commands that stop a worker start it again or remove it.
 */

const keys = workerStopMark.keys;

const markSchema = z.strictObject({
  [keys.schema]: z.literal(schemaIds.stopped),
  [keys.at]: z.iso.datetime(),
  [keys.sessionId]: z.string().regex(lastSeen.sessionIdPattern).nullable(),
  [keys.eventAt]: z.iso.datetime().nullable(),
});

/**
 * What a read of the mark finds: `none` (no mark, or a mark that a later event or session cancelled), `stopped`, or `damaged`
 * with a reason that names the file. A damaged mark counts as stopped.
 */
export type StopMarkRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'damaged'; readonly reason: string };

/** The newest session of a worker and the time of its last event. Null for a part that the files do not show. */
interface Newest {
  readonly sessionId: string | null;
  readonly eventAt: string | null;
}

/** The failure is a fault of the file system only. A pointer or a line that is missing or not valid gives null. */
const newestOf = async (deps: Deps, home: string, id: string): Promise<CliResult<Newest>> => {
  const pointer = await readSessionPointer(deps, home, id);
  if (!pointer.ok) return pointer;
  if (pointer.value.state !== 'found') return ok({ sessionId: null, eventAt: null });
  const { sessionId } = pointer.value;
  const line = await readLastSeen(deps, home, sessionId);
  if (!line.ok) return line;
  return ok({ sessionId, eventAt: line.value.state === 'valid' ? line.value.line[lastSeen.keys.eventAt] : null });
};

/**
 * Read the stop mark of a worker. It never fails: a link, a folder, a file that is not valid and a fault of the file system give
 * `damaged`, and the reason never holds a part of the file. Only a session or an event that the files show can cancel a mark.
 */
export const readStopMark = async (deps: Deps, home: string, id: string): Promise<StopMarkRead> => {
  if (!isSlug(id)) return { kind: 'damaged', reason: `the ${roles.worker} id is not a slug` };
  const { stoppedFile } = workerPathsOf(home, id);
  const damaged = (reason: string): StopMarkRead => ({ kind: 'damaged', reason: `the stop mark ${stoppedFile}: ${reason}` });
  // The link check comes first: the other reads follow a link, and a link with no target would read as no mark.
  const kind = await deps.fs.lstat(stoppedFile);
  if (!kind.ok) return damaged(kind.error.message);
  if (kind.value === null) return { kind: 'none' };
  if (kind.value !== 'file') return damaged('it is not a file');
  const found = await readWorkerFile(deps, home, id, { of: 'stoppedFile', what: 'it', maxBytes: workerStopMark.maxBytes });
  if (!found.ok) return damaged(found.error.message);
  if (found.value.state === 'absent') return { kind: 'none' };
  if (found.value.state === 'invalid') return damaged(found.value.reason);
  const json = parseJsonText(found.value.text);
  const mark = markSchema.safeParse(json.ok ? json.value : null);
  if (!mark.success) return damaged('it is not a stop mark');
  const newest = await newestOf(deps, home, id);
  if (!newest.ok) return { kind: 'stopped' };
  const { sessionId, eventAt } = newest.value;
  const cancelled = (sessionId !== null && sessionId !== mark.data[keys.sessionId]) ||
    (eventAt !== null && eventAt !== mark.data[keys.eventAt]);
  return cancelled ? { kind: 'none' } : { kind: 'stopped' };
};

/**
 * Write the stop mark of a worker, with a flush. The mark holds the newest session and its last event as the files show them now.
 * When a fault of the file system hides them, nothing is written: the mark would not hold after the fault. The line that the mark
 * names is flushed first, and a flush of that line that fails does not stop the mark.
 */
export const writeStopMark = async (deps: Deps, home: string, id: string): Promise<CliResult<void>> => {
  if (!isSlug(id)) return failure(`cannot mark the ${roles.worker} as stopped: the id is not a slug`);
  const newest = await newestOf(deps, home, id);
  if (!newest.ok) return newest;
  const { sessionId, eventAt } = newest.value;
  // After a power loss, an older line would cancel the mark.
  if (sessionId !== null && eventAt !== null) await flushLastSeen(deps, home, sessionId);
  const mark: z.infer<typeof markSchema> = {
    [keys.schema]: schemaIds.stopped,
    [keys.at]: deps.now().toISOString(),
    [keys.sessionId]: sessionId,
    [keys.eventAt]: eventAt,
  };
  const { stoppedFile } = workerPathsOf(home, id);
  const kind = await deps.fs.lstat(stoppedFile);
  if (!kind.ok) return kind;
  // The atomic write follows a link, so the link goes first.
  if (kind.value === 'link') {
    const removed = await deps.fs.removeFile(stoppedFile);
    if (!removed.ok) return removed;
  }
  return deps.fs.writeTextAtomic(stoppedFile, `${JSON.stringify(mark)}\n`, workerRecord.fileMode, true);
};

/**
 * Remove the stop mark of a worker, then flush the folder of the worker. No mark is no fault, and nothing is flushed. A folder at
 * the path is a failure, and it stays.
 */
export const removeStopMark = async (deps: Deps, home: string, id: string): Promise<CliResult<void>> => {
  if (!isSlug(id)) return failure(`cannot remove the stop mark of the ${roles.worker}: the id is not a slug`);
  const { dir, stoppedFile } = workerPathsOf(home, id);
  const kind = await deps.fs.lstat(stoppedFile);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok(undefined);
  const removed = await deps.fs.removeFile(stoppedFile);
  if (!removed.ok) return removed;
  // The mark is gone already, so a flush that fails is no failure of the removal.
  await deps.fs.syncDirectory(dir);
  return ok(undefined);
};
