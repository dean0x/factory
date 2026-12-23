import { dirname, join, relative } from 'node:path';
import { asSentence, failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import {
  advanceStateHead, buildStateCommit, changeStateIndex, GIT_ENTRY, lockFileIn, readStateIndex, sameEntry, stateBlobId, stateEntriesForCommit,
  stateHeadOf, type IndexEntry, type StateEntries, type StateRepoReady, type TreeEntry,
} from '../core/git.js';
import { ok } from '../core/result.js';
import { namedItems, requireNoLinks, shownPath } from '../core/root-paths.js';
import { noLock, type CheckLock } from '../core/safe-write.js';
import { shellWord } from '../core/shell-word.js';
import { guardOn } from '../guards/effective.js';
import { commandText, commands, dirs, files, guardIds, maxFileBytes, stateSaveWords, type CommandText } from '../names.js';
import { applyMoves, readSaveText, removeComparedFile, restoreWithOutcome, writeAll, type Moved, type Written } from '../upgrade/apply.js';
import { BOARD_RESTORE_COMMAND, boardOfEntry } from './head-board.js';
import { lostItemIds } from './item-ids.js';

const BOARD = files.board;

const SIZE_REMEDY = `Move old text out of the file. "${commandText(commands.doctor)}" shows how full the board files are.`;

/**
 * Every new text is within `maxFileBytes`, counted in bytes: the reader refuses a larger file, so a write must never make one. A file
 * that the change removes has no text.
 */
export const requireWithinCap = (updates: ReadonlyMap<string, string | null>): CliResult<void> => {
  for (const [path, text] of updates) {
    if (text !== null && Buffer.byteLength(text, 'utf8') > maxFileBytes) {
      return failure(`cannot commit ${path}: the new text is larger than ${maxFileBytes} bytes`, SIZE_REMEDY);
    }
  }
  return ok(undefined);
};

/**
 * No item id of the board at the last commit may be missing from the new board text. A closed item keeps its id. A board that can
 * not be read, on either side, stops the change: the check fails closed. The remedy for a board at the last commit that can not be
 * read is a normal commit of a repair: the delete guard accepts a repair that keeps every item id of the last board that it can read.
 */
const lostIdsCheck = async (
  deps: Deps,
  stateDir: string,
  oldBoard: TreeEntry | null,
  newBoard: string | null,
  command: CommandText,
): Promise<CliResult<void>> => {
  const head = await boardOfEntry(deps, stateDir, oldBoard);
  if (!head.ok) return head;
  const again = `then run "${commandText(command)}" again.`;
  const repair = `Repair ${BOARD}, or restore it from an older commit with "${BOARD_RESTORE_COMMAND}", commit it, ${again}`;
  if (head.value.kind === 'unreadable') {
    return failure(`cannot read ${BOARD} of the last commit: ${head.value.reason}`, repair);
  }
  const lost = lostItemIds(head.value.kind === 'text' ? head.value.text : null, newBoard);
  if (!lost.ok) {
    return lost.error.side === 'before'
      ? failure(`cannot read ${BOARD} of the last commit: ${lost.error.reason}`, repair)
      : failure(`cannot commit ${BOARD}: ${lost.error.reason}`, `Fix the change, ${again}`);
  }
  if (lost.value.length === 0) return ok(undefined);
  const many = lost.value.length > 1;
  return safetyRefusal(
    `this change removes ${many ? 'the item ids' : 'the item id'} ${namedItems(lost.value.map(shownPath))} from ${BOARD}`,
    `Mark ${many ? 'the items' : 'the item'} closed, never remove ${many ? 'them' : 'it'}, ${again}`,
  );
};

export type SaveFile = { readonly path: string; readonly expected: string | null } & (
  | { readonly text: string; readonly mode?: number }
  | { readonly remove: true; readonly expected: string }
);

export interface SaveInput {
  readonly stateDir: string;
  readonly ready: StateRepoReady;
  readonly files: readonly SaveFile[];
  readonly moves?: readonly { readonly from: string; readonly to: string }[];
  readonly message: string;
  readonly command: CommandText;
  /** The marker can be repaired on disk without a Git identity. */
  readonly buildCommit?: false;
  /** The command has more work after the save and stops if it fails. So it must run again after a commit of the files. */
  readonly stopsCommand?: boolean;
}

export interface PreparedSave extends SaveInput {
  readonly commit: string | null;
  readonly entries: StateEntries;
}

/** Make the whole commit from the checked texts, without a change to any state file. */
export const prepareSave = async (deps: Deps, input: SaveInput, checkLock: CheckLock = noLock): Promise<CliResult<PreparedSave>> => {
  const { stateDir, ready, files, moves = [], message, command } = input;
  const checked = new Set(ready.paths);
  const entries = new Map<string, IndexEntry | null>();
  const texts = new Map<string, string | null>();
  const badPath = (path: string) => failure(`cannot save ${shownPath(path)}: it is not a checked plain path`);
  for (const { from, to } of moves) {
    if (!checked.has(from) || !checked.has(to)) return badPath(checked.has(from) ? to : from);
    for (const [path, entry] of ready.oldEntries) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      const dest = `${to}${path.slice(from.length)}`;
      if (!checked.has(path) || !checked.has(dest)) return badPath(checked.has(path) ? dest : path);
      entries.set(path, null);
      entries.set(dest, entry);
    }
  }
  for (const file of files) {
    if (!checked.has(file.path) || texts.has(file.path)) return badPath(file.path);
    texts.set(file.path, 'remove' in file ? null : file.text);
  }
  const sized = requireWithinCap(texts);
  if (!sized.ok) return sized;
  const buildCommit = input.buildCommit !== false;
  const blobs = await Promise.all([...texts].map(async ([path, text]) => {
    if (text === null) return ok([path, null] as const);
    const id = await stateBlobId(deps, stateDir, text, buildCommit);
    const mode = ready.oldEntries.get(path)?.mode === '100755' ? '100755' : '100644';
    return id.ok ? ok([path, { id: id.value, mode }] as const) : id;
  }));
  for (const blob of blobs) {
    if (!blob.ok) return blob;
    const [path, entry] = blob.value;
    entries.set(path, entry);
  }
  for (const [path, entry] of entries) {
    const old = ready.oldEntries.get(path);
    if (buildCommit ? sameEntry(entry, old) : entry?.id === old?.id) entries.delete(path);
  }
  if (!buildCommit || entries.size === 0) return ok({ ...input, entries, commit: null });
  if (entries.has(BOARD)) {
    const entry = entries.get(BOARD);
    let board = texts.get(BOARD) ?? null;
    if (!texts.has(BOARD) && entry != null) {
      const moved = await boardOfEntry(deps, stateDir, [...ready.oldEntries.values()].find((old) => sameEntry(old, entry)) ?? null);
      if (!moved.ok) return moved;
      if (moved.value.kind !== 'text') return failure(`cannot save ${BOARD}: it is not a readable plain file`);
      board = moved.value.text;
    }
    const kept = await lostIdsCheck(deps, stateDir, ready.oldEntries.get(BOARD) ?? null, board, command);
    if (!kept.ok && await guardOn(deps, guardIds.deleteGuard, dirname(stateDir))) return kept;
  }
  const indexFile = join(stateDir, dirs.locks, 'save-index');
  const clean = async (): Promise<CliResult<void>> => {
    const plain = await requireNoLinks(deps, dirname(stateDir), [dirname(indexFile)]);
    if (!plain.ok) return plain;
    const held = await checkLock();
    if (!held.ok) return held;
    const lock = await deps.fs.removeFile(`${indexFile}.lock`);
    return lock.ok ? deps.fs.removeFile(indexFile) : lock;
  };
  const cleaned = await clean();
  if (!cleaned.ok) return cleaned;
  const built = await buildStateCommit(deps, stateDir, ready, entries, message, indexFile, checkLock);
  const removed = await clean();
  if (!removed.ok) return removed;
  return built.ok ? ok({ ...input, entries, commit: built.value }) : built;
};


