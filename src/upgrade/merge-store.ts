import { join, relative } from 'node:path';
import { parseBlocks, sha256Hex, type BlockSpec } from '../blocks/managed.js';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps, PathInfo } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, commandText, maxFileBytes, mergeBlockNames, mergeLimits, privateFile, type CommandText } from '../names.js';
import type { Layout } from '../state/layout.js';
import type { NewFile } from './apply.js';

export const mergeStoreRemedy = `Run "${commandText(commands.upgrade)}" to check the merge store.`;

const storeRefusal = (path: string, reason: string, hint: string): CliResult<never> =>
  safetyRefusal(`cannot use ${path}: ${reason}`, hint);

const runAgain = (command: CommandText): string => `then run "${commandText(command)}" again.`;
const removeItem = (command: CommandText): string => `Remove this item, ${runAgain(command)}`;
const checkAccess = (command: CommandText): string => `Check that you can read and write the merge store. Then run "${commandText(command)}" again.`;

/** True when the folder is there. A path of another kind is a stop. */
const hasFolder = async (deps: Deps, folder: string, command: CommandText): Promise<CliResult<boolean>> => {
  const found = await deps.fs.stat(folder);
  if (!found.ok) return storeRefusal(folder, 'it cannot be checked', checkAccess(command));
  if (found.value !== null && found.value !== 'dir') {
    return storeRefusal(folder, 'it is not a folder', `Move this item away, ${runAgain(command)}`);
  }
  return ok(found.value === 'dir');
};

const storeFolders = (layout: Layout): readonly string[] => [layout.mergeDir, layout.mergeBasesDir];

/** Check both folders before a read, a full backup or a prune. The value is false if the base folder is absent. */
export const checkBaseFolders = async (
  deps: Deps, layout: Layout, command: CommandText = commands.upgrade,
): Promise<CliResult<boolean>> => {
  for (const folder of storeFolders(layout)) {
    const checked = await hasFolder(deps, folder, command);
    if (!checked.ok || !checked.value) return checked;
  }
  return ok(true);
};

const isBaseName = (name: string): boolean => name.length === 64 && /^[0-9a-f]{64}$/.test(name);

const openBase = (deps: Deps, path: string) =>
  deps.fs.openChecked(path, { maxBytes: mergeLimits.maxBytes, decode: 'fatal' });

/** A missing, unreadable or mismatched base is not a merge input. */
export const readBase = async (deps: Deps, layout: Layout, hash: string): Promise<string | null> => {
  if (!isBaseName(hash)) return null;
  const folders = await checkBaseFolders(deps, layout);
  if (!folders.ok || !folders.value) return null;
  const read = await openBase(deps, join(layout.mergeBasesDir, hash));
  if (!read.ok || read.value.state !== 'opened' || read.value.text === null) return null;
  return sha256Hex(read.value.text) === hash ? read.value.text : null;
};

/** Re-read the files after the write and commit, under the state lock. If a read fails, keep every base. */
export const pruneBases = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const folders = await checkBaseFolders(deps, layout);
  if (!folders.ok) return folders;
  if (!folders.value) return ok(undefined);
  const current = new Set<string>();
  for (const path of [layout.claudeMd, layout.workerMd]) {
    const read = await deps.fs.openChecked(path, { maxBytes: maxFileBytes, decode: 'fatal' });
    if (!read.ok) return read;
    if (read.value.state === 'absent') {
      if (path === layout.claudeMd) return ok(undefined);
      continue;
    }
    if (read.value.state !== 'opened' || read.value.text === null) return failure(`cannot read ${path} as plain text`);
    const parsed = parseBlocks(read.value.text);
    if (!parsed.ok) return failure(`cannot read the block markers in ${path}`);
    for (const { sha } of parsed.value) current.add(sha);
  }

  const names = await deps.fs.listLimited(layout.mergeBasesDir, mergeLimits.maxPruneEntries + 1);
  if (!names.ok) return names;
  if (names.value.length > mergeLimits.maxPruneEntries) {
    return failure(
      `${relative(layout.home, layout.mergeBasesDir)} exceeds the prune limit of ${mergeLimits.maxPruneEntries} entries. ` +
        `Check the marker hashes in ${relative(layout.home, layout.claudeMd)} and in ${relative(layout.home, layout.workerMd)} if present. ` +
        `Move entries that match no marker hash out of the base folder until ${mergeLimits.maxPruneEntries} or fewer remain`,
    );
  }

  for (const name of names.value) {
    if (!isBaseName(name) || current.has(name)) continue;
    const path = join(layout.mergeBasesDir, name);
    const kind = await deps.fs.stat(path);
    if (!kind.ok) return kind;
    if (kind.value !== 'file') continue;
    const removed = await deps.fs.removeFile(path);
    if (!removed.ok) return removed;
  }
  return ok(undefined);
};

const baseInfo = async (deps: Deps, layout: Layout, path: string, command: CommandText): Promise<CliResult<PathInfo | null>> => {
  const label = relative(layout.home, path);
  const read = await deps.fs.statInfo(path);
  if (!read.ok) return storeRefusal(label, 'it cannot be checked', checkAccess(command));
  const info = read.value;
  return info === null || info.kind === 'file' ? ok(info) : storeRefusal(label, 'it is not a file', removeItem(command));
};

