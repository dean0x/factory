import { dirname } from 'node:path';
import { z } from 'zod';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import { absolutePath } from '../config/primitives.js';
import { applyRecords, commandText, dirs, env, files, mergeBlockNames, packetApplyOf, places, retiredBlockNames } from '../names.js';
import { parseJsonText } from '../state/load.js';
import type { Deps } from './deps.js';
import { isSameOrInsideFolder } from './paths.js';
import { changePrivateFile, readPrivateText, userFileLockPath, userStatePathOf } from './private-file.js';
import { err, ok, type Result } from './result.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const recordSchema = z.strictObject({
  id: z.string().length(2 * applyRecords.idBytes).regex(/^[0-9a-f]+$/),
  [applyRecords.atKey]: z.iso.datetime(),
  root: absolutePath,
  target: z.literal(`${dirs.coordinator}/${files.claudeMd}`),
  // A record of an older package can name a retired block, and it stays readable.
  block: z.string().refine((name) => mergeBlockNames.includes(name) || retiredBlockNames.includes(name)),
  from: z.number().int().positive(),
  to: z.number().int().positive(),
  baseHash: hash.nullable(),
  writtenHash: hash,
});
const storeSchema = z.strictObject({
  schema: z.literal(applyRecords.schema),
  records: z.array(recordSchema).max(applyRecords.maxRecords),
}).refine(({ records }) => new Set(records.map(({ id }) => id)).size === records.length);

type ApplyRecord = Readonly<z.infer<typeof recordSchema>>;
type ApplyRecordInput = Pick<ApplyRecord, 'block' | 'from' | 'to' | 'baseHash' | 'writtenHash'>;
type PendingRecord = Omit<ApplyRecord, typeof applyRecords.atKey>;

export interface PreparedApplyRecord {
  readonly path: string;
  readonly record: PendingRecord;
}

const storeFault = (path: string, reason: string, block: string) => failure(`${path} cannot be used: ${reason}`,
  `Check the store and its folder. If the file is invalid or full, move the file away to keep it as a copy. Then run "${commandText(packetApplyOf(block))}" again.`);

const folderRemedy = (block: string): string =>
  `Set ${env.stateHome} to an absolute folder outside the ${places.folder}, then run "${commandText(packetApplyOf(block))}" again.`;

const storePathOf = async (deps: Deps, home: string, block: string): Promise<CliResult<string>> => {
  const found = await userStatePathOf(deps, files.applyRecords);
  if (!found.ok) return found;
  const path = found.value;
  if (path === null) return failure(`${files.applyRecords} has no state folder`, folderRemedy(block));
  const inside = await isSameOrInsideFolder(deps, home, path);
  if (!inside.ok) return storeFault(path, inside.error.message, block);
  if (inside.value) return safetyRefusal(`${path} is inside the ${places.folder}`, folderRemedy(block));
  for (const [entry, kind] of [[dirname(path), 'dir'], [path, 'file'], [userFileLockPath(path), 'file']] as const) {
    const found = await deps.fs.lstat(entry);
    if (!found.ok) return storeFault(path, found.error.message, block);
    if (found.value !== null && found.value !== kind) return storeFault(path, `${entry} must be a plain ${kind === 'dir' ? 'folder' : 'file'}`, block);
  }
  return ok(path);
};

const recordsOf = (text: string | null): Result<readonly ApplyRecord[], string> => {
  if (text === null) return ok([]);
  const json = parseJsonText(text);
  if (!json.ok) return err('the store is not valid JSON');
  const checked = storeSchema.safeParse(json.value);
  return checked.success ? ok(checked.data.records) : err('the store does not have valid apply records');
};

const storeTextOf = (records: readonly ApplyRecord[]): Result<string, string> => {
  if (records.length > applyRecords.maxRecords) return err(`the store can hold only ${applyRecords.maxRecords} records`);
  const text = `${JSON.stringify({ schema: applyRecords.schema, records })}\n`;
  return Buffer.byteLength(text) <= applyRecords.maxBytes ? ok(text) : err(`the store would exceed ${applyRecords.maxBytes} bytes`);
};

/** Never evict a record to make room. A later rollback must leave every other apply record intact. */
const textWithRecord = (current: string | null, record: ApplyRecord): Result<string, string> => {
  const records = recordsOf(current);
  if (!records.ok) return records;
  if (records.value.some(({ id }) => id === record.id)) return err('the apply id already exists');
  return storeTextOf([...records.value, record]);
};

/** Check the store and available space without a write, before the question. */
export const prepareApplyRecord = async (deps: Deps, home: string, input: ApplyRecordInput): Promise<CliResult<PreparedApplyRecord>> => {
  const path = await storePathOf(deps, home, input.block);
  if (!path.ok) return path;
  const root = await deps.fs.realpath(home);
  if (!root.ok) return root;
  const id = deps.randomHex(applyRecords.idBytes);
  if (!id.ok) return id;
  const record = { ...input, root: root.value, target: `${dirs.coordinator}/${files.claudeMd}` as const, id: id.value };
  const valid = recordSchema.safeParse({ ...record, at: deps.now().toISOString() });
  if (!valid.success) return storeFault(path.value, 'the apply record is not valid', input.block);
  const current = await readPrivateText(deps, path.value, applyRecords.maxBytes);
  if (!current.ok) return storeFault(path.value, current.error, input.block);
  const next = textWithRecord(current.value, valid.data);
  return next.ok ? ok({ path: path.value, record }) : storeFault(path.value, next.error, input.block);
};

interface ApplyRecordChange {
  readonly warning: string | null;
}

const changeRecord = async (
  deps: Deps, { path, record }: PreparedApplyRecord, what: string, change: (current: string | null) => Result<string, string>,
): Promise<CliResult<ApplyRecordChange>> => {
  const checked = await storePathOf(deps, record.root, record.block);
  if (!checked.ok) return checked;
  if (checked.value !== path) return storeFault(path, 'the store path changed during the run', record.block);
  const result = await changePrivateFile(deps, path, applyRecords.maxBytes, async (current) => change(current), { recheckLock: true });
  if (result.ok) return ok({ warning: null });
  return result.error.writeState === 'saved-lock-left'
    ? ok({ warning: `${what}: ${result.error.message}` })
    : storeFault(path, result.error.message, record.block);
};

export const saveApplyRecord = (deps: Deps, prepared: PreparedApplyRecord): Promise<CliResult<ApplyRecordChange>> => {
  const record = { ...prepared.record, at: deps.now().toISOString() };
  return changeRecord(deps, prepared, 'The apply record', (current) => textWithRecord(current, record));
};

export const removeApplyRecord = (deps: Deps, prepared: PreparedApplyRecord): Promise<CliResult<ApplyRecordChange>> =>
  changeRecord(deps, prepared, 'The removal of the apply record', (current) => {
    const records = recordsOf(current);
    if (!records.ok) return records;
    const remaining = records.value.filter(({ id }) => id !== prepared.record.id);
    return remaining.length === records.value.length ? err('this apply id is absent') : storeTextOf(remaining);
  });