export const beforeSaveWrite = async (
  deps: Deps, plan: PreparedSave | null, checkLock: CheckLock = noLock,
): Promise<CliResult<void>> => {
  const lock = await checkLock();
  if (plan === null) return lock;
  if (!lock.ok) {
    const paths = [...plan.files.map(({ path }) => path), ...(plan.moves ?? []).flatMap(({ from, to }) => [from, to])];
    return failure(`${lock.error.message} No files were written: ${paths.map(shownPath).join(', ')}.`);
  }
  const head = await stateHeadOf(deps, plan.stateDir);
  if (!head.ok) return head;
  return head.value === plan.ready.head ? ok(undefined)
    : failure(`The last commit of ${dirs.state} changed before the write.`, `Run "${commandText(plan.command)}" again.`);
};

export interface SaveJournal {
  readonly written: Written[];
  readonly moved: Moved[];
  stop?: { readonly error: CliError; readonly lockLost: boolean; readonly headMoved: boolean };
}

/** A refusal stays in the journal so an outer undo cannot try again. */
export const saveUndoCheck = (deps: Deps, plan: PreparedSave | null, journal: SaveJournal, checkLock: CheckLock = noLock): CheckLock => async () => {
  if (journal.stop !== undefined) return { ok: false, error: journal.stop.error };
  if (plan !== null) {
    const head = await stateHeadOf(deps, plan.stateDir);
    if (!head.ok || head.value !== plan.ready.head) {
      const fault = failure(`The last state commit ${head.ok ? 'changed' : 'cannot be read'}.`);
      journal.stop = { error: fault.error, headMoved: head.ok, lockLost: false };
      return fault;
    }
  }
  const held = await checkLock();
  if (!held.ok) journal.stop = { error: held.error, headMoved: false, lockLost: true };
  return held;
};

