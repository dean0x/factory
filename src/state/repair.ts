import { join, relative } from 'node:path';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import {
  GIT_ENTRY, changeStateIndex, isFileMode, readStateIndex, requireGitAccepts, requireNoReservedFilterNames, requireNoStateFilters,
  requireStateRepoReady, sameEntry, stateBlobId, stateBlobTextOf, stateEntriesForCommit, stateFileBlobId, stateFileBlobIds, stateHeadOf, stateRepairStatusOf,
  type IndexEntry, type StateEntries, type StateRepoReady, type TreeEntry,
} from '../core/git.js';
import { ok } from '../core/result.js';
import { LINK_REMEDY, requireNoLinks, shownPath } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { commandLines, commandText, dirs, keptTexts, maxFileBytes, stateRepair } from '../names.js';
import { workerSettingsBackupsOf } from '../workers/registry.js';
import { decisionRecordIdOf } from './decision-path.js';
import { keepText, pruneKeptTexts } from './kept-texts.js';
import { repairPaths, type Layout } from './layout.js';
import { saveState, type SaveFile } from './save.js';
import { withStateLock } from './state-lock.js';

const isRepairPath = (path: string): boolean => repairPaths.fixed.includes(path) || decisionRecordIdOf(path) !== undefined;

const foldersOf = (layout: Layout) => [layout.stateDir, join(layout.stateDir, GIT_ENTRY), layout.backupsDir,
  join(layout.stateDir, dirs.profile), join(layout.stateDir, repairPaths.recordFolder)];

const checkFolders = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const folders = foldersOf(layout);
  const plain = await requireNoLinks(deps, layout.home, folders);
  if (!plain.ok) return plain;
  for (const path of folders) {
    const found = await deps.fs.lstat(path);
    if (!found.ok) return found;
    if (found.value !== 'dir' && (found.value !== null || path === layout.stateDir || path === join(layout.stateDir, GIT_ENTRY))) {
      return failure(`${shownPath(relative(layout.home, path))} is not a plain folder`);
    }
  }
  return ok(undefined);
};

const badFile = (path: string, reason: string): CliResult<never> => failure(`cannot repair ${shownPath(path)}: ${reason}`);
const tooLarge = (path: string) => badFile(path, `the text is larger than ${maxFileBytes} bytes`);

interface DiskInfo {
  readonly mode: string;
  readonly size: number;
  readonly permissions: number;
}

type DiskEntry = DiskInfo & IndexEntry;

const diskInfoOf = async (deps: Deps, layout: Layout, name: string): Promise<CliResult<DiskInfo | null>> => {
  const path = join(layout.stateDir, name);
  const plain = await requireNoLinks(deps, layout.home, [path]);
  if (!plain.ok) return plain;
  const found = await deps.fs.lstatInfo(path);
  if (!found.ok || found.value === null) return found.ok ? ok(null) : found;
  if (found.value.kind !== 'file') return badFile(name, 'it is not a plain file');
  const { mode, size } = found.value;
  if (size > maxFileBytes) return tooLarge(name);
  return ok({ mode: (mode & 0o100) !== 0 ? '100755' : '100644', size, permissions: mode });
};

const diskEntryOf = async (deps: Deps, layout: Layout, name: string): Promise<CliResult<DiskEntry | null>> => {
  const info = await diskInfoOf(deps, layout, name);
  if (!info.ok || info.value === null) return info.ok ? ok(null) : info;
  const id = await stateFileBlobId(deps, layout.stateDir, name);
  return id.ok ? ok({ ...info.value, id: id.value }) : id;
};

const diskEntriesOf = async (deps: Deps, layout: Layout, names: readonly string[]): Promise<CliResult<ReadonlyMap<string, DiskEntry>>> => {
  const onDisk = new Map<string, DiskInfo>();
  for (const name of names) {
    const info = await diskInfoOf(deps, layout, name);
    if (!info.ok) return info;
    if (info.value !== null) onDisk.set(name, info.value);
  }
  const ids = await stateFileBlobIds(deps, layout.stateDir, [...onDisk.keys()]);
  if (!ids.ok) return ids;
  const entries = new Map<string, DiskEntry>();
  for (const [name, info] of onDisk) {
    const id = ids.value.get(name);
    if (id === undefined) return badFile(name, 'Git gave no object id for the file');
    entries.set(name, { ...info, id });
  }
  return ok(entries);
};

