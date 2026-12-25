import { dirname, join, relative } from 'node:path';
import { fileOfTarget, inspectBlocks, renamedFromOf } from '../blocks/status.js';
import { appendBlocks, checkBlockFileSize, insertBlocksBefore, parseBlocks, renderBlock, replaceBlock, sha256Hex, type ParsedBlock } from '../blocks/managed.js';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { GIT_ENTRY, initRootRepo } from '../core/git.js';
import { isSameOrInside } from '../core/paths.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { inspectParsed, isRecord, requireValid } from '../migrate/inspect.js';
import { isTextMigration, runMigrations, runTextMigrations, type TextMigration } from '../migrate/runner.js';
import {
  blockMergeActions,
  commands,
  commandText,
  dirs,
  files,
  maxFileBytes,
  privateFile,
  program,
  rootRepo,
  setupBlockNames,
  stateKeys,
  stateSaveWords,
  type CommandText,
} from '../names.js';
import { sharedRootPaths } from '../state/files.js';
import { keepText, STAMP_PATTERN, timestampOf } from '../state/kept-texts.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { planFile, type BlockPlan, type FilePlan, type LocalPlan, type MovePlan } from './plan.js';
import { fileOfRetired, isEditedRetired, withoutRetiredBlocks, type RetiredBlock } from './retired-blocks.js';
import type { StateFileSpec, UpgradeFile, UpgradeSpec } from './spec.js';

/** Report only mismatches proved by the current marker and block reads. */
export const blockVersionMismatches = async (
  deps: Deps, layout: Layout, spec: UpgradeSpec, changes: readonly BlockPlan[],
): Promise<readonly string[]> => {
  const marker = await planFile(deps, layout.nodeJson, spec.state);
  const raw = marker.ok ? marker.value.raw : null;
  const versions = isRecord(raw) ? raw[stateKeys.blocks] : null;
  if (!isRecord(versions)) return [];
  const notes: string[] = [];
  const renames = changes.flatMap(({ template, status }) => {
    const from = renamedFromOf(status);
    return from === undefined ? [] : [{ from, to: template.name }];
  });
  for (const status of await inspectBlocks(deps, layout.home, changes.map(({ template }) => template), { moves: [], renames })) {
    if (status.kind !== 'intact' && status.kind !== 'edited') continue;
    const { block, template } = status;
    const prior = changes.find(({ template: planned }) => planned.name === template.name);
    const name = typeof versions[template.name] === 'number' ? template.name : prior && renamedFromOf(prior.status);
    const version = name === undefined ? undefined : versions[name];
    if (typeof version === 'number' && (version !== block.version || name !== block.name)) {
      const recorded = name === block.name ? `version ${version}` : `${name} at version ${version}`;
      notes.push(`Block ${block.name} has version ${block.version}, but ${relative(layout.home, layout.nodeJson)} records ${recorded}.`);
    }
  }
  return notes;
};

export interface Written {
  readonly path: string;
  readonly text: string | null;
  readonly mode?: number;
  /** The text before the change, or null when the file did not exist. */
  readonly previous: string | null;
}

/** A rollback must not replace an edit that came after our write, or remove a new file in its place. */
const restoreEntry = async (deps: Deps, home: string, entry: Written): Promise<CliResult<'restored' | 'changed'>> => {
  const { path, text, previous } = entry;
  const plain = await requireNoLinks(deps, home, [path]);
  if (!plain.ok) return plain;
  if (text === null) {
    if (previous === null) return ok('restored');
    const created = await deps.fs.writeTextExclusive(path, previous, entry.mode ?? 0o644);
    return created.ok ? ok(created.value ? 'restored' : 'changed') : created;
  }
  const current = await readIfFile(deps, path, Math.max(maxFileBytes, Buffer.byteLength(text)));
  if (!current.ok) return current;
  if (current.value !== text) return ok('changed');
  const restored = await (previous === null ? deps.fs.removeFile(path) : deps.fs.writeTextAtomic(path, previous, home));
  return restored.ok ? ok('restored') : restored;
};

