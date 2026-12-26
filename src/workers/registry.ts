import { join } from 'node:path';
import { z } from 'zod';
import { absolutePath, branchName, isSlug, pathText, slug } from '../config/primitives.js';
import type { FactoryConfig } from '../config/schema.js';
import { failure, safetyRefusal, usageError, type CliResult } from '../cli/errors.js';
import type { Deps, TextDecode } from '../core/deps.js';
import { comparable } from '../core/paths.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { LINK_REMEDY, writeInFolder } from '../core/safe-write.js';
import { describeIssues } from '../core/zod.js';
import { commandLines, commandText, files, program, roles, schemaIds, workerRecord } from '../names.js';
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

/** The workers of the list that use this folder of the user. A record holds the real path, so the written paths are compared. */
export const workersInFolder = (deps: Deps, workers: readonly WorkerRecord[], folder: string): readonly FolderWorkerRecord[] =>
  workers.filter((record): record is FolderWorkerRecord =>
    record.folder !== undefined && comparable(deps, record.folder) === comparable(deps, folder));

/** What a caller gives to make a record. The write sets the schema id and the time. */
export type NewWorker = Omit<CopyWorkerRecord, 'createdAt'> | Omit<FolderWorkerRecord, 'createdAt'>;

/**
 * What a read finds: a valid record, a file that is not valid and the reason, or no record. A file that is well formed but names
 * a work copy or a branch that is not the one of its worker is invalid with `mismatch` set: a command that starts or ends a session
 * stops with a security refusal for it, and every other reader treats it as any invalid file.
 */
export type WorkerRead =
  | { readonly state: 'valid'; readonly record: WorkerRecord }
  | { readonly state: 'invalid'; readonly reason: string; readonly mismatch?: true }
  | { readonly state: 'absent' };

/** The branch of a worker. It starts at the head of the clone of the project. */
export const branchOf = (id: string): string => `${roles.worker}/${id}`;

/**
 * The work copy of a worker: `work-copies/<project>/<id>` of the factory folder. The path is fully derived from the project and the
 * id, so a reader compares the written path with this one and trusts no other.
 */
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

const mismatch = (reason: string): CliResult<WorkerRead> => ok({ state: 'invalid', reason, mismatch: true });

/**
 * Read one of the two strict forms. A copy record must name the work copy and branch that Factory gives the worker.
 * For a mismatch, the reason names the expected value and never the written one.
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
  const record: CopyWorkerRecord = {
    id: parsed.data[keys.id],
    project: parsed.data[keys.project],
    workCopy: parsed.data[keys.workCopy],
    branch: parsed.data[keys.branch],
    createdAt: parsed.data[keys.createdAt],
  };
  const expectedCopy = workCopyOf(home, record.project, record.id);
  if (record.workCopy !== expectedCopy) return mismatch(`the work copy of the record is not ${expectedCopy}`);
  if (record.branch !== branchOf(record.id)) return mismatch(`the branch of the record is not ${branchOf(record.id)}`);
  return ok({ state: 'valid', record });
};

/** Why `readCheckedFile` finds a file invalid: a part of the chain is a link, a part is of the wrong kind, or the file is above the limit. */
export type FileFault = 'link' | 'wrong-kind' | 'size';

/** What `readCheckedFile` finds: the text, a file that can not be used with the reason and the cause, or no file. */
export type CheckedFileRead =
  | { readonly state: 'text'; readonly text: string }
  | { readonly state: 'invalid'; readonly reason: string; readonly cause: 'link'; readonly part: 'file' | 'folder' }
  | { readonly state: 'invalid'; readonly reason: string; readonly cause: Exclude<FileFault, 'link'> }
  | { readonly state: 'absent' };

/**
 * What a read of one file in the folder of a worker finds: the text, a file that can not be read and the reason, or no file. A reader
 * that builds the invalid value from another check (an id that is not a slug) gives no cause.
 */
