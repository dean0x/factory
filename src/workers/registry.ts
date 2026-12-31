import { join, resolve } from 'node:path';
import { z } from 'zod';
import { absolutePath, branchName, isSlug, pathText, slug } from '../config/primitives.js';
import { failure, usageError, type CliResult } from '../cli/errors.js';
import type { Deps, TextDecode } from '../core/deps.js';
import { comparable } from '../core/paths.js';
import { ok } from '../core/result.js';
import { describeIssues } from '../core/zod.js';
import { commandLines, commandText, dismissWords, files, roles, schemaIds, workerRecord } from '../names.js';
import { isWorkerSettingsBackup } from '../state/kept-texts.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { parseJsonText } from '../state/load.js';

/**
 * The registry of the workers (design 4.6). Each worker has one file in a folder of its own, named by its id.
 * The file names a work copy or a folder of the user. This module is the only writer and reader of the file.
 */

const keys = workerRecord.keys;
const header = { [keys.schema]: z.literal(schemaIds.workerRecord), [keys.id]: slug };

const copyRecordSchema = z.strictObject({
  ...header,
  [keys.project]: slug,
  [keys.workCopy]: absolutePath,
  [keys.branch]: branchName,
  [keys.createdAt]: z.iso.datetime(),
});

const folderRecordSchema = z.strictObject({
  ...header,
  [keys.folder]: pathText,
  [keys.createdAt]: z.iso.datetime(),
  [keys.settingsBackup]: z.string().optional(),
  [keys.settingsMade]: z.enum(workerRecord.settingsMade).optional(),
  [keys.settingsSha256]: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  [keys.settingsIdle]: z.boolean().optional(),
}).refine((file) => {
  const name = file[keys.settingsBackup];
  return name === undefined || isWorkerSettingsBackup(name, file[keys.id]);
}, { path: [keys.settingsBackup], message: `not a settings backup name of this ${roles.worker}` })
  .refine((file) => {
    const before = [file[keys.settingsBackup], file[keys.settingsMade]].filter((value) => value !== undefined).length;
    const written = [file[keys.settingsSha256], file[keys.settingsIdle]].filter((value) => value !== undefined).length;
    return (before === 0 && written === 0) || (before === 1 && written === 2);
  }, { path: [keys.settingsSha256], message: 'the settings facts are not whole' });

export interface CopyWorkerRecord {
  readonly id: string;
  readonly project: string;
  readonly workCopy: string;
  readonly branch: string;
  readonly createdAt: string;
  readonly folder?: never;
  readonly settings?: never;
}

/** What factory keeps about the settings file of a folder of the user, so that the last dismiss can give the file back. */
export interface SettingsFacts {
  /** What the file was before factory: the name of the backup of its text, or what factory made when there was no file. */
  readonly before: { readonly backup: string } | { readonly made: (typeof workerRecord.settingsMade)[number] };
  /** The SHA-256 of the text that factory wrote last. */
  readonly sha256: string;
  /** The idle compaction value in that text. */
  readonly idle: boolean;
}

export interface FolderWorkerRecord {
  readonly id: string;
  readonly folder: string;
  readonly createdAt: string;
  /** Only in the record of one worker of a folder: the one that holds the facts of its settings file. */
  readonly settings?: SettingsFacts;
  readonly project?: never;
  readonly workCopy?: never;
  readonly branch?: never;
}

export type WorkerRecord = CopyWorkerRecord | FolderWorkerRecord;

type LocationKey = typeof keys.id | 'workCopy' | 'folder';

/** The record fields needed to find and check the folder of a worker. */
export type WorkerLocation = Pick<CopyWorkerRecord, LocationKey> | Pick<FolderWorkerRecord, LocationKey>;

export const workerFolderOf = (record: WorkerLocation): string => record.folder ?? record.workCopy;

export const workerProjectOf = (record: WorkerRecord): string | null => record.project ?? null;