const keptEdit = (home: string, path: string): string => `${relative(home, path)} changed after the write. Your edit stays`;

export const restoreFile = async (deps: Deps, home: string, entry: Written): Promise<CliResult<void>> => {
  const result = await restoreEntry(deps, home, entry);
  if (!result.ok) return result;
  return result.value === 'changed'
    ? failure(`${relative(home, entry.path)} changed after the write. Check the file before you restore it`)
    : ok(undefined);
};

/** The paths of `paths` that are in the state repo, relative to it, each one once. */
export const inStateRepo = (layout: Layout, paths: readonly string[]): readonly string[] => [
  ...new Set(paths.filter((path) => isSameOrInside(layout.stateDir, path) && !isSameOrInside(layout.mergeDir, path))
    .map((path) => relative(layout.stateDir, path))),
];

const readIfFile = async (deps: Deps, path: string, maxBytes = maxFileBytes): Promise<CliResult<string | null>> => {
  const kind = await deps.fs.stat(path);
  if (!kind.ok) return kind;
  return kind.value === 'file' ? deps.fs.readTextLimited(path, maxBytes, 'fatal') : ok(null);
};

/** The marker and body must still match the plan. A block that the run adds must still be absent. */
const matchesPlan = (blocks: readonly ParsedBlock[], plan: BlockPlan): boolean => {
  const oldName = renamedFromOf(plan.status);
  const matches = blocks.filter(({ name }) => name === plan.template.name || name === oldName);
  if (plan.action === 'add') return matches.length === 0;
  const [found] = matches;
  const { status } = plan;
  if (matches.length !== 1 || found === undefined || (status.kind !== 'intact' && status.kind !== 'edited')) return false;
  const { block } = status;
  return found.name === block.name && found.version === block.version && found.sha === block.sha && found.body === block.body;
};

export const changedDuringRun = (path: string, command: CommandText): CliResult<never> =>
  failure(`${path} changed during the run`,
    `${path.startsWith(`${dirs.state}/`) ? `${stateSaveWords.checkFiles}. ` : ''}Run "${commandText(command)}" again.`);

/** The new text of a file that holds managed blocks. A block that the run adds goes before the setup block of the file. */
const editBlockFile = async (
  text: string, changes: readonly BlockPlan[], path: string, command: CommandText, remerge?: Remerge,
): Promise<CliResult<string>> => {
  const parsed = parseBlocks(text);
  if (!parsed.ok || changes.some((plan) => !matchesPlan(parsed.value, plan))) return changedDuringRun(path, command);
  const rendered = new Map<string, string>();
  for (const change of changes) {
    const { template } = change;
    let merged = change.merged;
    if (change.action === blockMergeActions.merge && remerge !== undefined) {
      const block = parsed.value.find(({ name }) => name === (renamedFromOf(change.status) ?? template.name));
      if (block === undefined) return changedDuringRun(path, command);
      merged = await remerge(change, block);
      if (merged === undefined || merged !== change.merged) return changedDuringRun(path, command);
    }
    const block = merged === undefined ? renderBlock(template) : renderBlock({ ...template, body: merged }, sha256Hex(template.body));
    if (!block.ok) return block;
    rendered.set(change.template.name, block.value);
  }

  // A block is found by its name in the file: the name of the template, or the old name when the block gets a new one.
  const changeOf = (block: ParsedBlock): BlockPlan | undefined =>
    changes.find(
      (change) =>
        change.action !== 'add' && (change.template.name === block.name || renamedFromOf(change.status) === block.name),
    );
  const replaced = parsed.value
    .filter((block) => changeOf(block) !== undefined)
    .sort((left, right) => right.start - left.start)
    .reduce(
      (current, block) => replaceBlock(current, block, rendered.get(changeOf(block)?.template.name ?? '') ?? ''),
      text,
    );

  const added = changes.filter((change) => change.action === 'add');
  const renderedOf = (plans: readonly BlockPlan[]): string[] => plans.map((plan) => rendered.get(plan.template.name) ?? '');
  const isSetup = (plan: BlockPlan): boolean => setupBlockNames.includes(plan.template.name);
  const addedRoleBlocks = renderedOf(added.filter((plan) => !isSetup(plan)));
  const addedSetupBlocks = renderedOf(added.filter(isSetup));
  if (added.length === 0) return ok(replaced);

  // A block that is new goes before the setup block, which holds the text of the owner and comes last. A file with no setup
  // block gets the new blocks at its end, and a setup block that this run adds comes after them.
  const after = parseBlocks(replaced);
  if (!after.ok) return after;
  const setupBlock = after.value.find((block) => setupBlockNames.includes(block.name));
  const inserted =
    setupBlock !== undefined && addedRoleBlocks.length > 0 ? insertBlocksBefore(replaced, setupBlock, addedRoleBlocks) : replaced;
  const appended = [...(setupBlock === undefined ? addedRoleBlocks : []), ...addedSetupBlocks];
  return ok(appended.length === 0 ? inserted : appendBlocks(inserted, appended));
};