export const writeSave = async (
  deps: Deps, plan: PreparedSave, journal: SaveJournal, checkLock: CheckLock = noLock,
): Promise<CliResult<void>> => {
  const checkHeld = saveUndoCheck(deps, null, journal, checkLock);
  const ready = await beforeSaveWrite(deps, plan, checkHeld);
  if (!ready.ok) return ready;
  const { stateDir, command } = plan;
  const home = dirname(stateDir);
  const moves = (plan.moves ?? []).map(({ from, to }) => ({ from, to, fromPath: join(stateDir, from), toPath: join(stateDir, to) }));
  const plain = await requireNoLinks(deps, home, moves.flatMap(({ fromPath, toPath }) => [fromPath, toPath]));
  if (!plain.ok) return plain;
  const moved = await applyMoves(deps, moves, journal.moved, command, saveUndoCheck(deps, plan, journal, checkLock));
  if (!moved.ok) return moved;
  for (const file of plan.files) {
    const path = join(stateDir, file.path);
    const wrote = await ('remove' in file
      ? removeComparedFile(deps, home, path, file.expected, journal.written, command, checkHeld)
      : writeAll(deps, home, [{ ...file, path }], journal.written, command, checkHeld));
    if (!wrote.ok) return wrote;
  }
  return ok(undefined);
};

export type LandResult =
  | { readonly kind: 'saved'; readonly committed: boolean; readonly warnings: readonly string[] }
  | { readonly kind: 'undo' | 'keep'; readonly cause: CliError; readonly submitted: StateEntries; readonly keptIndex: readonly string[];
      readonly lockLost: boolean; readonly lockFile: string | null; readonly headMoved: boolean };

const overlap = (a: string, b: string): boolean => a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Return entries safe to change, with both values. An ancestor or descendant can also occupy a path in the index. */
const matchingIndexChanges = (current: StateEntries, before: StateEntries, after: StateEntries) => {
  const matched = new Map([...after].filter(([path]) => sameEntry(current.get(path), before.get(path))));
  for (const [path, entry] of matched) {
    if (entry !== null && [...current.keys()].some((other) => overlap(path, other) && matched.get(other) !== null)) matched.delete(path);
  }
  return matched;
};

const INDEX_LOCK = `${dirs.state}/${GIT_ENTRY}/index.lock`;
const INDEX_LOCKED = `The state index is locked (${INDEX_LOCK}).`;