/** The workers of the list that use this folder of the user. `worker new` records the real path, so the written paths are compared. */
export const workersInFolder = (deps: Deps, workers: readonly WorkerRecord[], folder: string): readonly FolderWorkerRecord[] =>
  workers.filter((record): record is FolderWorkerRecord =>
    record.folder !== undefined && comparable(deps, record.folder) === comparable(deps, folder));

/** What a caller gives to make a record. The write sets the schema id and the time. */
export type NewWorker = Omit<CopyWorkerRecord, 'createdAt'> | Omit<FolderWorkerRecord, 'createdAt'>;

/** What a read finds: a valid record, a file that is not valid and the reason, or no record. */
export type WorkerRead =
  | { readonly state: 'valid'; readonly record: WorkerRecord }
  | { readonly state: 'invalid'; readonly reason: string }
  | { readonly state: 'absent' };

/** The branch of a worker. It starts at the head of the clone of the project. */
export const branchOf = (id: string): string => `${roles.worker}/${id}`;

/** The clone of a project: its folder in the factory folder. */
export const cloneOf = (home: string, project: { readonly path: string }): string => resolve(home, project.path);

/** The work copy of a worker: `work-copies/<project>/<id>` of the factory folder. */
export const workCopyOf = (home: string, project: string, id: string): string => join(layoutOf(home).workCopiesDir, project, id);

/** A folder of the workers folder that holds no valid record: its name as text for a person, and the reason. */
export interface InvalidWorker {
  readonly name: string;
  readonly reason: string;
}

export interface WorkerList {
  /** The valid records, in the order of the ids. */
  readonly workers: readonly WorkerRecord[];
  readonly invalid: readonly InvalidWorker[];
}

const copyFileOf = (record: CopyWorkerRecord) => ({
  [keys.schema]: schemaIds.workerRecord,
  [keys.id]: record.id,
  [keys.project]: record.project,
  [keys.workCopy]: record.workCopy,
  [keys.branch]: record.branch,
  [keys.createdAt]: record.createdAt,
});

const settingsKeysOf = ({ before, sha256, idle }: SettingsFacts) => ({
  ...('backup' in before ? { [keys.settingsBackup]: before.backup } : { [keys.settingsMade]: before.made }),
  [keys.settingsSha256]: sha256,
  [keys.settingsIdle]: idle,
});

const folderFileOf = (record: FolderWorkerRecord) => ({
  [keys.schema]: schemaIds.workerRecord,
  [keys.id]: record.id,
  [keys.folder]: record.folder,
  [keys.createdAt]: record.createdAt,
  ...(record.settings === undefined ? {} : settingsKeysOf(record.settings)),
});

const settingsFactsOf = (file: z.infer<typeof folderRecordSchema>): SettingsFacts | null => {
  const backup = file[keys.settingsBackup];
  const made = file[keys.settingsMade];
  const sha256 = file[keys.settingsSha256];
  const idle = file[keys.settingsIdle];
  if (sha256 === undefined || idle === undefined) return null;
  if (backup !== undefined) return { before: { backup }, sha256, idle };
  return made === undefined ? null : { before: { made }, sha256, idle };
};

const folderRecordOf = (file: z.infer<typeof folderRecordSchema>): FolderWorkerRecord => {
  const settings = settingsFactsOf(file);
  return {
    id: file[keys.id],
    folder: file[keys.folder],
    createdAt: file[keys.createdAt],
    ...(settings === null ? {} : { settings }),
  };
};

const invalid = (reason: string): CliResult<WorkerRead> => ok({ state: 'invalid', reason });

/**
 * Read one of the two strict forms. The work copy and the branch come from the project and the id, and not from the written values: the
 * factory folder can move.
 */