interface RepairEntry {
  readonly path: string;
  readonly head: TreeEntry | null;
  readonly index: IndexEntry | null;
  readonly disk: DiskEntry | null;
}
interface RepairSurvey {
  readonly head: string | null;
  readonly changed: readonly RepairEntry[];
  readonly other: readonly string[];
  readonly index: StateEntries;
  readonly entries: readonly RepairEntry[];
}

const recordNames = async (deps: Deps, layout: Layout): Promise<CliResult<readonly string[]>> => {
  const dir = repairPaths.recordFolder;
  const folder = join(layout.stateDir, dir);
  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok([]);
  const entries = await deps.fs.listLimited(folder, stateRepair.maxRecords + 1);
  if (!entries.ok) return entries;
  if (entries.value.length > stateRepair.maxRecords) return badFile(dir, `the folder has more than ${stateRepair.maxRecords} entries`);
  return ok(entries.value.map((name) => `${dir}/${name}`));
};

/** Git omits ignored work tree records. Join the names in Git with the names in the records folder. */
const surveyRepair = async (deps: Deps, layout: Layout): Promise<CliResult<RepairSurvey>> => {
  const folders = await checkFolders(deps, layout);
  if (!folders.ok) return folders;
  const dir = layout.stateDir;
  const git = await requireGitAccepts(deps, dir, commandLines.stateRepair);
  if (!git.ok) return git;
  const filterNames = await requireNoReservedFilterNames(deps, dir, commandLines.stateRepair);
  if (!filterNames.ok) return filterNames;
  const head = await stateHeadOf(deps, dir);
  if (!head.ok) return head;
  const tree = await stateEntriesForCommit(deps, dir, head.value, [...repairPaths.fixed, repairPaths.recordFolder]);
  if (!tree.ok) return tree;
  const records = await recordNames(deps, layout);
  if (!records.ok) return records;
  const known = [...repairPaths.fixed, ...tree.value.keys(), ...records.value];
  const plain = await requireNoStateFilters(deps, dir, new Set(known.filter(isRepairPath)), commandLines.stateRepair);
  if (!plain.ok) return plain;
  const status = await stateRepairStatusOf(deps, dir);
  if (!status.ok) return status;
  const names = [...new Set([...known, ...status.value.map(({ path }) => path)])].sort();
  const variant = names.find((name) => !isRepairPath(name) && isRepairPath(name.toLowerCase()));
  if (variant !== undefined) return badFile(variant, 'Git or the work tree uses another letter case');
  const targets = names.filter(isRepairPath);
  const inIndex = await readStateIndex(deps, dir, targets);
  if (!inIndex.ok) return inIndex;
  const workTree = await diskEntriesOf(deps, layout, targets);
  if (!workTree.ok) return workTree;
  const changed: RepairEntry[] = [];
  const entries: RepairEntry[] = [];
  let total = 0;
  for (const path of targets) {
    const headEntry = tree.value.get(path) ?? null;
    const index = inIndex.value.get(path) ?? null;
    const disk = workTree.value.get(path) ?? null;
    const entry = { path, head: headEntry, index, disk };
    entries.push(entry);
    if (sameEntry(headEntry, index) && sameEntry(headEntry, disk)) continue;
    if (changed.length === stateRepair.maxChanged) return failure(`more than ${stateRepair.maxChanged} changed board files`);
    if ((headEntry?.size ?? 0) > maxFileBytes) return tooLarge(path);
    total += (headEntry?.size ?? 0) + (disk?.size ?? 0);
    if (total > stateRepair.maxTotalBytes) return failure(`the repair texts exceed ${stateRepair.maxTotalBytes} bytes`);
    changed.push(entry);
  }
  const other = [...new Set(status.value.map(({ path }) => path).filter((path) => !isRepairPath(path)))].sort();
  return ok({ head: head.value, changed, other, index: inIndex.value, entries });
};

