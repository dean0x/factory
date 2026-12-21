import { join } from 'node:path';
import { sha256Hex, type BlockSpec } from '../blocks/managed.js';
import { safetyRefusal, type CliResult } from '../cli/errors.js';
import { accessFaultOf } from '../core/access.js';
import type { Deps, PathInfo } from '../core/deps.js';
import { preparePrivateFolder } from '../core/private-file.js';
import { ok } from '../core/result.js';
import { commands, commandText, dirs, files, maxFileBytes, mergeBlockNames, mergeLimits, privateFile, type CommandName } from '../names.js';
import { ignoresLine, MERGE_GITIGNORE_LINE, negatedLineByName } from '../state/files.js';
import type { Layout } from '../state/layout.js';
import type { NewFile } from './apply.js';

const RUN_UPGRADE = `Run "${commandText(commands.upgrade)}" to check the merge store.`;

const storeRefusal = (path: string, reason: string): CliResult<never> =>
  safetyRefusal(`cannot use ${path}: ${reason}`, RUN_UPGRADE);

/** Use the ignore file on disk, not the planned text or its presence in the Git index. */
export const canStoreBases = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const path = layout.stateGitignoreFile;
  const read = await deps.fs.openChecked(path, { uid: null, maxBytes: maxFileBytes, access: 'content', decode: 'fatal' });
  const label = join(dirs.state, files.gitignore);
  if (!read.ok || read.value.state !== 'opened' || read.value.text === null) {
    return storeRefusal(label, 'it is absent or cannot be read as plain text');
  }
  const { text } = read.value;
  if (negatedLineByName(text, MERGE_GITIGNORE_LINE) !== undefined || !ignoresLine(text, MERGE_GITIGNORE_LINE)) {
    return storeRefusal(label, `it must ignore ${MERGE_GITIGNORE_LINE}`);
  }
  return ok(undefined);
};

/** Check the path itself before any use of the folder. */
const checkedFolder = async (deps: Deps, folder: string): Promise<CliResult<PathInfo | null>> => {
  const found = await deps.fs.lstatInfo(folder);
  if (!found.ok) return storeRefusal(folder, 'it cannot be checked');
  const info = found.value;
  if (info === null) return ok(null);
  if (info.kind !== 'dir') return storeRefusal(folder, 'it is not a plain folder');
  if (accessFaultOf(deps, info) !== null) return storeRefusal(folder, 'it belongs to another user or other users can write it');
  return ok(info);
};

const storeFolders = (layout: Layout): readonly string[] => [layout.mergeDir, layout.mergeBasesDir];

/** A full backup must not read a store folder that the base reader would refuse. */
export const checkBaseFolders = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  for (const folder of storeFolders(layout)) {
    const checked = await checkedFolder(deps, folder);
    if (!checked.ok) return checked;
    if (checked.value === null) break;
  }
  return ok(undefined);
};

const openBase = (deps: Deps, path: string) =>
  deps.fs.openChecked(path, { uid: deps.uid, maxBytes: mergeLimits.maxBytes, decode: 'fatal' });

/** A missing, unreadable or mismatched base is not a merge input. */
export const readBase = async (deps: Deps, layout: Layout, hash: string): Promise<string | null> => {
  if (!/^[0-9a-f]{64}$/.test(hash) || hash.length !== 64) return null;
  for (const folder of storeFolders(layout)) {
    const checked = await checkedFolder(deps, folder);
    if (!checked.ok || checked.value === null) return null;
  }
  const read = await openBase(deps, join(layout.mergeBasesDir, hash));
  if (!read.ok || read.value.state !== 'opened' || read.value.text === null) return null;
  return sha256Hex(read.value.text) === hash ? read.value.text : null;
};

/** Prepare writes of rendered bodies under the state lock. The caller writes them before the blocks and rolls them back on failure. */
export const baseFilesFor = async (
  deps: Deps,
  layout: Layout,
  templates: readonly BlockSpec[],
  command: CommandName,
): Promise<CliResult<readonly NewFile[]>> => {
  const targets = templates.filter(({ name }) => mergeBlockNames.includes(name));
  if (targets.length === 0) return ok([]);
  const allowed = await canStoreBases(deps, layout);
  if (!allowed.ok) return allowed;

  const needsMode: string[] = [];
  for (const folder of storeFolders(layout)) {
    const checked = await checkedFolder(deps, folder);
    if (!checked.ok) return checked;
    if (checked.value?.mode !== privateFile.folderMode) needsMode.push(folder);
  }
  for (const folder of needsMode) {
    const prepared = await preparePrivateFolder(deps, join(folder, dirs.mergeBases));
    if (!prepared.ok) return storeRefusal(folder, prepared.error.message);
  }

  const result: NewFile[] = [];
  const seen = new Set<string>();
  for (const { body } of targets) {
    if (Buffer.byteLength(body, 'utf8') > mergeLimits.maxBytes) {
      return storeRefusal(layout.mergeBasesDir, `the base would be larger than ${mergeLimits.maxBytes} bytes`);
    }
    const path = join(layout.mergeBasesDir, sha256Hex(body));
    if (seen.has(path)) continue;
    seen.add(path);
    if (command === commands.start) {
      // Launch does not read base bodies. A later upgrade checks the hash before it uses a base.
      const existing = await deps.fs.lstatInfo(path);
      if (!existing.ok) return storeRefusal(path, existing.error.message);
      const info = existing.value;
      if (info !== null) {
        if (info.kind !== 'file' || info.mode !== privateFile.fileMode || accessFaultOf(deps, info) !== null) {
          return storeRefusal(path, 'it is not a readable private file');
        }
        continue;
      }
      result.push({ path, text: body, expected: null, mode: privateFile.fileMode });
      continue;
    }
    const old = await openBase(deps, path);
    if (!old.ok) return storeRefusal(path, old.error.message);
    const found = old.value;
    if (found.state === 'absent') result.push({ path, text: body, expected: null, mode: privateFile.fileMode });
    else if (found.state !== 'opened' || found.text === null || found.info.mode !== privateFile.fileMode) {
      return storeRefusal(path, 'it is not a readable private file');
    } else if (found.text !== body) {
      result.push({ path, text: body, expected: found.text, mode: privateFile.fileMode });
    }
  }
  return ok(result);
};