export const landSave = async (
  deps: Deps, plan: PreparedSave, journal: SaveJournal, checkLock: CheckLock = noLock,
): Promise<LandResult> => {
  const { stateDir, ready, entries, commit, message } = plan;
  const submitted = new Map<string, IndexEntry | null>();
  const keptIndex: string[] = [];
  // Entries that differ from the save. The same version in the index is no reason for a warning after a complete save.
  const otherIndex: string[] = [];
  const stop = (kind: 'keep' | 'undo', cause: CliError, lockLost = false, lockFile: string | null = null, headMoved = false): LandResult =>
    ({ kind, cause, submitted, keptIndex, lockLost, lockFile, headMoved });
  const held = await checkLock();
  if (!held.ok) return stop('keep', held.error, true);
  const saved = async (owner = false): Promise<LandResult> => {
    const warnings = otherIndex.map((path) => `The staged entry for ${shownPath(path)} stays. Use "git diff --cached" in ${dirs.state}.`);
    if (owner) warnings.push(stateSaveWords.checkedOwnerCommit);
    for (const { path, text } of journal.written) {
      const current = await readSaveText(deps, dirname(stateDir), path);
      if (!current.ok || current.value !== text) warnings.push(`${shownPath(path)} changed after the write or cannot be checked.`);
    }
    return { kind: 'saved', committed: commit !== null, warnings };
  };
  if (commit === null) return saved();
  const paths = [...entries.keys()];
  const afterFailure = async (cause: CliError, lockFile: string | null = null): Promise<LandResult> => {
    const head = await stateHeadOf(deps, stateDir);
    if (head.ok && head.value === commit) return saved();
    if (head.ok && head.value === ready.head) return stop('undo', cause, false, lockFile);
    if (head.ok && head.value !== null) {
      const found = await stateEntriesForCommit(deps, stateDir, head.value, paths);
      if (found.ok && paths.every((path) => sameEntry(entries.get(path), found.value.get(path)))) return saved(true);
    }
    const fact = !head.ok ? 'The last commit cannot be read. The commit can be there.' : 'The last state commit changed.';
    return stop('keep', failure(`${asSentence(cause.message)} ${fact}`).error, false, lockFile, head.ok);
  };
  const current = await readStateIndex(deps, stateDir, paths);
  if (!current.ok) return afterFailure(current.error);
  const changes = matchingIndexChanges(current.value, ready.oldEntries, entries);
  for (const path of paths) {
    if (changes.has(path)) submitted.set(path, current.value.get(path) ?? null);
    else {
      keptIndex.push(path);
      if (!sameEntry(current.value.get(path), entries.get(path))) otherIndex.push(path);
    }
  }
  const stillHeld = await checkLock();
  if (!stillHeld.ok) {
    submitted.clear();
    return stop('keep', stillHeld.error, true);
  }
  const changed = await changeStateIndex(deps, stateDir, changes, commit);
  if (!changed.ok) return afterFailure(changed.error);
  if (changed.value === 'locked') {
    submitted.clear();
    return afterFailure(failure(INDEX_LOCKED).error, INDEX_LOCK);
  }
  const beforeRef = await checkLock();
  if (!beforeRef.ok) return stop('keep', beforeRef.error, true);
  const advanced = await advanceStateHead(deps, stateDir, commit, ready.head, message);
  return advanced.ok ? saved() : afterFailure(advanced.error, lockFileIn(advanced.error.message));
};

export type UndoKind = 'restored' | 'stays' | 'part';
const partialSave = Symbol();
export const isPartialSave = (error: CliError): boolean => partialSave in error && error[partialSave] === true;
type DiskState = 'old' | 'new' | 'other';
const NOT_WRITTEN = 'not written';

/** A local undo must call check before each of its own changes and return the first failed check. */
export interface LocalUndo {
  readonly restore: (check: CheckLock) => Promise<CliResult<void>>;
  readonly inspect: () => Promise<readonly { readonly path: string; readonly state: DiskState; readonly restored?: true }[]>;
}

interface SaveBackup {
  readonly path: string;
  readonly contents: string;
}