/** An answer of the decision log on disk that the last commit does not hold. */
export interface LostAnswer {
  readonly item: string;
  readonly decision: string;
}

/** The answers that an undo takes out of the log, or null when the log on disk can not be read. */
export type LostAnswers = readonly LostAnswer[] | null;

export interface RepairList {
  readonly changed: readonly string[];
  readonly other: readonly string[];
  readonly answers: LostAnswers;
}

export type RepairSide = 'last-commit' | 'disk';

export type ReadRepairText = (path: string, side: RepairSide) => Promise<CliResult<string | null>>;

/** A read with no write. For undo, it runs under the state lock and before the first copy. */
export type FindLostAnswers = (readText: ReadRepairText) => Promise<LostAnswers>;

export const listRepair = async (deps: Deps, layout: Layout, findLost: FindLostAnswers): Promise<CliResult<RepairList>> => {
  const survey = await surveyRepair(deps, layout);
  if (!survey.ok) return survey;
  const { changed, other, entries } = survey.value;
  const answers = await findLost(textReaderOf(deps, layout, entries, []));
  return ok({ changed: changed.map(({ path }) => path), other, answers });
};

interface RepairText extends RepairEntry {
  readonly before: string | null;
  readonly after: string | null;
}

const diskTextOf = async (deps: Deps, layout: Layout, name: string): Promise<CliResult<string>> => {
  const path = join(layout.stateDir, name);
  const plain = await requireNoLinks(deps, layout.home, [path]);
  if (!plain.ok) return plain;
  const read = await deps.fs.openChecked(path, { uid: deps.uid, maxBytes: maxFileBytes, access: 'content', decode: 'fatal' });
  if (!read.ok) return read;
  const found = read.value;
  if (found.state === 'link') return safetyRefusal(`${shownPath(name)} is a link`, LINK_REMEDY);
  if (found.state === 'opened' && found.text !== null) return ok(found.text);
  if (found.state === 'refused' && found.fault === 'size') return tooLarge(name);
  return badFile(name, 'the file changed or is not readable UTF-8');
};

const readCheckedText = async (
  deps: Deps, layout: Layout, file: RepairEntry, side: RepairSide,
): Promise<CliResult<string | null>> => {
  const inCommit = side === 'last-commit';
  const entry = inCommit ? file.head : file.disk;
  if (entry === null) return ok(null);
  const place = inCommit ? 'the last commit' : 'the work tree';
  if (!isFileMode(entry.mode) || entry.size === null) return badFile(file.path, `${place} does not hold a plain file`);
  if (entry.size > maxFileBytes) return tooLarge(file.path);
  const read = inCommit ? await stateBlobTextOf(deps, layout.stateDir, entry.id) : await diskTextOf(deps, layout, file.path);
  if (!read.ok) return read;
  const id = await stateBlobId(deps, layout.stateDir, read.value, false);
  if (!id.ok) return id;
  return id.value === entry.id ? read : badFile(file.path, `the text of ${place} changed or is not UTF-8`);
};

/** No copy starts until both versions and the staged entry of every path pass their checks. */
const loadRepairTexts = async (deps: Deps, layout: Layout, changed: readonly RepairEntry[]): Promise<CliResult<readonly RepairText[]>> => {
  const texts: RepairText[] = [];
  for (const file of changed) {
    const { path, head, disk, index } = file;
    if (!sameEntry(index, head) && !sameEntry(index, disk)) {
      return badFile(path, 'the staged entry differs from both the last commit and the work tree');
    }
    const after = await readCheckedText(deps, layout, file, 'last-commit');
    if (!after.ok) return after;
    const before = await readCheckedText(deps, layout, file, 'disk');
    if (!before.ok) return before;
    texts.push({ ...file, before: before.value, after: after.value });
  }
  return ok(texts);
};