type FileVersions = readonly { readonly name: string; readonly version: number }[];

/**
 * The migrated state and the versions of changed blocks and template files.
 * A block that gets a new name leaves its old name. The state does not keep the name of a retired block.
 */
export const nextStateRaw = (
  migrated: unknown, changes: readonly BlockPlan[], files: FileVersions = [], retired: readonly RetiredBlock[] = [],
): CliResult<unknown> => {
  if (changes.length === 0 && files.length === 0 && retired.length === 0) return ok(migrated);
  if (!isRecord(migrated)) return failure(`${stateKeys.blocks}: the migrated state is not a mapping`);
  const current = migrated[stateKeys.blocks];
  const versions = Object.fromEntries([...changes.map(({ template }) => template), ...files].map(({ name, version }) => [name, version]));
  const oldNames = new Set([...changes.flatMap((change) => renamedFromOf(change.status) ?? []), ...retired.map(({ name }) => name)]);
  const kept = Object.entries(isRecord(current) ? current : {}).filter(([name]) => !oldNames.has(name));
  return ok({ ...migrated, [stateKeys.blocks]: { ...Object.fromEntries(kept), ...versions } });
};

/** The name of a backup folder: a timestamp. Any other name in the backups folder is not ours. */
const BACKUP_NAME = new RegExp(`^${STAMP_PATTERN}$`);
export const BACKUPS_KEPT = 5;

const copyIntoBackup = async (deps: Deps, layout: Layout, target: string, skipBases: readonly string[]): Promise<CliResult<void>> => {
  const copies: readonly (readonly [string, string, readonly string[]])[] = [
    [layout.configFile, join(target, files.config), []],
    [layout.localConfigFile, join(target, files.localConfig), []],
    [layout.gitignoreFile, join(target, files.gitignore), []],
    // The file of the old layout, which a move can take to the coordinator folder.
    [join(layout.home, files.claudeMd), join(target, files.claudeMd), []],
    [layout.claudeMd, join(target, dirs.coordinator, files.claudeMd), []],
    [layout.stateDir, join(target, dirs.state), [layout.backupsDir, layout.runtimeDir, layout.locksDir, ...skipBases]],
  ];
  for (const [from, to, skip] of copies) {
    const kind = await deps.fs.stat(from);
    if (!kind.ok) return kind;
    if (kind.value === null) continue;
    const folder = await deps.fs.mkdir(dirname(to));
    if (!folder.ok) return folder;
    const copied = await deps.fs.copyTree(from, to, skip);
    if (!copied.ok) return copied;
  }
  return ok(undefined);
};

/**
 * Copy the files that upgrade can change, including both template files. Refuse links in the copied state tree.
 * If a copy fails, the folder that this run made is removed, so that no part-copied backup stays.
 */