export type WorkerFileRead = CheckedFileRead | { readonly state: 'invalid'; readonly reason: string };

/** A path that `readCheckedFile` checks, and what it is, for the reason: for example `the pointer`. */
export interface NamedPath {
  readonly path: string;
  readonly what: string;
}

/**
 * Read a file below a chain of folders. The folders are checked from the top down, then the file: a part that is a link or of
 * the wrong kind is invalid, and a part that is missing is absent. The read never follows a link and caps the bytes. The reason
 * never holds a part of the file. An invalid value has a cause (`link`, `kind` or `size`), so a caller can give a link another exit code
 * than a file of the wrong kind. The text is read with the lenient decode, unless the caller names `fatal`: then a byte sequence that
 * is not UTF-8 is a failure that names the file. The failure is a fault of the file system, or of the bytes of a `fatal` read.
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
    const found = await deps.fs.lstat(path);
    if (!found.ok) return found;
    if (found.value === null) return ok({ state: 'absent' });
    if (found.value === 'link') return ok({ state: 'invalid', reason: `${what} is a link`, cause: 'link', part: kind === 'dir' ? 'folder' : 'file' });
    if (found.value !== kind) {
      return ok({ state: 'invalid', reason: `${what} is not a ${kind === 'dir' ? 'folder' : 'file'}`, cause: 'wrong-kind' });
    }
  }
  const info = await deps.fs.statInfo(file.path);
  if (!info.ok) return info;
  if (info.value === null) return ok({ state: 'absent' });
  if (info.value.size > maxBytes) return ok({ state: 'invalid', reason: `larger than ${maxBytes} bytes`, cause: 'size' });
  const text = await deps.fs.readTextLimited(file.path, maxBytes, decode);
  return text.ok ? ok({ state: 'text', text: text.value }) : text;
};

/**
 * Read one file in the folder of a worker, for the record, the pointer to the session and the hold word. The read checks the workers
 * folder, the folder of the worker and the file (`readCheckedFile`). An id that is not a slug is invalid, and no path is touched.
 */
export const readWorkerFile = async (
  deps: Deps,
  home: string,
  id: string,
  file: { readonly of: 'recordFile' | 'lastSessionFile' | 'holdFile'; readonly what: string; readonly maxBytes: number },
): Promise<CliResult<WorkerFileRead>> => {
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

const readRecordFile = (deps: Deps, home: string, id: string): Promise<CliResult<WorkerFileRead>> =>
  readWorkerFile(deps, home, id, { of: 'recordFile', what: 'the record', maxBytes: workerRecord.maxBytes });

/** Read the record of a worker. The checks of the read are those of `readWorkerFile`, then those of `readOfText`. */
export const readWorkerRecord = async (deps: Deps, home: string, id: string): Promise<CliResult<WorkerRead>> => {
  const found = await readRecordFile(deps, home, id);
  if (!found.ok) return found;
  return found.value.state === 'text' ? readOfText(found.value.text, id, home) : ok(found.value);
};

/**
 * Whether a worker has the id. Workers and child nodes share one id space, so a command that names a child checks this. The id is
 * taken when the config names a worker with it, or when the workers folder holds a folder of that name with a record file, valid
 * or not: a file that can not be read still marks the id as used. A fault of the file system is an error.
 */
export const workerHasId = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  id: string,
): Promise<CliResult<boolean>> => {
  if (Object.hasOwn(config.core.workers, id)) return ok(true);
  const read = await readWorkerRecord(deps, home, id);
  return read.ok ? ok(read.value.state !== 'absent') : read;
};