/** The reader of the texts of the repair. It uses a text that is loaded already, and a path that the repair does not know has no text. */
const textReaderOf = (
  deps: Deps, layout: Layout, entries: readonly RepairEntry[], texts: readonly RepairText[],
): ReadRepairText => async (path, side) => {
  const loaded = texts.find((file) => file.path === path);
  if (loaded !== undefined) return ok(side === 'last-commit' ? loaded.after : loaded.before);
  const entry = entries.find((file) => file.path === path);
  return entry === undefined ? ok(null) : readCheckedText(deps, layout, entry, side);
};

export interface RepairUndo {
  readonly answers: LostAnswers;
  readonly restored: readonly string[];
  readonly removed: readonly string[];
  readonly left: readonly string[];
  readonly copies: readonly string[];
  readonly problem: string | null;
}

const saveFilesOf = (texts: readonly RepairText[]): SaveFile[] => texts.flatMap<SaveFile>(({ path, after, before, head, disk }) => {
  if (after === null) return before === null ? [] : [{ path, expected: before, remove: true }];
  const permissions = disk?.permissions ?? 0o644;
  const mode = head?.mode === '100755' ? permissions | 0o100 : permissions & ~0o111;
  return [{ path, expected: before, text: after, mode, modeOnEqualText: head?.mode !== disk?.mode }];
});

const indexLocked = () => failure(`The state index is locked (${dirs.state}/${GIT_ENTRY}/index.lock). ` +
  `Wait for Git to finish. If no Git process runs, remove that file. Then run "${commandText(commandLines.stateRepairUndo)}" again.`);

const requireIndexUnlocked = async (deps: Deps, layout: Layout): Promise<CliResult<void>> => {
  const lock = await deps.fs.lstat(join(layout.stateDir, GIT_ENTRY, 'index.lock'));
  if (!lock.ok) return lock;
  return lock.value === null ? ok(undefined) : indexLocked();
};

const indexOverlap = (index: StateEntries, path: string): boolean =>
  [...index.keys()].some((name) => name.startsWith(`${path}/`) || path.startsWith(`${name}/`));

const resetIndex = async (
  deps: Deps, layout: Layout, texts: readonly RepairText[], ready: StateRepoReady, checkLock: CheckLock,
): Promise<CliResult<void>> => {
  const held = await checkLock();
  if (!held.ok) return held;
  const head = await stateHeadOf(deps, layout.stateDir);
  if (!head.ok) return head;
  if (head.value !== ready.head) return failure('The last state commit changed before the index reset.');
  const unlocked = await requireIndexUnlocked(deps, layout);
  if (!unlocked.ok) return unlocked;
  const current = await readStateIndex(deps, layout.stateDir, texts.map(({ path }) => path));
  if (!current.ok) return current;
  const changes = new Map<string, IndexEntry | null>();
  for (const { path, index, head } of texts) {
    if (!sameEntry(current.value.get(path), index)) return badFile(path, 'the staged entry changed before the index reset');
    if (head !== null && indexOverlap(current.value, path)) return badFile(path, 'another staged path occupies this name');
    if (!sameEntry(index, head)) changes.set(path, head);
  }
  const reset = await changeStateIndex(deps, layout.stateDir, changes, ready.head);
  if (!reset.ok) return reset;
  return reset.value === 'locked' ? indexLocked() : ok(undefined);
};

