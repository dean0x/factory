import { dirname } from 'node:path';
import { z } from 'zod';
import { failure, type CliResult } from '../cli/errors.js';
import { absolutePath } from '../config/primitives.js';
import { dirs, env, files, mergeBlockNames, mergeRecords } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { Deps } from './deps.js';
import { isSameOrInsideFolder } from './paths.js';
import { changePrivateFile, readPrivateText, userFileLockPath, userStatePathOf } from './private-file.js';
import { err, ok, type Result } from './result.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const recordSchema = z.strictObject({
  id: z.string().length(2 * mergeRecords.idBytes).regex(/^[0-9a-f]+$/),
  at: z.iso.datetime(),
  root: absolutePath,
  target: z.literal(`${dirs.coordinator}/${files.claudeMd}`),
  block: z.string().refine((name) => mergeBlockNames.includes(name)),
  from: z.number().int().positive(),
  to: z.number().int().positive(),
  baseHash: hash.nullable(),
  writtenHash: hash,
});
const storeSchema = z.strictObject({
  schema: z.literal(mergeRecords.schema),
  records: z.array(recordSchema).max(mergeRecords.maxRecords),
}).refine(({ records }) => new Set(records.map(({ id }) => id)).size === records.length);

type MergeRecord = Readonly<z.infer<typeof recordSchema>>;
type MergeRecordInput = Omit<MergeRecord, 'id' | 'at' | 'root' | 'target'>;
type PendingRecord = Omit<MergeRecord, 'at'>;

export interface PreparedMergeRecord {
  readonly path: string;
  readonly record: PendingRecord;
}

const storeFault = (path: string, reason: string) => failure(`${path} cannot be used: ${reason}`,
  'Check the store and its folder. If the file is invalid or full, move the file away to keep it as a copy.');

const storePathOf = async (deps: Deps, home: string): Promise<CliResult<string>> => {
  const found = await userStatePathOf(deps, files.mergeRecords);
  if (!found.ok) return found;
  const path = found.value;
  if (path === null) return failure(`${files.mergeRecords} has no state folder`, `Set ${env.stateHome} to an absolute folder outside the factory folder.`);
  const inside = await isSameOrInsideFolder(deps, home, path);
  if (!inside.ok) return storeFault(path, inside.error.message);
  if (inside.value) return failure(`${path} is inside the factory folder`, `Set ${env.stateHome} to an absolute folder outside the factory folder.`);
  for (const [entry, kind] of [[dirname(path), 'dir'], [path, 'file'], [userFileLockPath(path), 'file']] as const) {
    const found = await deps.fs.lstat(entry);
    if (!found.ok) return storeFault(path, found.error.message);
    if (found.value !== null && found.value !== kind) return storeFault(path, `${entry} must be a plain ${kind === 'dir' ? 'folder' : 'file'}`);
  }
  return ok(path);
};

const recordsOf = (text: string | null): Result<readonly MergeRecord[], string> => {
  if (text === null) return ok([]);
  const json = parseJsonText(text);
  if (!json.ok) return err('the store is not valid JSON');
  const checked = storeSchema.safeParse(json.value);
  return checked.success ? ok(checked.data.records) : err('the store does not have valid apply records');
};

const storeTextOf = (records: readonly MergeRecord[]): Result<string, string> => {
  if (records.length > mergeRecords.maxRecords) return err(`the store can hold only ${mergeRecords.maxRecords} records`);
  const text = `${JSON.stringify({ schema: mergeRecords.schema, records })}\n`;
  return Buffer.byteLength(text) <= mergeRecords.maxBytes ? ok(text) : err(`the store would exceed ${mergeRecords.maxBytes} bytes`);
};

/** Never evict a record to make room. A later rollback must leave every other apply record intact. */
const textWithRecord = (current: string | null, record: MergeRecord): Result<string, string> => {
  const records = recordsOf(current);
  if (!records.ok) return records;
  if (records.value.some(({ id }) => id === record.id)) return err('the apply id already exists');
  return storeTextOf([...records.value, record]);
};

/** Check the store and available space without a write, before the question. */
export const prepareMergeRecord = async (deps: Deps, home: string, input: MergeRecordInput): Promise<CliResult<PreparedMergeRecord>> => {
  const path = await storePathOf(deps, home);
  if (!path.ok) return path;
  const root = await deps.fs.realpath(home);
  if (!root.ok) return root;
  const id = deps.randomHex(mergeRecords.idBytes);
  if (!id.ok) return id;
  const record = { ...input, root: root.value, target: `${dirs.coordinator}/${files.claudeMd}` as const, id: id.value };
  const valid = recordSchema.safeParse({ ...record, at: deps.now().toISOString() });
  if (!valid.success) return storeFault(path.value, 'the apply record is not valid');
  const current = await readPrivateText(deps, path.value, mergeRecords.maxBytes);
  if (!current.ok) return storeFault(path.value, current.error);
  const next = textWithRecord(current.value, valid.data);
  return next.ok ? ok({ path: path.value, record }) : storeFault(path.value, next.error);
};

interface MergeRecordChange {
  readonly warning: string | null;
}

const changeRecord = async (
  deps: Deps, { path, record }: PreparedMergeRecord, change: (current: string | null) => Result<string, string>,
): Promise<CliResult<MergeRecordChange>> => {
  const checked = await storePathOf(deps, record.root);
  if (!checked.ok) return checked;
  if (checked.value !== path) return storeFault(path, 'the store path changed during the run');
  const result = await changePrivateFile(deps, path, mergeRecords.maxBytes, async (current) => change(current), { recheckLock: true });
  if (result.ok) return ok({ warning: null });
  return result.error.writeState === 'saved-lock-left'
    ? ok({ warning: `The apply record: ${result.error.message}` })
    : storeFault(path, result.error.message);
};

export const saveMergeRecord = (deps: Deps, prepared: PreparedMergeRecord): Promise<CliResult<MergeRecordChange>> => {
  const record = { ...prepared.record, at: deps.now().toISOString() };
  return changeRecord(deps, prepared, (current) => textWithRecord(current, record));
};

export const removeMergeRecord = (deps: Deps, prepared: PreparedMergeRecord): Promise<CliResult<MergeRecordChange>> =>
  changeRecord(deps, prepared, (current) => {
    const records = recordsOf(current);
    if (!records.ok) return records;
    const remaining = records.value.filter(({ id }) => id !== prepared.record.id);
    return remaining.length === records.value.length ? err('this apply id is absent') : storeTextOf(remaining);
  });