export const backup = async (deps: Deps, home: string, skipBases: readonly string[] = []): Promise<CliResult<string>> => {
  const layout = layoutOf(home);
  const target = join(layout.backupsDir, timestampOf(deps));
  const exists = await deps.fs.stat(target);
  if (!exists.ok) return exists;
  if (exists.value !== null) return failure(`the backup folder ${relative(home, target)} exists already`);
  const made = await deps.fs.mkdir(target, privateFile.folderMode);
  if (!made.ok) return made;

  const copied = await copyIntoBackup(deps, layout, target, skipBases);
  if (copied.ok) return ok(target);
  const removed = await deps.fs.remove(target);
  if (removed.ok) return copied;
  return failure(
    `${copied.error.message}. The part-copied backup folder ${relative(home, target)} stays: ${removed.error.message}`,
  );
};

/**
 * Remove the oldest backups, so that at most `BACKUPS_KEPT` stay and the current one is one of them.
 * Folders with another name stay. Returns the messages of the failures.
 */
export const pruneBackups = async (deps: Deps, home: string, current: string): Promise<readonly string[]> => {
  const { backupsDir } = layoutOf(home);
  const names = await deps.fs.list(backupsDir);
  if (!names.ok) return [names.error.message];
  const older = names.value.filter((name) => BACKUP_NAME.test(name) && join(backupsDir, name) !== current);
  const problems: string[] = [];
  for (const name of older.slice(0, Math.max(0, older.length - (BACKUPS_KEPT - 1)))) {
    const removed = await deps.fs.remove(join(backupsDir, name));
    if (!removed.ok) problems.push(removed.error.message);
  }
  return problems;
};

/** The newest backup folder, or null when there is none. */
export const newestBackup = async (deps: Deps, home: string): Promise<string | null> => {
  const { backupsDir } = layoutOf(home);
  const names = await deps.fs.list(backupsDir);
  const newest = names.ok ? names.value.filter((name) => BACKUP_NAME.test(name)).sort().at(-1) : undefined;
  return newest === undefined ? null : join(backupsDir, newest);
};

/** The backup file of one block: the name that the file held for the block, and the path relative to the home. */
export interface BlockBackup {
  readonly block: string;
  readonly path: string;
}

/**
 * Keep the old text of each edited block that the upgrade replaces or removes, one new file for each block in the backups folder,
 * before anything is written (`keepText`). The text is the body, as it was in the block.
 */
export const backupBlocks = async (
  deps: Deps,
  home: string,
  plans: readonly BlockPlan[],
  command: CommandText = commands.upgrade,
  retired: readonly RetiredBlock[] = [],
): Promise<CliResult<readonly BlockBackup[]>> => {
  const edited = [
    ...plans.flatMap(({ action, status, template }) =>
      (action === 'replace' || action === blockMergeActions.merge) && status.kind === 'edited'
        ? [{ block: renamedFromOf(status) ?? template.name, body: status.block.body }] : []),
    ...retired.flatMap((plan) => plan.block !== null && isEditedRetired(plan) ? [{ block: plan.name, body: plan.block.body }] : []),
  ];
  const saved: BlockBackup[] = [];
  for (const { block, body } of edited) {
    const path = await keepText(deps, home, `block-${block}.md`, `${body}\n`, command);
    if (!path.ok) return path;
    saved.push({ block, path: relative(home, path.value) });
  }
  return ok(saved);
};

/** A move that was done. The paths are absolute. */
export interface Moved {
  readonly from: string;
  readonly to: string;
  /** The folder that the move made for its target, or null when the folder was there. */
  readonly madeDir: string | null;
  /** The move failed after it made the parent folder. */
  readonly parentOnly?: true;
}

/** Both a move and its undo require a free destination. Rename alone can replace a later owner file. */
export const moveToFreePath = async (deps: Deps, from: string, to: string, command: CommandText): Promise<CliResult<void>> => {
  const target = await deps.fs.lstat(to);
  if (!target.ok) return target;
  if (target.value !== null) return changedDuringRun(to, command);
  return deps.fs.rename(from, to);
};