/** A repair replaces only an existing base. A later rollback must not put bad bytes back. */
const repairBase = async (deps: Deps, layout: Layout, file: NewFile, before: PathInfo, command: CommandText): Promise<CliResult<void>> => {
  const label = relative(layout.home, file.path);
  const folders = await checkBaseFolders(deps, layout, command);
  if (!folders.ok) return folders;
  const found = await baseInfo(deps, layout, file.path, command);
  if (!found.ok) return found;
  const info = found.value;
  if (!folders.value || info === null ||
      info.size !== before.size || info.mtimeMs !== before.mtimeMs) {
    return failure(`${label} changed during the run. Check the file, ${runAgain(command)}`);
  }
  const wrote = await deps.fs.writeTextAtomic(file.path, file.text, privateFile.fileMode);
  return wrote.ok ? wrote : storeRefusal(label, 'it cannot be repaired', checkAccess(command));
};

interface BaseWrite {
  readonly file: NewFile;
  readonly repair: PathInfo | null;
}

/** Check the base targets before a backup. Null means this run has no base targets. */
export const planBaseWrites = async (
  deps: Deps,
  layout: Layout,
  templates: readonly BlockSpec[],
  command: CommandText,
): Promise<CliResult<readonly BaseWrite[] | null>> => {
  const targets = templates.filter(({ name }) => mergeBlockNames.includes(name));
  if (targets.length === 0) return ok(null);
  const folders = await checkBaseFolders(deps, layout, command);
  if (!folders.ok) return folders;
  const result: BaseWrite[] = [];
  const seen = new Set<string>();
  for (const { body } of targets) {
    if (Buffer.byteLength(body, 'utf8') > mergeLimits.maxBytes) {
      return failure(`the base would be larger than ${mergeLimits.maxBytes} bytes`);
    }
    const path = join(layout.mergeBasesDir, sha256Hex(body));
    if (seen.has(path)) continue;
    seen.add(path);
    const file: NewFile = { path, text: body, expected: null, mode: privateFile.fileMode };
    const existing = await baseInfo(deps, layout, path, command);
    if (!existing.ok) return existing;
    const info = existing.value;
    if (info === null) {
      result.push({ file, repair: null });
      continue;
    }
    // Start does not check the body. Upgrade checks it before it uses a base.
    if (command === commands.start) continue;
    const old = await openBase(deps, path);
    if (old.ok && old.value.state === 'opened' && old.value.text === body) continue;
    result.push({ file, repair: info });
  }
  return ok(result);
};

/** Keep the usable bases in the backup. The repair writes the same path with the rendered body. */
export const skipBaseCopies = (plans: readonly BaseWrite[] | null): readonly string[] =>
  (plans ?? []).filter(({ repair }) => repair !== null).map(({ file }) => file.path);

/** Repair existing bases under the lock. The caller writes new bases before the blocks and rolls them back on failure. */
const applyBaseWrites = async (
  deps: Deps,
  layout: Layout,
  plans: readonly BaseWrite[] | null,
  command: CommandText,
  repairedPaths?: string[],
): Promise<CliResult<readonly NewFile[]>> => {
  if (plans === null) return ok([]);
  const allowed = await prepareStoreFolders(deps, storeFolders(layout), command);
  if (!allowed.ok) return allowed;

  const newFiles: NewFile[] = [];
  for (const { file, repair } of plans) {
    if (repair === null) newFiles.push(file);
    else {
      const repaired = await repairBase(deps, layout, file, repair, command);
      if (!repaired.ok) return repaired;
      repairedPaths?.push(relative(layout.home, file.path));
    }
  }
  return ok(newFiles);
};

export const baseFilesFor = async (
  deps: Deps,
  layout: Layout,
  templates: readonly BlockSpec[],
  command: CommandText,
  repairedPaths?: string[],
): Promise<CliResult<readonly NewFile[]>> => {
  const plans = await planBaseWrites(deps, layout, templates, command);
  return plans.ok ? applyBaseWrites(deps, layout, plans.value, command, repairedPaths) : plans;
};

const prepareStoreFolders = async (
  deps: Deps, folders: readonly string[], command: CommandText,
): Promise<CliResult<void>> => {
  for (const folder of folders) {
    const prepared = await deps.fs.mkdir(folder, privateFile.folderMode);
    if (!prepared.ok) return storeRefusal(folder, 'it cannot be prepared', checkAccess(command));
  }
  return ok(undefined);
};

/**
 * The files in the two packet folders of an older version, by path from the home: the open packets with their drafts, and the closed
 * ones that a stopped run left. Both folders hold files only. No command reads them, so they stay as they are.
 */
export const packetFilesOf = async (deps: Deps, layout: Layout): Promise<CliResult<readonly string[]>> => {
  const paths: string[] = [];
  for (const dir of [layout.mergePacketsDir, layout.mergeClosingDir]) {
    const folder = await deps.fs.stat(dir);
    if (!folder.ok) return folder;
    if (folder.value !== 'dir') continue;
    const names = await deps.fs.listLimited(dir, mergeLimits.maxPruneEntries);
    if (!names.ok) return names;
    paths.push(...names.value.map((name) => relative(layout.home, join(dir, name))).sort());
  }
  return ok(paths);
};
