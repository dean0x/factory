import { join } from 'node:path';
import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { writeInFolder } from '../core/safe-write.js';
import { backgroundCounts, hookNames, lastSeen, privateFile, schemaIds, type BackgroundKind } from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';
import { readCheckedFile } from './registry.js';

/**
 * The background counts of a session (design 4.6): how many background commands, monitors, agents and timed wakeups the session
 * had at the end of its last full turn. The hook counts them at a `Stop` and writes one file for the owner of the session, the
 * node or a worker. The file holds kinds and numbers only. A null is a kind that is not known, which is not the same as none.
 * This module is the only writer and the only reader of these files.
 */

const keys = backgroundCounts.keys;
const inputKeys = hookNames.inputKeys;
const { command, monitor, agent, wakeup, other } = backgroundCounts.kinds;

/** The number of each kind, or null for a kind that is not known. */
export type BackgroundCounts = Readonly<Record<BackgroundKind, number | null>>;

/** Whose file: the id of the session marker, and the id of its worker (null for the session of the node). */
export interface BackgroundOwner {
  readonly marker: string;
  readonly worker: string | null;
}

/** The counts that a reader gets when there is no file that it can use: no kind is known. */
export const unknownCounts: BackgroundCounts = {
  [command]: null, [monitor]: null, [agent]: null, [wakeup]: null, [other]: null,
};

/** What a read of the counts finds. `writtenAt` is the time of the write, or null when there is no file that can be used. */
export interface BackgroundRead {
  readonly counts: BackgroundCounts;
  readonly writtenAt: string | null;
}

/** A number for each kind, or null for a kind that is not known. No other key. */
export const backgroundCountsSchema = z.record(z.enum(backgroundCounts.kinds), z.number().int().min(0).max(backgroundCounts.maxCount).nullable());

const fileSchema = z.strictObject({
  [keys.schema]: z.literal(schemaIds.background),
  [keys.sessionId]: z.string().regex(lastSeen.sessionIdPattern),
  [keys.writtenAt]: z.iso.datetime(),
  [keys.counts]: backgroundCountsSchema,
});

/** The two parts of a task that the hook reads. Zod drops every other key. */
const taskSchema = z.object({
  [inputKeys.taskType]: z.string(),
  [inputKeys.taskStatus]: z.literal(backgroundCounts.runningStatus),
});

/** The two parts of a schedule that the hook reads. A wakeup has `loop`, and a one-time cron has none. */
const scheduleSchema = z.object({
  [inputKeys.recurring]: z.boolean(),
  [inputKeys.loop]: z.boolean().optional(),
});

const TASK_KINDS: ReadonlyMap<string, BackgroundKind> = new Map(Object.entries(backgroundCounts.taskKinds));

const kindOfTask = (entry: unknown): BackgroundKind => {
  const task = taskSchema.safeParse(entry);
  return (task.success ? TASK_KINDS.get(task.data[inputKeys.taskType]) : undefined) ?? other;
};

/** Null for a schedule that is not counted: a resume restores a cron, so the session does not lose it. */
const kindOfSchedule = (entry: unknown): BackgroundKind | null => {
  const schedule = scheduleSchema.safeParse(entry);
  if (!schedule.success) return other;
  return !schedule.data[inputKeys.recurring] && schedule.data[inputKeys.loop] === true ? wakeup : null;
};

/**
 * Count the two lists of a `Stop`, each entry alone. An entry that can not be read counts as `other`. A list that is undefined
 * was missing or not a list: its kinds are not known. `other` belongs to the list of tasks.
 */
export const countBackground = (
  tasks: readonly unknown[] | undefined,
  schedules: readonly unknown[] | undefined,
): BackgroundCounts => {
  const found = [...(tasks ?? []).map(kindOfTask), ...(schedules ?? []).map(kindOfSchedule)];
  const countOf = (kind: BackgroundKind, list: readonly unknown[] | undefined): number | null =>
    list === undefined ? null : Math.min(found.filter((entry) => entry === kind).length, backgroundCounts.maxCount);
  return {
    [command]: countOf(command, tasks),
    [monitor]: countOf(monitor, tasks),
    [agent]: countOf(agent, tasks),
    [wakeup]: countOf(wakeup, schedules),
    [other]: countOf(other, tasks),
  };
};

const fileOf = (home: string, id: string): string => join(layoutOf(home).backgroundDir, backgroundCounts.fileName(id));

/**
 * True when the background folder does not exist yet, or is a folder itself. A link to a folder is not one, so no write and no
 * removal goes through it.
 */