/** Move the files and the folders. Each move goes to `moved` as soon as it is done. */
export const applyMoves = async (deps: Deps, moves: readonly MovePlan[], moved: Moved[], command: CommandText = commands.upgrade,
  check?: CheckLock,
): Promise<CliResult<void>> => {
  for (const move of moves) {
    const held = await check?.();
    if (held?.ok === false) return held;
    const parent = dirname(move.toPath);
    const parentKind = await deps.fs.stat(parent);
    if (!parentKind.ok) return parentKind;
    const made = await deps.fs.mkdir(parent);
    if (!made.ok) return made;
    const madeDir = parentKind.value === null ? parent : null;
    const result = await moveToFreePath(deps, move.fromPath, move.toPath, command);
    if (!result.ok) {
      if (madeDir !== null) {
        const allowed = await check?.();
        if (allowed?.ok === false || !(await deps.fs.removeEmptyDir(madeDir)).ok) {
          moved.push({ from: move.fromPath, to: move.toPath, madeDir, parentOnly: true });
        }
      }
      return result;
    }
    moved.push({ from: move.fromPath, to: move.toPath, madeDir });
  }
  return ok(undefined);
};

/**
 * Put the old state back, newest change first: the old texts, then the moves back, then the folders that a move made.
 * Every file is inside the node home `home`. Base writes precede the coordinator write in the journal.
 */
export const restoreWithOutcome = async (
  deps: Deps,
  home: string,
  written: readonly Written[],
  moved: readonly Moved[] = [],
  command: CommandText = commands.upgrade,
  check?: CheckLock,
): Promise<{ readonly problems: readonly string[]; readonly restored: readonly string[] }> => {
  const layout = layoutOf(home);
  const problems: string[] = [];
  const kept = new Set<string>();
  const restored: string[] = [];
  for (const entry of [...written].reverse()) {
    // The coordinator file that stays can name the new bases.
    if (kept.has(layout.claudeMd) && isSameOrInside(layout.mergeBasesDir, entry.path)) continue;
    const allowed = await check?.();
    if (allowed?.ok === false) return { problems, restored };
    const result = await restoreEntry(deps, home, entry);
    if (!result.ok) {
      kept.add(entry.path);
      problems.push(result.error.message);
    } else if (result.value === 'changed') {
      kept.add(entry.path);
      problems.push(keptEdit(home, entry.path));
    } else {
      restored.push(entry.path);
    }
  }
  const madeDirs = new Set<string>();
  for (const move of [...moved].reverse()) {
    if (move.parentOnly) {
      if (move.madeDir !== null) madeDirs.add(move.madeDir);
      continue;
    }
    if (kept.has(move.to)) continue;
    const allowed = await check?.();
    if (allowed?.ok === false) return { problems, restored };
    const plain = await requireNoLinks(deps, home, [move.from, move.to]);
    const back = plain.ok ? await moveToFreePath(deps, move.to, move.from, command) : plain;
    if (!back.ok) {
      problems.push(`Cannot move ${relative(home, move.to)} back to ${relative(home, move.from)}: ${back.error.message}`);
      continue;
    }
    restored.push(move.from, move.to);
    if (move.madeDir !== null) madeDirs.add(move.madeDir);
  }
  for (const folder of madeDirs) {
    const allowed = await check?.();
    if (allowed?.ok === false) return { problems, restored };
    const plain = await requireNoLinks(deps, home, [folder]);
    const removed = plain.ok ? await deps.fs.removeEmptyDir(folder) : plain;
    if (removed.ok) restored.push(folder);
    else problems.push(removed.error.message);
  }
  return { problems, restored };
};

export interface NewFile {
  readonly path: string;
  readonly text: string;
  /** The mode of a file that the write makes. Else the file keeps the mode of the file it replaces. */
  readonly mode?: number;
  /** Require this full text before a write, or null when the file must be absent. */
  readonly expected?: string | null;
  /** Apply the given mode if the checked text is already equal. */
  readonly modeOnEqualText?: boolean;
}