const readOfText = (text: string, id: string, home: string): CliResult<WorkerRead> => {
  const json = parseJsonText(text);
  if (!json.ok) return invalid(json.error);
  if (typeof json.value === 'object' && json.value !== null && keys.folder in json.value) {
    const parsed = folderRecordSchema.safeParse(json.value);
    if (!parsed.success) return invalid(describeIssues(parsed.error));
    if (parsed.data[keys.id] !== id) return invalid('the id differs from the folder name');
    return ok({ state: 'valid', record: folderRecordOf(parsed.data) });
  }
  const parsed = copyRecordSchema.safeParse(json.value);
  if (!parsed.success) return invalid(describeIssues(parsed.error));
  if (parsed.data[keys.id] !== id) return invalid('the id differs from the folder name');
  const project = parsed.data[keys.project];
  return ok({
    state: 'valid',
    record: { id, project, workCopy: workCopyOf(home, project, id), branch: branchOf(id), createdAt: parsed.data[keys.createdAt] },
  });
};

/** What `readCheckedFile` finds: the text, a file that can not be used and the reason, or no file. */
export type CheckedFileRead =
  | { readonly state: 'text'; readonly text: string }
  | { readonly state: 'invalid'; readonly reason: string }
  | { readonly state: 'absent' };

/** A path that `readCheckedFile` checks, and what it is, for the reason: for example `the pointer`. */
export interface NamedPath {
  readonly path: string;
  readonly what: string;
}

/**
 * Read a file below a chain of folders. The folders are checked from the top down, then the file: a part of the wrong kind is
 * invalid, and a part that is missing is absent. The read caps the bytes. The reason never holds a part of the file. The text is read
 * with the lenient decode, unless the caller names `fatal`: then a byte sequence that is not UTF-8 is a failure that names the file.
 * The failure is a fault of the file system, or of the bytes of a `fatal` read.
 */
export const readCheckedFile = async (
  deps: Deps,
  folders: readonly NamedPath[],
  file: NamedPath,
  maxBytes: number,
  decode: TextDecode = 'lenient',
): Promise<CliResult<CheckedFileRead>> => {
  const parts = [
    ...folders.map((folder) => ({ ...folder, kind: 'dir' as const })),
    { ...file, kind: 'file' as const },
  ];
  for (const { path, kind, what } of parts) {
    const found = await deps.fs.stat(path);
    if (!found.ok) return found;
    if (found.value === null) return ok({ state: 'absent' });
    if (found.value !== kind) return ok({ state: 'invalid', reason: `${what} is not a ${kind === 'dir' ? 'folder' : 'file'}` });
  }
  const info = await deps.fs.statInfo(file.path);
  if (!info.ok) return info;
  if (info.value === null) return ok({ state: 'absent' });
  if (info.value.size > maxBytes) return ok({ state: 'invalid', reason: `larger than ${maxBytes} bytes` });
  const text = await deps.fs.readTextLimited(file.path, maxBytes, decode);
  return text.ok ? ok({ state: 'text', text: text.value }) : text;
};

/**
 * Read one file in the folder of a worker, for the record, the pointer to the session, the hold word and the stop mark. The read
 * checks the workers folder, the folder of the worker and the file (`readCheckedFile`). An id that is not a slug is invalid, and no path is touched.
 */
export const readWorkerFile = async (
  deps: Deps,
  home: string,
  id: string,
  file: { readonly of: 'recordFile' | 'lastSessionFile' | 'holdFile' | 'stoppedFile'; readonly what: string; readonly maxBytes: number },
): Promise<CliResult<CheckedFileRead>> => {
  if (!isSlug(id)) return ok({ state: 'invalid', reason: `the ${roles.worker} id is not a slug` });
  const paths = workerPathsOf(home, id);
  return readCheckedFile(
    deps,
    [
      { path: layoutOf(home).workersDir, what: `the ${roles.worker}s folder` },
      { path: paths.dir, what: `the folder of the ${roles.worker}` },
    ],
    { path: paths[file.of], what: file.what },
    file.maxBytes,
  );
};

const readRecordFile = (deps: Deps, home: string, id: string): Promise<CliResult<CheckedFileRead>> =>
  readWorkerFile(deps, home, id, { of: 'recordFile', what: 'the record', maxBytes: workerRecord.maxBytes });