const isOwnFolder = async (deps: Deps, home: string): Promise<CliResult<boolean>> => {
  const kind = await deps.fs.lstat(layoutOf(home).backgroundDir);
  return kind.ok ? ok(kind.value === null || kind.value === 'dir') : kind;
};

/** The content of a file that is valid, or null for no file, a link, a file that is not valid and a fault of the file system. */
const readStored = async (deps: Deps, home: string, id: string): Promise<z.infer<typeof fileSchema> | null> => {
  if (!isSlug(id)) return null;
  const path = fileOf(home, id);
  // The link check comes first: the other reads follow a link.
  const kind = await deps.fs.lstat(path);
  if (!kind.ok || kind.value !== 'file') return null;
  const found = await readCheckedFile(
    deps,
    [{ path: layoutOf(home).backgroundDir, what: 'the folder' }],
    { path, what: 'the file' },
    backgroundCounts.maxBytes,
  );
  if (!found.ok || found.value.state !== 'text') return null;
  const json = parseJsonText(found.value.text);
  const parsed = fileSchema.safeParse(json.ok ? json.value : null);
  return parsed.success ? parsed.data : null;
};

/**
 * The counts of the owner `id` for this session, and the time of their write. Every kind is not known when there is no file, when
 * the file is refused, and when it belongs to another session.
 */
export const readBackground = async (deps: Deps, home: string, id: string, sessionId: string): Promise<BackgroundRead> => {
  const stored = await readStored(deps, home, id);
  return stored !== null && stored[keys.sessionId] === sessionId
    ? { counts: stored[keys.counts], writtenAt: stored[keys.writtenAt] }
    : { counts: unknownCounts, writtenAt: null };
};

/**
 * Write the counts of a session, with a flush. A count above 0 is written also when the file holds the same counts, because the
 * time of the write shows that the count is from this turn. Nothing is written when the session and each count are those of the
 * file and no count is above 0. A file that is not valid is replaced, and a link at the path goes while its target stays. A
 * worker with no folder is dismissed, so nothing is written. A background folder that is not a folder is a failure, and nothing
 * is written.
 */
export const writeBackground = async (
  deps: Deps,
  home: string,
  { marker, worker }: BackgroundOwner,
  sessionId: string,
  counts: BackgroundCounts,
): Promise<CliResult<void>> => {
  if (!isSlug(marker)) return failure('cannot record the background counts: the id is not a slug');
  if (worker !== null) {
    const folder = await deps.fs.stat(workerPathsOf(home, worker).dir);
    if (!folder.ok) return folder;
    if (folder.value === null) return ok(undefined);
  }
  const own = await isOwnFolder(deps, home);
  if (!own.ok) return own;
  if (!own.value) return failure(`cannot record the background counts: ${layoutOf(home).backgroundDir} is not a folder`);
  const stored = await readStored(deps, home, marker);
  const same = stored !== null && stored[keys.sessionId] === sessionId &&
    Object.values(backgroundCounts.kinds).every((kind) => stored[keys.counts][kind] === counts[kind]);
  if (same && Object.values(counts).every((count) => (count ?? 0) === 0)) return ok(undefined);
  const path = fileOf(home, marker);
  const kind = await deps.fs.lstat(path);
  if (!kind.ok) return kind;
  // The atomic write follows a link, so the link goes first.
  if (kind.value === 'link') {
    const removed = await deps.fs.removeFile(path);
    if (!removed.ok) return removed;
  }
  const file: z.infer<typeof fileSchema> = {
    [keys.schema]: schemaIds.background,
    [keys.sessionId]: sessionId,
    [keys.writtenAt]: deps.now().toISOString(),
    [keys.counts]: { ...counts },
  };
  return writeInFolder(
    deps,
    {
      folder: layoutOf(home).backgroundDir,
      name: backgroundCounts.fileName(marker),
      mode: privateFile.fileMode,
      folderMode: privateFile.folderMode,
      sync: true,
    },
    `${JSON.stringify(file)}\n`,
  );
};

/**
 * Remove the file of the owner `id`. No file is no fault. A folder at the path is a failure, and it stays. A background folder
 * that is not a folder is no fault, and nothing is touched: a failure would stop `dismiss`.
 */
export const removeBackground = async (deps: Deps, home: string, id: string): Promise<CliResult<void>> => {
  if (!isSlug(id)) return failure('cannot remove the background counts: the id is not a slug');
  const own = await isOwnFolder(deps, home);
  if (!own.ok) return own;
  return own.value ? deps.fs.removeFile(fileOf(home, id)) : ok(undefined);
};