/**
 * Write the files whose text changes. Each file is inside the node home `home`. Record only successful atomic writes.
 * Refuse a link or any other non-file before a write. The undo can remove a file this run made.
 * `command` is the command that the person runs again after the stop.
 */
export const writeAll = async (
  deps: Deps,
  home: string,
  newFiles: readonly NewFile[],
  written: Written[],
  command: CommandText,
  checkLock?: CheckLock,
): Promise<CliResult<void>> => {
  for (const file of newFiles) {
    const held = await checkLock?.();
    if (held?.ok === false) return held;
    const entry = await deps.fs.lstat(file.path);
    if (!entry.ok) return entry;
    if (entry.value !== null && entry.value !== 'file') {
      return failure(
        `${relative(home, file.path)} is not a plain file, so ${program} does not write it. ` +
          `Move it away, then run "${commandText(command)}" again`,
      );
    }
    const plain = await requireNoLinks(deps, home, [file.path]);
    if (!plain.ok) return plain;
    if (file.expected === null && entry.value !== null) return changedDuringRun(relative(home, file.path), command);
    const previous = await readIfFile(deps, file.path);
    if (!previous.ok) return previous;
    if (file.expected !== undefined && previous.value !== file.expected) return changedDuringRun(relative(home, file.path), command);
    if (previous.value === file.text) {
      if (file.modeOnEqualText === true && file.mode !== undefined) {
        const held = await checkLock?.();
        if (held?.ok === false) return held;
        const mode = await deps.fs.chmod(file.path, file.mode);
        if (!mode.ok) return mode;
      }
      continue;
    }
    if (previous.value === null) {
      const folder = await deps.fs.mkdir(dirname(file.path));
      if (!folder.ok) return folder;
      const held = await checkLock?.();
      if (held?.ok === false) return held;
      const current = await readSaveText(deps, home, file.path);
      if (!current.ok) return current;
      if (current.value !== null) return changedDuringRun(relative(home, file.path), command);
    }
    const result = await deps.fs.writeTextAtomic(file.path, file.text, home, file.mode);
    if (!result.ok) return result;
    written.push({ path: file.path, text: file.text, previous: previous.value });
  }
  return ok(undefined);
};

/** Read a plain file without accepting a link, a directory, or invalid UTF-8 as an absent file. */
export const readSaveText = async (deps: Deps, home: string, path: string): Promise<CliResult<string | null>> => {
  const plain = await requireNoLinks(deps, home, [path]);
  if (!plain.ok) return plain;
  const kind = await deps.fs.lstat(path);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok(null);
  if (kind.value !== 'file') return failure(`${relative(home, path)} is not a plain file`);
  return deps.fs.readTextLimited(path, maxFileBytes, 'fatal');
};

/** Remove a file that still has the expected text. With null, the file must be gone already. */
export const removeComparedFile = async (
  deps: Deps, home: string, path: string, expected: string | null, written: Written[], command: CommandText, checkLock: CheckLock,
): Promise<CliResult<void>> => {
  const held = await checkLock();
  if (!held.ok) return held;
  const info = await deps.fs.lstatInfo(path);
  if (!info.ok) return info;
  const current = await readSaveText(deps, home, path);
  if (!current.ok) return current;
  if (current.value !== expected) return changedDuringRun(relative(home, path), command);
  if (expected === null) return ok(undefined);
  if (info.value?.kind !== 'file') return changedDuringRun(relative(home, path), command);
  const removed = await deps.fs.removeFile(path);
  if (removed.ok) written.push({ path, text: null, previous: expected, mode: info.value.mode });
  return removed;
};

/** The root repo that the run made: the paths of its first commit, and whether git made the commit. */
export interface MadeRootRepo {
  readonly paths: readonly string[];
  readonly committed: boolean;
}