/** Read the record of a worker. The checks of the read are those of `readWorkerFile`, then those of `readOfText`. */
export const readWorkerRecord = async (deps: Deps, home: string, id: string): Promise<CliResult<WorkerRead>> => {
  const found = await readRecordFile(deps, home, id);
  if (!found.ok) return found;
  return found.value.state === 'text' ? readOfText(found.value.text, id, home) : ok(found.value);
};

/**
 * The record of the worker. A worker with no record, or with a record that is not valid, is a wrong id (exit 2). The remedy runs `again`
 * with an id; `tail` is the words that a command needs after the id (for example a flag), and a remedy without it would give a usage
 * error.
 */
export const requireRecord = async (
  deps: Deps,
  home: string,
  id: string,
  again: string,
  tail?: string,
): Promise<CliResult<WorkerRecord>> => {
  const read = await readWorkerRecord(deps, home, id);
  if (!read.ok) return read;
  if (read.value.state === 'valid') return ok(read.value.record);
  const command = tail === undefined ? `${again} ID` : `${again} ID ${tail}`;
  const listed = `Run "${commandText(commandLines.workerList)}" to see the ${roles.worker}s. Then run "${command}" with the id of one of them.`;
  return usageError(
    read.value.state === 'invalid'
      ? `the record of the ${roles.worker} ${id} is not valid: ${read.value.reason}`
      : `the ${roles.worker} ${id} has no record`,
    listed,
  );
};

/**
 * Write the record of a new worker, with the time of the clock, into a file of its own. The file is made with the exclusive
 * call, so a second write for the same id fails (exit 1) and the first record stays as it was, also when two commands race.
 * The fields are checked against the schema before any path is touched, and a failure never repeats a value. The folder of
 * the worker and its inbox folder are made too. The record, the folder of the worker and the workers folder are flushed to the
 * disk. A failure after the record exists leaves the record. The value is the record.
 */
export const writeWorkerRecord = async (deps: Deps, home: string, worker: NewWorker): Promise<CliResult<WorkerRecord>> => {
  const record: WorkerRecord = { ...worker, createdAt: deps.now().toISOString() };
  const checked = record.folder !== undefined
    ? folderRecordSchema.safeParse(folderFileOf(record))
    : copyRecordSchema.safeParse(copyFileOf(record));
  if (!checked.success) return failure(`cannot record the ${roles.worker}: ${describeIssues(checked.error)}`);
  const paths = workerPathsOf(home, record.id);
  const folder = await deps.fs.mkdir(paths.dir, workerRecord.folderMode);
  if (!folder.ok) return folder;
  const created = await deps.fs.writeTextExclusive(paths.recordFile, `${JSON.stringify(checked.data)}\n`, workerRecord.fileMode, true);
  if (!created.ok) return created;
  if (!created.value) return failure(`cannot record the ${roles.worker} ${record.id}: it has a record already`);
  const inbox = await deps.fs.mkdir(paths.inboxDir, workerRecord.folderMode);
  if (!inbox.ok) return inbox;
  // The flush of a file does not keep its name on the disk. The flush of each folder that got a new name does.
  for (const made of [paths.dir, layoutOf(home).workersDir]) {
    const synced = await deps.fs.syncDirectory(made);
    if (!synced.ok) return synced;
  }
  return ok(record);
};

/** Set the settings facts of a folder record that the caller read. The caller holds the state lock. The file keeps its mode. */
export const setWorkerSettings = async (
  deps: Deps, home: string, record: FolderWorkerRecord, settings: SettingsFacts,
): Promise<CliResult<void>> => {
  const next = folderRecordSchema.safeParse(folderFileOf({ ...record, settings }));
  if (!next.success) return failure(`cannot set the settings facts of the ${roles.worker}: ${describeIssues(next.error)}`);
  return deps.fs.writeTextAtomic(workerPathsOf(home, record.id).recordFile, `${JSON.stringify(next.data)}\n`, undefined, true);
};