/**
 * The record of the worker. A worker with no record, or with a record that is not valid, is a wrong id (exit 2). A record that names
 * a work copy or a branch that is not the one of its worker is a security stop (exit 4): a command that starts or ends a session
 * must not act on it. The message names the record file and what differs. The remedy runs `again` with the id; `tail` is the words that
 * a command needs after the id (for example a flag), and a remedy without it would give a usage error.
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
  const commandFor = (word: string): string => (tail === undefined ? `${again} ${word}` : `${again} ${word} ${tail}`);
  if (read.value.state === 'invalid' && read.value.mismatch === true) {
    return safetyRefusal(
      `the record ${workerPathsOf(home, id).recordFile} of the ${roles.worker} ${id} is not the record that ${program} wrote: ${read.value.reason}`,
      `Check who changed the file, and restore it from a copy that you trust. Then run "${commandFor(id)}" again.`,
    );
  }
  const listed = `Run "${commandText(commandLines.workerList)}" to see the ${roles.worker}s. Then run "${commandFor('ID')}" with the id of one of them.`;
  return usageError(
    read.value.state === 'invalid'
      ? `the record of the ${roles.worker} ${id} is not valid: ${read.value.reason}`
      : `the ${roles.worker} ${id} has no record`,
    listed,
  );
};

/** Whether the folder exists. A link is a security stop (exit 4) and is never followed. A path of another kind is a failure. */
const folderExists = async (deps: Deps, path: string): Promise<CliResult<boolean>> => {
  const found = await deps.fs.lstat(path);
  if (!found.ok) return found;
  if (found.value === 'link') return safetyRefusal(`cannot write in ${path}: it is a link`, LINK_REMEDY);
  if (found.value !== null && found.value !== 'dir') return failure(`cannot write in ${path}: it is not a folder`);
  return ok(found.value === 'dir');
};

/** Make the folder when it does not exist, with a check for a link before and after the make. */
const ensureFolder = async (deps: Deps, path: string): Promise<CliResult<void>> => {
  const exists = await folderExists(deps, path);
  if (!exists.ok) return exists;
  if (exists.value) return ok(undefined);
  const made = await deps.fs.mkdir(path, workerRecord.folderMode);
  if (!made.ok) return made;
  // A link can take the place of the new folder before the next write.
  const again = await folderExists(deps, path);
  if (!again.ok) return again;
  return again.value ? ok(undefined) : failure(`cannot write in ${path}: the folder is gone`);
};

/**
 * Write the record of a new worker, with the time of the clock, into a file of its own. The file is made with the exclusive
 * call, so a second write for the same id fails (exit 1) and the first record stays as it was, also when two commands race.
 * The fields are checked against the schema before any path is touched, and a failure never repeats a value. The folder of
 * the worker and its inbox folder are made too. A folder that is a link is a security stop (exit 4). A failure after the
 * record exists leaves the record. The value is the record.
 */
export const writeWorkerRecord = async (deps: Deps, home: string, worker: NewWorker): Promise<CliResult<WorkerRecord>> => {
  const record: WorkerRecord = { ...worker, createdAt: deps.now().toISOString() };
  const checked = record.folder !== undefined
    ? folderRecordSchema.safeParse(folderFileOf(record))
    : copyRecordSchema.safeParse(copyFileOf(record));
  if (!checked.success) return failure(`cannot record the ${roles.worker}: ${describeIssues(checked.error)}`);
  const paths = workerPathsOf(home, record.id);
  for (const folder of [layoutOf(home).workersDir, paths.dir]) {
    const ready = await ensureFolder(deps, folder);
    if (!ready.ok) return ready;
  }
  const created = await deps.fs.writeTextExclusive(paths.recordFile, `${JSON.stringify(checked.data)}\n`, workerRecord.fileMode);
  if (!created.ok) return created;
  if (!created.value) return failure(`cannot record the ${roles.worker} ${record.id}: it has a record already`);
  const inbox = await ensureFolder(deps, paths.inboxDir);
  return inbox.ok ? ok(record) : inbox;
};