/**
 * Make the root a git repo, with a first commit of the shared paths. The share list ignores every other path. A root from
 * before the setup folder has no `setup/`, and the run writes none, so the commit holds the shared paths that exist.
 * `initRootRepo` refuses a root that holds a git entry. When a step fails after `git init` made the repo, the part-made
 * repo is removed, so a failure leaves no repo behind. A git entry that was there before the call is never removed.
 */
export const makeRootRepo = async (deps: Deps, home: string, check?: CheckLock): Promise<CliResult<MadeRootRepo>> => {
  const gitPath = join(home, GIT_ENTRY);
  const before = await deps.fs.lstat(gitPath);
  if (!before.ok) return before;
  const present: string[] = [];
  for (const path of sharedRootPaths) {
    const kind = await deps.fs.lstat(join(home, path));
    if (!kind.ok) return kind;
    if (kind.value !== null) present.push(path);
  }
  const made = await initRootRepo(deps, home, { paths: present, message: rootRepo.commitMessage, branch: rootRepo.branch });
  if (made.ok) return ok({ paths: present, committed: made.value.committed });
  if (before.value !== null) return made;
  const held = await check?.();
  if (held?.ok === false) return failure(`${made.error.message}. ${GIT_ENTRY} in ${home} stays.`);
  const removed = await deps.fs.remove(gitPath);
  return removed.ok
    ? made
    : failure(`${made.error.message}. ${removed.error.message}`, `Remove ${GIT_ENTRY} in ${home}, then run "${commandText(commands.upgrade)}" again.`);
};

/** Compose one block file from the same snapshot that the caller checked. */
export const blockFileText = async (
  original: string | null, changes: readonly BlockPlan[], path: string, label: string, command: CommandText, remerge?: Remerge,
): Promise<CliResult<NewFile>> => {
  const edited = await editBlockFile(original ?? '', changes, label, command, remerge);
  if (!edited.ok) return edited;
  const size = checkBlockFileSize(label, edited.value);
  return size.ok ? ok({ path, text: edited.value, expected: original }) : size;
};

type Remerge = (plan: BlockPlan, block: ParsedBlock) => Promise<string | undefined>;

export const blockFileTexts = async (
  deps: Deps,
  home: string,
  changes: readonly BlockPlan[],
  moves: readonly MovePlan[] = [],
  command: CommandText = commands.upgrade,
  remerge?: Remerge,
  retired: readonly RetiredBlock[] = [],
): Promise<CliResult<readonly NewFile[]>> => {
  const layout = layoutOf(home);
  const paths = [...new Set([
    ...retired.flatMap(({ name, block }) => (block === null ? [] : [fileOfRetired(layout, name)])),
    ...changes.map((change) => fileOfTarget(layout, change.template.target)),
  ])];
  const result: NewFile[] = [];
  for (const path of paths) {
    const source = moves.find((move) => move.toPath === path)?.fromPath ?? path;
    const text = await readIfFile(deps, source);
    if (!text.ok) return text;
    const kept = withoutRetiredBlocks(text.value ?? '', retired.filter(({ name }) => fileOfRetired(layout, name) === path));
    if (kept === null) return changedDuringRun(relative(home, path), command);
    const edited = await blockFileText(kept,
      changes.filter((change) => fileOfTarget(layout, change.template.target) === path),
      path, relative(home, path), command, remerge);
    if (!edited.ok) return edited;
    result.push({ ...edited.value, expected: text.value });
  }
  return ok(result);
};

export const stateFileText = (
  state: FilePlan, upgrade: StateFileSpec, changes: readonly BlockPlan[], files: FileVersions = [], retired: readonly RetiredBlock[] = [],
): CliResult<string | null> => {
  if (state.kind === 'current' && changes.length === 0 && files.length === 0 && retired.length === 0) return ok(null);
  const migrated = state.kind === 'migrate' ? runMigrations(state.raw, state.steps) : ok(state.raw);
  if (!migrated.ok) return failure(`${upgrade.state.spec.file}: ${migrated.error.message}`);
  const next = nextStateRaw(migrated.value, changes, files, retired);
  if (!next.ok) return next;
  const text = upgrade.state.finish(next.value);
  return text.ok ? ok(text.value) : failure(`${upgrade.state.spec.file}: ${text.error.message}`);
};