export interface UndoInput {
  readonly home: string;
  readonly plan: PreparedSave | null;
  readonly journal: SaveJournal;
  readonly cause: CliError;
  readonly land?: Exclude<LandResult, { kind: 'saved' }>;
  readonly checkLock?: CheckLock;
  /** Scope the restore report when an earlier step stays outside this undo. */
  readonly restoredText?: string;
  /** Use absolute paths here, including for planned changes that did not run. */
  readonly extraFiles?: readonly SaveFile[];
  readonly extraMoves?: readonly Pick<Moved, 'from' | 'to'>[];
  readonly local?: readonly LocalUndo[];
  readonly backups?: readonly SaveBackup[];
}

export interface UndoResult {
  readonly kind: UndoKind;
  readonly error: CliError;
  readonly back: readonly string[];
  readonly kept: readonly string[];
  readonly lockLost: boolean;
  readonly headMoved: boolean;
}

const noRetry = (text: string) => text.replace(/ +(?:Move it away, then run|Run) "[^"\n]+" again\.?\s*$/i, '').trim();

/** Name only the entries that each commit actually holds. Non-state text comes from the caller's backups. */
const partSources = (plan: PreparedSave | null, backups: readonly SaveBackup[] = []): string[] => {
  const sources: string[] = [];
  if (plan !== null) {
    const { ready, commit, entries } = plan;
    const paths = new Set([...entries.keys(), ...plan.files.map(({ path }) => path)]);
    const show = (id: string, path: string) => `git show ${shellWord(`${id}:${path}`)}`;
    for (const [name, id, prior] of [['Checked commit', ready.head, true], ['Built commit', commit, false]] as const) {
      if (id === null) continue;
      const holds = [...paths].filter((path) => (prior || !entries.has(path) ? ready.oldEntries.get(path) : entries.get(path)) != null);
      const commands = holds.map((path) => show(id, path));
      sources.push(`${name}: ${id}.${commands.length === 0 ? '' : ` In ${dirs.state}: ${commands.join('; ')}.`}`);
    }
  }
  sources.push(...backups.map(({ path, contents }) => `Backup ${shownPath(path)} holds ${contents}.`));
  return sources;
};