/** Set the settings facts of a folder record only if it still is the record that the caller read. */
export const setWorkerSettings = async (
  deps: Deps, home: string, expected: FolderWorkerRecord, settings: SettingsFacts,
): Promise<CliResult<void>> => {
  const { id } = expected;
  const next = folderRecordSchema.safeParse(folderFileOf({ ...expected, settings }));
  if (!next.success) return failure(`cannot set the settings facts of the ${roles.worker}: ${describeIssues(next.error)}`);
  const { dir, recordFile } = workerPathsOf(home, id);
  const plain = await requireNoLinks(deps, home, [recordFile]);
  if (!plain.ok) return plain;
  const old = await readRecordFile(deps, home, id);
  if (!old.ok) return old;
  const changed = () => failure(`cannot write ${recordFile}: the record changed or is gone`);
  if (old.value.state !== 'text') return changed();
  const { text } = old.value;
  const read = readOfText(text, id, home);
  if (!read.ok) return read;
  if (read.value.state !== 'valid') return changed();
  const { record } = read.value;
  if (record.folder === undefined || JSON.stringify(folderFileOf(record)) !== JSON.stringify(folderFileOf(expected))) return changed();
  const info = await deps.fs.lstatInfo(recordFile);
  if (!info.ok) return info;
  if (info.value?.kind !== 'file') return changed();
  const { mode } = info.value;
  return writeInFolder(deps, {
    parent: layoutOf(home).workersDir, folder: dir, name: files.workerRecord, mode, existingFolder: true,
  }, `${JSON.stringify(next.data)}\n`, async (temporary) => {
    const exact = await deps.fs.chmod(temporary, mode);
    if (!exact.ok) return exact;
    const stillPlain = await requireNoLinks(deps, home, [recordFile]);
    if (!stillPlain.ok) return stillPlain;
    const current = await readRecordFile(deps, home, id);
    if (!current.ok) return current;
    return current.value.state === 'text' && current.value.text === text ? ok(undefined) : changed();
  });
};

/**
 * Remove the folder of a worker with everything in it: its record, its pointer and its inbox. A workers folder or a folder of the
 * worker that is a link is a security stop (exit 4), and nothing is removed. A folder that is not there is removed already. An id
 * that is not a slug is a failure, and no path is touched.
 */
export const removeWorkerRecord = async (deps: Deps, home: string, id: string): Promise<CliResult<void>> => {
  if (!isSlug(id)) return failure(`cannot remove the ${roles.worker}: the id is not a slug`);
  const folder = workerPathsOf(home, id).dir;
  for (const path of [layoutOf(home).workersDir, folder]) {
    const found = await deps.fs.lstat(path);
    if (!found.ok) return found;
    if (found.value === null) return ok(undefined);
    if (found.value === 'link') return safetyRefusal(`cannot remove ${folder}: ${path} is a link`, LINK_REMEDY);
    if (found.value !== 'dir') return failure(`cannot remove ${folder}: ${path} is not a folder`);
  }
  return deps.fs.remove(folder);
};

/** A name from the file system as text for a person: a slug as it is, any other name as an escaped and cut text. */
const shownName = (name: string): string => (isSlug(name) ? name : JSON.stringify(name.slice(0, 40)));

/**
 * Read the record of every worker. A folder with no valid record is named in `invalid` with the reason, and the valid
 * records are listed all the same. A fault of the file system on one record puts that record in `invalid`. A workers folder
 * that is a link is a security stop (exit 4), and one that is not a folder, or holds more entries than the bound, is a
 * failure. No record is read through a link.
 */
export const listWorkerRecords = async (deps: Deps, home: string): Promise<CliResult<WorkerList>> => {
  const folder = layoutOf(home).workersDir;
  const found = await deps.fs.lstat(folder);
  if (!found.ok) return found;
  if (found.value === null) return ok({ workers: [], invalid: [] });
  if (found.value === 'link') return safetyRefusal(`cannot read ${folder}: it is a link`, LINK_REMEDY);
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