/** The text, when it parses and holds a valid value of the current schema. */
const checkedText = (text: string, file: UpgradeFile): CliResult<string> => {
  const raw = file.parse(text);
  if (!raw.ok) return failure(`${file.spec.file} does not parse: ${raw.error}`);
  const checked = requireValid(inspectParsed(raw.value, file.spec), file.spec.file);
  return checked.ok ? ok(text) : checked;
};

/** The text path of a file: the text steps edit the text, and the new text is checked. */
const editedText = (text: string, steps: readonly TextMigration[], file: UpgradeFile): CliResult<string> => {
  const label = file.spec.file;
  const migrated = runTextMigrations(text, steps);
  return migrated.ok ? checkedText(migrated.value, file) : failure(`${label}: ${migrated.error.message}`);
};

type ConfigTextPath = 'text' | 'value';

/**
 * The new config text and the path that produced it. The text path keeps comments and key order.
 */
interface ConfigFileText {
  readonly text: string;
  readonly path: ConfigTextPath;
}

const taggedText = (result: CliResult<string>, path: ConfigTextPath): CliResult<ConfigFileText> =>
  result.ok ? ok({ text: result.value, path }) : result;

export const configFileText = async (
  deps: Deps,
  path: string,
  config: FilePlan,
  upgrade: UpgradeSpec,
): Promise<CliResult<ConfigFileText | null>> => {
  if (config.kind === 'current') return ok(null);
  const file = upgrade.config;
  const label = file.spec.file;

  const textSteps = config.steps.filter(isTextMigration);
  if (textSteps.length < config.steps.length) {
    const migrated = runMigrations(config.raw, config.steps);
    if (!migrated.ok) return failure(`${label}: ${migrated.error.message}`);
    const text = file.finish(migrated.value);
    return text.ok ? ok({ text: text.value, path: 'value' }) : failure(`${label}: ${text.error.message}`);
  }

  const original = await readIfFile(deps, path);
  if (!original.ok) return original;
  if (original.value === null) return failure(`${label} not found`);
  return taggedText(editedText(original.value, textSteps, file), 'text');
};

/**
 * The new text of the local file, or null when the file stays. A root of schema 1 gets the local keys of its migrated
 * config. The local file never gets a text that holds a key of the shared file: the parser of the local file refuses it.
 * When every step can work on the text, the steps edit the text that the plan read after
 * the checks of the private file, so that a comment of the owner stays. Else the file is written from its migrated value.
 */
export const localFileText = (config: FilePlan, local: LocalPlan, upgrade: UpgradeSpec): CliResult<ConfigFileText | null> => {
  const file = upgrade.local;
  const label = file.spec.file;
  switch (local.kind) {
    case 'current':
      return ok(null);
    case 'create': {
      if (config.kind !== 'migrate') return failure(`${label}: the shared file has no migration, so no local file is made`);
      const migrated = runMigrations(config.raw, config.steps);
      if (!migrated.ok) return failure(`${upgrade.config.spec.file}: ${migrated.error.message}`);
      const text = file.finish(upgrade.localPartOf(migrated.value));
      return text.ok ? ok({ text: text.value, path: 'value' }) : failure(`${label}: ${text.error.message}`);
    }
    case 'migrate': {
      const textSteps = local.steps.filter(isTextMigration);
      if (local.text !== null && textSteps.length === local.steps.length) {
        return taggedText(editedText(local.text, textSteps, file), 'text');
      }
      const migrated = runMigrations(local.raw, local.steps);
      if (!migrated.ok) return failure(`${label}: ${migrated.error.message}`);
      const text = file.finish(migrated.value);
      return text.ok ? ok({ text: text.value, path: 'value' }) : failure(`${label}: ${text.error.message}`);
    }
    default: {
      const unreachable: never = local;
      return unreachable;
    }
  }
};
