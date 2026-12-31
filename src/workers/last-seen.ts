import { join } from 'node:path';
import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { isSlug, slug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { withFolderLock, writeInFolder } from '../core/safe-write.js';
import { describeIssues } from '../core/zod.js';
import {
  emptyStartSources, eventState, files, hookNames, inUseStartSources, lastSeen, privateFile, roles, schemaIds, sessionStartState,
  workerActivity, type HookEvent, type HookStartSource, type HookState,
} from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { readCheckedFile, readWorkerFile, type CheckedFileRead } from './registry.js';

/**
 * The last-seen line of a session (design 4.6). The hook of Claude Code writes the last event and its time. A Stop also
 * sets the last finish time. The status line writes the context percent and its time. Each write keeps the data that it
 * does not set. The file is one JSON text in the heartbeat folder of the run-time folder, named by the session id. A worker has one more
 * file, a pointer in its own folder that holds the id of its newest session, so the line of a worker is found from the id
 * of the worker. The coordinator has the same pointer in the run-time folder, so its newest session is found from the id of the
 * node. This module is the only writer and the only reader of these files.
 *
 * The line also records the session marker: the id that the session marker held when the line was made, which is the id of the
 * node for a coordinator session and the id of a worker for a worker session. A command that stops or resumes a worker reads its
 * line with `readOwnLastSeen`. A command that resumes the coordinator reads the line with `readOwnCoordinatorSession`.
 */

const keys = lastSeen.keys;

const time = z.iso.datetime();

const lastSeenSchema = z
  .strictObject({
    [keys.schema]: z.literal(schemaIds.lastSeen),
    [keys.sessionId]: z.string().regex(lastSeen.sessionIdPattern, 'must be a UUID with lower case letters'),
    [keys.event]: z.enum(hookNames.events).nullable(),
    [keys.eventAt]: time.nullable(),
    [keys.startSource]: z.enum(hookNames.startSources).optional(),
    [keys.finishedAt]: time.optional(),
    [keys.contextPct]: z.number().nullable(),
    [keys.pctAt]: time.nullable(),
    [keys.sessionMarker]: slug.optional(),
  })
  .superRefine((line, ctx) => {
    if ((line[keys.event] === null) !== (line[keys.eventAt] === null)) {
      ctx.addIssue({ code: 'custom', path: [keys.eventAt], message: 'must be set when the event is set, and only then' });
    }
    if (line[keys.startSource] !== undefined && line[keys.event] !== 'SessionStart') {
      ctx.addIssue({ code: 'custom', path: [keys.startSource], message: 'must only be set for SessionStart' });
    }
    if (line[keys.finishedAt] !== undefined && line[keys.eventAt] === null) {
      ctx.addIssue({ code: 'custom', path: [keys.finishedAt], message: 'must have an event time' });
    }
    if ((line[keys.contextPct] === null) !== (line[keys.pctAt] === null)) {
      ctx.addIssue({ code: 'custom', path: [keys.pctAt], message: 'must be set when the percent is set, and only then' });
    }
  });

/** The last-seen line of one session. */
export type LastSeen = z.infer<typeof lastSeenSchema>;

/** True when the event of the line is after the time, in milliseconds. A line with no event time gives false. */
export const eventAfter = (line: LastSeen, time: number): boolean => Date.parse(line[keys.eventAt] ?? '') > time;

/** The stored finish time, or the event time if an older line ended with Stop. */
export const lastFinishOf = (line: LastSeen): string | null =>
  line[keys.finishedAt] ?? (line[keys.event] === workerActivity.finishEvent ? line[keys.eventAt] : null);

/**
 * True when the last event of the line is a start that a launch can write: a `SessionStart` that is not of a session in use. A
 * line with no source, from an old hook, counts as such a start.
 */
export const isLaunchStart = (line: LastSeen): boolean => {
  const source = line[keys.startSource];
  return line[keys.event] === 'SessionStart' && (source === undefined || !inUseStartSources.includes(source));
};

/** What a read finds: a valid line, a file that is not valid and the reason, or no file. */
export type LastSeenRead =
  | { readonly state: 'valid'; readonly line: LastSeen }
  | { readonly state: 'invalid'; readonly reason: string }
  | { readonly state: 'absent' };

/** What a write sets: the hook event with the time now, or the context percent (null for no percent) with the time now. */
export type LastSeenChange =
  | { readonly kind: 'event'; readonly event: HookEvent; readonly startSource?: HookStartSource }
  | { readonly kind: 'percent'; readonly percent: number | null };

const isSessionId = (sessionId: string): boolean => lastSeen.sessionIdPattern.test(sessionId);

const invalid = (reason: string): CliResult<LastSeenRead> => ok({ state: 'invalid', reason });

/** The line of a file text, or the reason that the text is not a valid line of this session. */
const lineOf = (text: string, sessionId: string): CliResult<LastSeenRead> => {
  const json = parseJsonText(text);
  if (!json.ok) return invalid(json.error);
  const parsed = lastSeenSchema.safeParse(json.value);
  if (!parsed.success) return invalid(describeIssues(parsed.error));
  if (parsed.data[keys.sessionId] !== sessionId) return invalid('the session id differs from the file name');
  return ok({ state: 'valid', line: parsed.data });
};

/** The text of the line file of a session, with the checks of the folder, the kind and the size. */
const readLineFile = async (deps: Deps, home: string, sessionId: string): Promise<CliResult<CheckedFileRead>> => {
  const folder = layoutOf(home).heartbeatDir;
  const file = join(folder, sessionId);
  const folderKind = await deps.fs.stat(folder);
  if (!folderKind.ok) return folderKind;
  if (folderKind.value === null) return ok({ state: 'absent' });
  if (folderKind.value !== 'dir') return ok({ state: 'invalid', reason: 'the folder is not a folder' });
  const info = await deps.fs.statInfo(file);
  if (!info.ok) return info;
  if (info.value === null) return ok({ state: 'absent' });
  if (info.value.kind !== 'file') return ok({ state: 'invalid', reason: 'it is not a file' });
  if (info.value.size > lastSeen.maxBytes) return ok({ state: 'invalid', reason: `larger than ${lastSeen.maxBytes} bytes` });
  const text = await deps.fs.readTextLimited(file, lastSeen.maxBytes);
  return text.ok ? ok({ state: 'text', text: text.value }) : text;
};

/**
 * Read the last-seen line of a session. The read caps the bytes. A session id that is not a UUID is invalid, and no path is
 * touched. The failure is a fault of the file system only.
 */
export const readLastSeen = async (deps: Deps, home: string, sessionId: string): Promise<CliResult<LastSeenRead>> => {
  if (!isSessionId(sessionId)) return invalid('the session id is not a UUID');
  const read = await readLineFile(deps, home, sessionId);
  if (!read.ok) return read;
  return read.value.state === 'text' ? lineOf(read.value.text, sessionId) : ok(read.value);
};

/**
 * An empty text, or the start of a line: the writer ends each line with a new line, so a cut line has none and is not JSON. A power
 * loss can also leave NUL bytes in place of the text, so a text of only NUL bytes is empty.
 */
const isEmptyOrCut = (text: string): boolean =>
  /^\0*$/.test(text) || (text.startsWith('{') && !text.includes('\n') && !parseJsonText(text).ok);

/**
 * True only when the line of a session is lost in the way of a power loss: the file is gone, empty or cut. A file that can not be
 * read, and each other text that is not a valid line, is not lost.
 */
export const isLineLost = async (deps: Deps, home: string, sessionId: string): Promise<boolean> => {
  if (!isSessionId(sessionId)) return false;
  const read = await readLineFile(deps, home, sessionId);
  if (!read.ok) return false;
  return read.value.state === 'absent' || (read.value.state === 'text' && isEmptyOrCut(read.value.text));
};

/**
 * Flush the last-seen file of one session, then its folder, so a power loss does not bring back an older line. It writes no data,
 * and the folder is flushed also when the flush of the file fails. A session id that is not a UUID is a failure, and no path is
 * touched.
 */
export const flushLastSeen = async (deps: Deps, home: string, sessionId: string): Promise<CliResult<void>> => {
  if (!isSessionId(sessionId)) return failure('cannot flush a last-seen line: the session id is not a UUID');
  const folder = layoutOf(home).heartbeatDir;
  const file = await deps.fs.syncFile(join(folder, sessionId));
  const parent = await deps.fs.syncDirectory(folder);
  return file.ok ? parent : file;
};

/**
 * Remove the last-seen file of one session. A session id that is not a UUID is a failure, and no path is touched. A file or a folder
 * that is not there is removed already. A path of another kind is a failure, and nothing is removed. A link at the file goes, and its
 * target stays.
 */
export const removeLastSeen = async (deps: Deps, home: string, sessionId: string): Promise<CliResult<void>> => {
  if (!isSessionId(sessionId)) return failure('cannot remove a last-seen line: the session id is not a UUID');
  const folder = layoutOf(home).heartbeatDir;
  const file = join(folder, sessionId);
  for (const [path, kind, article] of [[folder, 'dir', 'a folder'], [file, 'file', 'a file']] as const) {
    const found = await deps.fs.stat(path);
    if (!found.ok) return found;
    if (found.value === null) return ok(undefined);
    if (found.value !== kind) return failure(`cannot remove ${file}: ${path} is not ${article}`);
  }
  return deps.fs.remove(file);
};

const lineWith = (
  sessionId: string,
  event: HookEvent | null,
  eventAt: string | null,
  finishedAt: string | null,
  percent: number | null,
  percentAt: string | null,
  marker: string | undefined,
  startSource: HookStartSource | undefined,
): LastSeen => ({
  [keys.schema]: schemaIds.lastSeen,
  [keys.sessionId]: sessionId,
  [keys.event]: event,
  [keys.eventAt]: eventAt,
  ...(startSource === undefined ? {} : { [keys.startSource]: startSource }),
  ...(finishedAt === null ? {} : { [keys.finishedAt]: finishedAt }),
  [keys.contextPct]: percent,
  [keys.pctAt]: percentAt,
  ...(marker === undefined ? {} : { [keys.sessionMarker]: marker }),
});

/**
 * The line after a change: the part that the change does not set is the stored part, or empty when there is none. A stored
 * line keeps its session marker, or keeps having none: a write never gives a marker to a line that has none. A line that is
 * new, or that replaces a text that is not valid, gets the marker of the writer.
 */
const changedLine = (
  stored: LastSeen | null,
  sessionId: string,
  change: LastSeenChange,
  at: string,
  writer: string | undefined,
): LastSeen => {
  const marker = stored === null ? writer : stored[keys.sessionMarker];
  if (change.kind === 'event') {
    const storedFinish = stored === null ? null : lastFinishOf(stored);
    return lineWith(
      sessionId,
      change.event,
      at,
      change.event === workerActivity.finishEvent ? at : storedFinish,
      stored?.[keys.contextPct] ?? null,
      stored?.[keys.pctAt] ?? null,
      marker,
      change.startSource,
    );
  }
  return lineWith(
    sessionId,
    stored?.[keys.event] ?? null,
    stored?.[keys.eventAt] ?? null,
    stored?.[keys.finishedAt] ?? null,
    change.percent,
    change.percent === null ? null : at,
    marker,
    stored?.[keys.startSource],
  );
};

/** The line after a change, or the reason that the change is refused. */
const nextLine = (
  stored: LastSeen | null,
  sessionId: string,
  change: LastSeenChange,
  at: Date,
  writer: string | undefined,
): CliResult<LastSeen> => {
  const checked = lastSeenSchema.safeParse(changedLine(stored, sessionId, change, at.toISOString(), writer));
  return checked.success ? ok(checked.data) : failure(`cannot record the last-seen line: ${describeIssues(checked.error)}`);
};

/**
 * Write the last-seen line of a session. A hook write keeps the stored percent and its time. A Stop sets the finish time
 * from the writer clock. Another hook event keeps that time, or takes the event time from an older Stop line with no finish
 * time. A status line write keeps the stored event, event time and finish time. A null percent clears the stored percent.
 * A write replaces a stored file that is not valid. The writer refuses a session id that is not a UUID and an event off
 * the list.
 *
 * A lock file beside the line (`hookNames.heartbeatLock`) lets one writer at a time read, merge and write. The writer reads
 * the line again and takes the time inside the lock. If the writer does not get the lock within the wait bound, it writes
 * nothing and returns a failure (exit 1). On success, the value is the line.
 *
 * `marker` is the id that the session marker of the writer holds (a slug). A new line records it. A stored line that records
 * another marker is never changed: the write is a failure, so a session of one node or worker can not rewrite the line of a
 * session of another.
 */
export const writeLastSeen = async (
  deps: Deps,
  home: string,
  sessionId: string,
  change: LastSeenChange,
  marker?: string,
): Promise<CliResult<LastSeen>> => {
  if (!isSessionId(sessionId)) return failure('cannot record the last-seen line: the session id is not a UUID');
  const allowed = nextLine(null, sessionId, change, deps.now(), marker);
  if (!allowed.ok) return allowed;
  const layout = layoutOf(home);
  const target = {
    folder: layout.heartbeatDir,
    name: sessionId,
    mode: privateFile.fileMode,
    folderMode: privateFile.folderMode,
  };
  return withFolderLock(deps, target, hookNames.heartbeatLock, async () => {
    const stored = await readLastSeen(deps, home, sessionId);
    if (!stored.ok) return stored;
    const storedLine = stored.value.state === 'valid' ? stored.value.line : null;
    const storedMarker = storedLine?.[keys.sessionMarker];
    if (marker !== undefined && storedMarker !== undefined && storedMarker !== marker) {
      return failure(`cannot record the last-seen line: the session belongs to ${storedMarker}, not to ${marker}`);
    }
    const next = nextLine(storedLine, sessionId, change, deps.now(), marker);
    if (!next.ok) return next;
    const written = await writeInFolder(deps, target, `${JSON.stringify(next.value)}\n`);
    return written.ok ? next : written;
  });
};

/** The text of a pointer file: the session id and a new line. `who` names the owner in the failure. */
const pointerText = (who: string, sessionId: string): CliResult<string> =>
  isSessionId(sessionId)
    ? ok(`${sessionId}\n`)
    : failure(`cannot record the session of the ${who}: the session id is not a UUID`);

/**
 * True when the pointer of the owner holds this session id already, so there is nothing to write. A pointer that can not be read,
 * or is not valid, does not hold it.
 */
const pointerHolds = async (deps: Deps, home: string, owner: PointerOwner, sessionId: string): Promise<boolean> => {
  const stored = await readPointer(deps, home, owner);
  return stored.ok && stored.value.state === 'found' && stored.value.sessionId === sessionId;
};

/**
 * Record the newest session of a worker: the pointer in the folder of the worker holds the session id and a new line. A pointer
 * that holds this id already is not written. Else the file is replaced as a whole, with a flush to the disk, so a reader sees the
 * old id or the new id. The write is refused, and nothing changes, for a worker id that is not a slug and a session id that is not
 * a UUID. The write never makes the folder: a launch makes it with the record, and a worker with no folder is dismissed, so its
 * late hook writes nothing.
 */
export const writeWorkerSession = async (
  deps: Deps,
  home: string,
  workerId: string,
  sessionId: string,
): Promise<CliResult<void>> => {
  if (!isSlug(workerId)) return failure(`cannot record the session of the ${roles.worker}: the id is not a slug`);
  const text = pointerText(roles.worker, sessionId);
  if (!text.ok) return text;
  const { dir, lastSessionFile } = workerPathsOf(home, workerId);
  const folder = await deps.fs.stat(dir);
  if (!folder.ok) return folder;
  if (folder.value === null || (await pointerHolds(deps, home, workerPointer(workerId), sessionId))) return ok(undefined);
  return deps.fs.writeTextAtomic(lastSessionFile, text.value, privateFile.fileMode, true);
};

/**
 * Record the newest session of the coordinator: the pointer in the run-time folder holds the session id and a new line. A pointer
 * that holds this id already is not written. Else the file is replaced as a whole, with a flush to the disk. A session id that is
 * not a UUID is refused, and nothing changes. The caller has written the last-seen line of the session first, under the session
 * marker of the node.
 */
export const writeCoordinatorSession = async (deps: Deps, home: string, sessionId: string): Promise<CliResult<void>> => {
  const text = pointerText(roles.coordinator, sessionId);
  if (!text.ok) return text;
  if (await pointerHolds(deps, home, COORDINATOR_POINTER, sessionId)) return ok(undefined);
  return writeInFolder(
    deps,
    {
      folder: layoutOf(home).runtimeDir,
      name: files.coordinatorLastSession,
      mode: privateFile.fileMode,
      folderMode: privateFile.folderMode,
      sync: true,
    },
    text.value,
  );
};

/**
 * Read the last-seen line of a worker: the pointer of the worker names its newest session, and the line of that session is
 * the value. The pointer and the line are each checked as `readLastSeen` checks a line, and the session id in the line must
 * be the id in the pointer. A pointer that is not valid, or a line that is not valid, gives invalid with the reason. No
 * pointer, or a pointer to a session with no line, gives absent. A line is a hint and never proof of which session wrote it:
 * a caller treats absent and invalid as unknown. The failure is a fault of the file system only.
 */
export const readWorkerLastSeen = async (deps: Deps, home: string, workerId: string): Promise<CliResult<LastSeenRead>> => {
  const pointer = await readPointer(deps, home, workerPointer(workerId));
  if (!pointer.ok) return pointer;
  if (pointer.value.state !== 'found') return ok(pointer.value);
  return readLastSeen(deps, home, pointer.value.sessionId);
};

/** What the pointer holds: a session id, a file that is not valid and the reason, or no file. */
export type PointerRead =
  | { readonly state: 'found'; readonly sessionId: string }
  | { readonly state: 'invalid'; readonly reason: string }
  | { readonly state: 'absent' };

/** Whose pointer to read: the pointer of a worker, or the pointer of the coordinator. */
type PointerOwner =
  | { readonly kind: typeof roles.worker; readonly id: string }
  | { readonly kind: typeof roles.coordinator };

const workerPointer = (id: string): PointerOwner => ({ kind: roles.worker, id });
const COORDINATOR_POINTER: PointerOwner = { kind: roles.coordinator };

const POINTER_WHAT = 'the pointer';

/** The pointer file of the owner, read with the kind and size checks of `readCheckedFile`. */
const readPointerFile = (deps: Deps, home: string, owner: PointerOwner): Promise<CliResult<CheckedFileRead>> => {
  if (owner.kind === roles.worker) {
    return readWorkerFile(deps, home, owner.id, { of: 'lastSessionFile', what: POINTER_WHAT, maxBytes: lastSeen.pointerMaxBytes });
  }
  const layout = layoutOf(home);
  return readCheckedFile(
    deps,
    [{ path: layout.runtimeDir, what: 'the run-time folder' }],
    { path: layout.coordinatorLastSessionFile, what: POINTER_WHAT },
    lastSeen.pointerMaxBytes,
  );
};

const readPointer = async (deps: Deps, home: string, owner: PointerOwner): Promise<CliResult<PointerRead>> => {
  const pointer = await readPointerFile(deps, home, owner);
  if (!pointer.ok) return pointer;
  if (pointer.value.state !== 'text') return ok(pointer.value);
  const sessionId = pointer.value.text.endsWith('\n') ? pointer.value.text.slice(0, -1) : pointer.value.text;
  return isSessionId(sessionId)
    ? ok({ state: 'found', sessionId })
    : ok({ state: 'invalid', reason: 'the pointer does not hold a session id' });
};

/** The pointer of one owner: of a worker, or of the coordinator for null. */
export const readSessionPointer = (deps: Deps, home: string, workerId: string | null): Promise<CliResult<PointerRead>> =>
  readPointer(deps, home, workerId === null ? COORDINATOR_POINTER : workerPointer(workerId));

/** What a command may use of the newest session of a worker: its line, or the reason that there is no valid line. */
export type OwnSessionRead =
  | { readonly state: 'valid'; readonly line: LastSeen }
  | { readonly state: 'unknown'; readonly reason: string };

/**
 * The last-seen line of the newest session of a worker, for a command that acts on that session (stop, resume). With no valid line,
 * the state is unknown, with the reason. The failure is a fault of the file system only.
 */
export const readOwnLastSeen = async (deps: Deps, home: string, workerId: string): Promise<CliResult<OwnSessionRead>> => {
  const read = await readWorkerLastSeen(deps, home, workerId);
  if (!read.ok) return read;
  switch (read.value.state) {
    case 'valid':
      return ok(read.value);
    case 'absent':
      return ok({ state: 'unknown', reason: `the ${roles.worker} has no last-seen line` });
    case 'invalid':
      return ok({ state: 'unknown', reason: `the last-seen line is not valid: ${read.value.reason}` });
    default: {
      const unreachable: never = read.value;
      return unreachable;
    }
  }
};

/** What a command may use of the newest session of the coordinator: its id and line, or the reason that there is none it may use. */
export type CoordinatorSessionRead =
  | { readonly state: 'valid'; readonly sessionId: string; readonly line: LastSeen }
  /** There is no pointer: the coordinator never ran a session that recorded one. */
  | { readonly state: 'absent' }
  /** The pointer, or the line that it names, can not be used: not valid, or a pointer to a session with no line. */
  | { readonly state: 'invalid'; readonly reason: string };

/**
 * The newest session of the coordinator, for a command that resumes it: the session that the pointer in the run-time folder names,
 * with its line. No pointer is absent: the caller starts a new conversation. The failure is a fault of the file system only.
 */
export const readOwnCoordinatorSession = async (deps: Deps, home: string): Promise<CliResult<CoordinatorSessionRead>> => {
  const pointer = await readPointer(deps, home, COORDINATOR_POINTER);
  if (!pointer.ok) return pointer;
  if (pointer.value.state !== 'found') return ok(pointer.value);
  const { sessionId } = pointer.value;
  const read = await readLastSeen(deps, home, sessionId);
  if (!read.ok) return read;
  if (read.value.state === 'absent') return ok({ state: 'invalid', reason: 'the pointer names a session that has no last-seen line' });
  if (read.value.state === 'invalid') return ok({ state: 'invalid', reason: `the last-seen line is not valid: ${read.value.reason}` });
  return ok({ state: 'valid', sessionId, line: read.value.line });
};

/**
 * What the last event of a line says: the session waits at the prompt (`prompt`), it works (`busy`), or a dialog waits for an
 * answer (`waits`). No event gives no state. Refresh also requires the source of a session start.
 */
export const promptStateOf = (line: LastSeen, startSource?: 'required'): HookState | null => {
  const event = line[keys.event];
  if (event === 'SessionStart') {
    const source = line[keys.startSource];
    if (source !== undefined) return sessionStartState[source];
    if (startSource === 'required') return null;
  }
  return event === null ? null : eventState[event];
};

/**
 * True only when the line proves that the session got no prompt: its last event is the start of an empty conversation, and no turn
 * finished. A line with no source, from an old hook, proves nothing.
 */
export const neverPrompted = (line: LastSeen): boolean => {
  const source = line[keys.startSource];
  return line[keys.event] === 'SessionStart' && source !== undefined && emptyStartSources.includes(source) && line[keys.finishedAt] === undefined;
};