export const undoSave = async (deps: Deps, input: UndoInput): Promise<UndoResult> => {
  const { home, plan, land, journal, cause, checkLock = noLock, local = [] } = input;
  if (land?.kind === 'keep' && journal.stop === undefined) journal.stop = { error: cause, lockLost: land.lockLost, headMoved: land.headMoved };
  if (journal.stop === undefined) await saveUndoCheck(deps, null, journal, checkLock)();
  const check = saveUndoCheck(deps, plan, journal, checkLock);

  const back: string[] = [];
  const facts: string[] = [];
  const kept: string[] = [];
  const pathName = (path: string) => shownPath(relative(home, path));
  let noSaveChanges = true;
  let allNew = true;
  let ownerEdit = false;
  let lockFile = land?.lockFile ?? null;
  const note = (name: string, state: DiskState | 'owner-edit', detail: string, didRestore = false) => {
    noSaveChanges &&= state === 'old' || state === 'owner-edit';
    allNew &&= state === 'new';
    ownerEdit ||= state === 'owner-edit';
    if (didRestore && state === 'old') back.push(name);
    else if (detail !== '') kept.push(`${name} (${detail})`);
  };

  if (plan !== null && land !== undefined && land.submitted.size !== 0) {
    const { stateDir, entries } = plan;
    const paths = [...land.submitted.keys()];
    const wanted = new Map(paths.map((path) => [path, entries.get(path) ?? null]));
    const index = await readStateIndex(deps, stateDir, paths);
    const changes = index.ok ? matchingIndexChanges(index.value, wanted, land.submitted) : new Map();
    let putBack = false;
    if (changes.size > 0 && (await check()).ok) {
      const restored = await changeStateIndex(deps, stateDir, changes, plan.commit);
      putBack = restored.ok && restored.value === 'changed';
      if (restored.ok && restored.value === 'locked') lockFile = INDEX_LOCK;
      if (!putBack) facts.push(`${lockFile === INDEX_LOCK ? `${INDEX_LOCKED} ` : ''}The index entries could not be put back. Use "git diff --cached".`);
    }
    for (const path of paths) {
      const restored = putBack && changes.has(path);
      const state = !index.ok ? 'other' : restored || sameEntry(index.value.get(path), land.submitted.get(path)) ? 'old'
        : sameEntry(index.value.get(path), wanted.get(path)) ? 'new' : 'other';
      note(`index: ${shownPath(path)}`, state, state === 'old' ? '' : 'staged entry stays; use git diff --cached', restored);
    }
  }
  facts.push(...(land?.keptIndex ?? []).map((path) => `The staged entry for ${shownPath(path)} stays. Use "git diff --cached".`));

  for (const action of local) {
    if (!(await check()).ok) break;
    const restored = await action.restore(check);
    if (!restored.ok && restored.error !== journal.stop?.error) facts.push(noRetry(restored.error.message));
  }
  const putBack = journal.stop === undefined ? await restoreWithOutcome(deps, home, journal.written, journal.moved, plan?.command, check) : null;
  const restored = new Set(putBack?.restored);
  facts.push(...(putBack?.problems ?? []).map(noRetry));
  const moves = [...(plan?.moves ?? []).map(({ from, to }) => ({ from: join(plan?.stateDir ?? home, from), to: join(plan?.stateDir ?? home, to) })),
    ...(input.extraMoves ?? [])];
  const planFiles = new Map<string, { expected: string | null; text: string | null }>();
  for (const entry of journal.written) planFiles.set(entry.path, { expected: entry.previous, text: entry.text });
  for (const file of [...(plan?.files ?? []).map((file) => ({ ...file, path: join(plan?.stateDir ?? home, file.path) })), ...(input.extraFiles ?? [])]) {
    planFiles.set(file.path, { expected: file.expected, text: 'remove' in file ? null : file.text });
  }
  const written = new Set(journal.written.map(({ path }) => path));
  for (const [path, { expected, text }] of planFiles) {
    const move = moves.find(({ to }) => path === to || path.startsWith(`${to}/`));
    const source = move === undefined ? path : move.from + path.slice(move.to.length);
    const current = await readSaveText(deps, home, path);
    const old = source === path ? current : await readSaveText(deps, home, source);
    if (!current.ok || !old.ok) {
      note(pathName(path), 'other', 'cannot be checked');
      continue;
    }
    const isOld = old.value === expected && (source === path || current.value === null);
    const state = isOld ? 'old' : current.value === text ? 'new' : 'other';
    if (!written.has(path)) {
      const atSource = source !== path && current.value === null;
      const value = atSource ? old.value : current.value;
      if (state === 'other' && value !== expected && value !== text) note(pathName(atSource ? source : path), 'owner-edit', 'your edit stays');
      else note(pathName(path), state, NOT_WRITTEN);
    } else {
      const detail = state === 'other' ? 'changed; your edit stays' : state === 'new' ? 'keeps the new state' : '';
      note(pathName(path), state, detail, restored.has(path));
    }
  }
  for (const { from, to } of moves) {
    const plain = await requireNoLinks(deps, home, [from, to]);
    const [old, next] = await Promise.all([deps.fs.lstat(from), deps.fs.lstat(to)]);
    const state = !plain.ok || !old.ok || !next.ok ? 'other' : old.value !== null && next.value === null ? 'old'
      : old.value === null && next.value !== null ? 'new' : 'other';
    note(`${pathName(from)} -> ${pathName(to)}`, state, state === 'old' ? '' : state === 'new' ? 'move stays' : 'move not complete or cannot be checked', restored.has(from));
  }
  for (const { madeDir } of journal.moved) {
    if (madeDir === null) continue;
    const found = await deps.fs.lstat(madeDir);
    const state = found.ok && found.value === null ? 'old' : found.ok && found.value === 'dir' ? 'new' : 'other';
    note(pathName(madeDir), state, state === 'old' ? '' : 'folder stays or cannot be checked', restored.has(madeDir));
  }
  for (const action of local) for (const { path, state, restored } of await action.inspect()) {
    note(pathName(path), state, state === 'old' ? '' : 'local change stays or cannot be checked', restored === true);
  }
  const kind = noSaveChanges ? 'restored' : allNew && back.length === 0 ? 'stays' : 'part';
  const restoredText = ownerEdit ? 'No change of this save is left.' : input.restoredText ?? 'The files are as they were.';
  // After a full undo, a file that was never written is not a change that stays.
  const stay = kind === 'restored' ? kept.filter((name) => !name.endsWith(`(${NOT_WRITTEN})`)) : kept;
  const names = `Back: ${back.join(', ') || 'none'}. Files and entries that stay: ${stay.join(', ') || 'none'}.`;
  const { error: stop, lockLost = false, headMoved = false } = journal.stop ?? {};
  if (stop !== undefined && stop !== cause) facts.unshift(stop.message);
  const details = [noRetry(cause.message), ...facts].map(asSentence);
  const message = [...(lockLost ? details.map((text) => text.replaceAll(` ${stateSaveWords.waitForLock}`, '')) : details),
    kind === 'restored' ? restoredText : '',
    ...(kind !== 'restored' || stay.length !== 0 ? [names] : []),
    ...(kind === 'part' ? partSources(plan, input.backups) : partSources(null, input.backups)),
    lockLost ? stateSaveWords.waitForLock : '',
    lockFile !== null && kind !== 'restored' ? `Check the ${shownPath(lockFile)} file.` : ''].filter(Boolean).join(' ');
  const again = plan === null ? '' : `Run "${commandText(plan.command)}" again`;
  const retry = lockFile !== null
    ? `Wait for Git to finish. If no Git process runs, remove ${shownPath(lockFile)}. ${again}.`
    : cause.hint ?? (again && `${again}.`);
  const outside = stay.some((name) => !name.startsWith('index: ') && !name.startsWith(`${dirs.state}/`));
  const compare = outside && (input.backups ?? []).length > 0 ? ` Compare each listed file outside ${dirs.state} with the named backup.` : '';
  const hint = kind === 'part'
    ? `Do not commit yet. Make the files fit together with all the old text or all the new text. Keep each of your edits. ${stateSaveWords.checkFiles}.${compare}`
    : kind === 'restored' ? retry
    : plan?.stopsCommand === true ? `${stateSaveWords.checkFiles}. Commit the files. Then run "${commandText(plan.command)}" again.`
    : `${stateSaveWords.checkFiles}. Commit the files to complete this change.${plan === null ? '' : ` ${again} only if you do not keep the change.`}`;
  const error = failure(message, hint.trim() || undefined).error;
  const reported = kind === 'part' ? { ...error, [partialSave]: true } : error;
  return { kind, error: reported, back, kept: stay, lockLost, headMoved };
};