export interface WorkerRemainder {
  readonly folder: string;
  readonly paths: readonly string[];
  readonly reachedCap: boolean;
}

/** Remove the pointer, hold word, stop mark and record. Remove only empty folders. Report the folder and a capped list of entries if it stays. */
export const removeWorkerRecord = async (deps: Deps, home: string, id: string): Promise<CliResult<WorkerRemainder | null>> => {
  if (!isSlug(id)) return failure(`cannot remove the ${roles.worker}: the id is not a slug`);
  const { dir: folder, lastSessionFile, holdFile, stoppedFile, recordFile, inboxDir } = workerPathsOf(home, id);
  for (const path of [layoutOf(home).workersDir, folder]) {
    const found = await deps.fs.stat(path);
    if (!found.ok) return found;
    if (found.value === null) return ok(null);
    if (found.value !== 'dir') return failure(`cannot remove ${folder}: ${path} is not a folder`);
  }
  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return kind;
  if (kind.value === 'link') {
    const removed = await deps.fs.removeFile(folder);
    return removed.ok ? ok(null) : removed;
  }
  for (const path of [lastSessionFile, holdFile, stoppedFile, recordFile]) {
    const removed = await deps.fs.removeFile(path);
    if (!removed.ok) return removed;
  }
  await deps.fs.removeEmptyDir(inboxDir);
  if ((await deps.fs.removeEmptyDir(folder)).ok) return ok(null);
  const cap = dismissWords.maxInboxShown;
  const names = await deps.fs.listLimited(folder, cap + 1);
  return ok({ folder, paths: names.ok ? names.value.slice(0, cap) : [], reachedCap: names.ok && names.value.length > cap });
};

/** A name from the file system as text for a person: a slug as it is, any other name as an escaped and cut text. */
const shownName = (name: string): string => (isSlug(name) ? name : JSON.stringify(name.slice(0, 40)));

/**
 * Read the record of every worker. A folder with no valid record is named in `invalid` with the reason, and the valid
 * records are listed all the same. A fault of the file system on one record puts that record in `invalid`. A workers folder
 * that is not a folder, or holds more entries than the bound, is a failure.
 */
export const listWorkerRecords = async (deps: Deps, home: string): Promise<CliResult<WorkerList>> => {
  const folder = layoutOf(home).workersDir;
  const found = await deps.fs.stat(folder);
  if (!found.ok) return found;
  if (found.value === null) return ok({ workers: [], invalid: [] });
  if (found.value !== 'dir') return failure(`cannot read ${folder}: it is not a folder`);
  const names = await deps.fs.list(folder);
  if (!names.ok) return names;
  if (names.value.length > workerRecord.maxEntries) {
    return failure(`cannot list the ${roles.worker}s: ${folder} holds more than ${workerRecord.maxEntries} entries`);
  }
  const workers: WorkerRecord[] = [];
  const broken: InvalidWorker[] = [];
  for (const name of names.value) {
    const read = await readWorkerRecord(deps, home, name);
    if (!read.ok) broken.push({ name: shownName(name), reason: read.error.message });
    else if (read.value.state === 'valid') workers.push(read.value.record);
    else if (read.value.state === 'invalid') broken.push({ name: shownName(name), reason: read.value.reason });
    else broken.push({ name: shownName(name), reason: `the folder has no ${files.workerRecord}` });
  }
  return ok({ workers, invalid: broken });
};

/** Get the settings backups that must stay. An unreadable record makes the list incomplete. */
export const workerSettingsBackupsOf = async (deps: Deps, home: string): Promise<CliResult<ReadonlySet<string>>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  const [invalid] = listed.value.invalid;
  if (invalid !== undefined) return failure(`${roles.worker} ${invalid.name}: ${invalid.reason}`);
  return ok(new Set(listed.value.workers.flatMap(({ settings }) =>
    settings !== undefined && 'backup' in settings.before ? [settings.before.backup] : [])));
};