const copyAndSave = async (
  deps: Deps, layout: Layout, texts: readonly RepairText[], ready: StateRepoReady, copies: string[], checkLock: CheckLock,
): Promise<CliResult<void>> => {
  if (texts.length === 0) return ok(undefined);
  const suffix = deps.randomHex(8);
  if (!suffix.ok) return suffix;
  for (const [slot, file] of texts.entries()) {
    if (file.before === null || file.before === file.after) continue;
    const held = await checkLock();
    if (!held.ok) return held;
    const plain = await requireNoLinks(deps, layout.home, [layout.backupsDir]);
    if (!plain.ok) return plain;
    const copied = await keepText(deps, layout.home, `${keptTexts.repair}-${suffix.value}-${slot + 1}-${file.path.replaceAll('/', '_')}`,
      file.before, commandLines.stateRepairUndo, true);
    if (!copied.ok) return copied;
    copies.push(relative(layout.home, copied.value));
  }
  if (copies.length > 0) {
    // Sync the parent too, so the backups folder itself stays if this run made it.
    for (const folder of [layout.backupsDir, layout.stateDir]) {
      const synced = await deps.fs.syncDirectory(folder);
      if (!synced.ok) return synced;
    }
  }
  const reset = await resetIndex(deps, layout, texts, ready, checkLock);
  if (!reset.ok) return reset;
  const saved = await saveState(deps, {
    stateDir: layout.stateDir, ready, files: saveFilesOf(texts), buildCommit: false,
    command: commandLines.stateRepairUndo, message: 'restore board files',
  }, checkLock);
  return saved.kind === 'saved' ? ok(undefined) : { ok: false, error: saved.error };
};

const finishUndo = async (
  deps: Deps, layout: Layout, survey: RepairSurvey, copies: readonly string[], done: CliResult<void>, answers: LostAnswers,
): Promise<RepairUndo> => {
  const { changed } = survey;
  const restored: string[] = [];
  const removed: string[] = [];
  const left: string[] = [];
  const head = await stateHeadOf(deps, layout.stateDir);
  const index = await readStateIndex(deps, layout.stateDir, changed.map(({ path }) => path));
  for (const file of changed) {
    const disk = await diskEntryOf(deps, layout, file.path);
    if (!head.ok || head.value !== survey.head || !index.ok || !disk.ok ||
      !sameEntry(file.head, index.value.get(file.path)) || !sameEntry(file.head, disk.value)) left.push(file.path);
    else (file.head === null ? removed : restored).push(file.path);
  }
  return { restored, removed, left, copies, answers, problem: done.ok ? null : done.error.message };
};

export const undoRepair = async (deps: Deps, layout: Layout, findLost: FindLostAnswers): Promise<CliResult<RepairUndo>> => {
  const plain = await checkFolders(deps, layout);
  if (!plain.ok) return plain;
  return withStateLock(deps, layout, async (held) => {
    const survey = await surveyRepair(deps, layout);
    if (!survey.ok) return survey;
    const { changed, head } = survey.value;
    const paths = changed.map(({ path }) => path);
    const ready = await requireStateRepoReady(deps, layout.stateDir, [...new Set([...repairPaths.fixed, ...paths])], commandLines.stateRepairUndo, { repair: true });
    if (!ready.ok) return ready;
    if (ready.value.head !== head) return failure('The last state commit changed before the repair.');
    for (const path of repairPaths.required) {
      if (!ready.value.oldEntries.has(path)) return failure(`the last commit does not hold ${path}`);
    }
    for (const { path, head: entry } of changed) {
      if (entry !== null && indexOverlap(survey.value.index, path)) return badFile(path, 'another staged path occupies this name');
    }
    const texts = await loadRepairTexts(deps, layout, changed);
    if (!texts.ok) return texts;
    const answers = await findLost(textReaderOf(deps, layout, survey.value.entries, texts.value));
    if (texts.value.length > 0) {
      const unlocked = await requireIndexUnlocked(deps, layout);
      if (!unlocked.ok) return unlocked;
    }
    const copies: string[] = [];
    const done = await copyAndSave(deps, layout, texts.value, ready.value, copies, held);
    const result = await finishUndo(deps, layout, survey.value, copies, done, answers);
    if (copiedAndRestored(result) && (await held()).ok) {
      const plain = await requireNoLinks(deps, layout.home, [layout.backupsDir]);
      if (plain.ok) {
        const problems = await pruneKeptTexts(deps, layout.home, copies, () => workerSettingsBackupsOf(deps, layout.home));
        for (const warning of problems) deps.warn(warning);
      }
    }
    return ok(result);
  }, commandLines.stateRepairUndo);
};

const copiedAndRestored = (result: RepairUndo): boolean => result.copies.length > 0 && result.left.length === 0 && result.problem === null;