/**
 * Run a simple save after its caller checks readiness and supplies the compared texts. Print the warnings of a save that worked.
 * With `board`, `beforeWrite` runs after all checks, and a later stop gives the result of the undo, also when no file was written.
 */
export const saveState = async (
  deps: Deps, input: SaveInput, checkLock: CheckLock = noLock,
  board?: { readonly beforeWrite?: () => Promise<CliResult<void>>; readonly restoredText?: string },
) => {
  const prepared = await prepareSave(deps, input, checkLock);
  if (!prepared.ok) return { kind: 'refused', error: prepared.error } as const;
  return savePrepared(deps, prepared.value, checkLock, board);
};

/** Write and land a save that already passed the text and commit checks. */
export const savePrepared = async (
  deps: Deps, plan: PreparedSave, checkLock: CheckLock,
  board?: { readonly beforeWrite?: () => Promise<CliResult<void>>; readonly restoredText?: string },
) => {
  const before = await board?.beforeWrite?.();
  if (before?.ok === false) return { kind: 'refused', error: before.error } as const;
  const journal: SaveJournal = { moved: [], written: [] };
  const undo = { home: dirname(plan.stateDir), plan, journal, checkLock,
    ...(board?.restoredText === undefined ? {} : { restoredText: board.restoredText }) };
  const wrote = await writeSave(deps, plan, journal, checkLock);
  if (!wrote.ok) {
    if (board === undefined && journal.written.length + journal.moved.length === 0) return { kind: 'refused', error: wrote.error } as const;
    return undoSave(deps, { ...undo, cause: wrote.error });
  }
  const land = await landSave(deps, plan, journal, checkLock);
  if (land.kind !== 'saved') return undoSave(deps, { ...undo, cause: land.cause, land });
  for (const warning of land.warnings) deps.warn(warning);
  return land;
};
