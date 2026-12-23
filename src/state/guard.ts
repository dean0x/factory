import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { failure, localErrorDetails, safetyRefusal, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import { visibleLine } from '../cli/output.js';
import type { Deps, LinkInfo } from '../core/deps.js';
import type { CheckLock } from '../core/safe-write.js';
import { absoluteGitDirOf, GIT_ENTRY, setStateConfig, stateConfigValue, unsetStateConfig } from '../core/git.js';
import { comparable } from '../core/paths.js';
import { err, ok, type Result } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import { guardOn } from '../guards/effective.js';
import { commands, commandText, dirs, guardIds, maxFileBytes, program, stateCommands, stateGuard, type CommandName } from '../names.js';
import { guardBackupPlace } from './kept-texts.js';

/** The node program and the script: the two words that start this program again. */
const PROGRAM_WORDS = 2;

/** The guard folder as a message shows it: relative to the factory folder, for example `.factory/.git/factory-guard`. */
export const guardFolderLabel = join(dirs.state, GIT_ENTRY, stateGuard.folder);

/** The ways that the install refuses to write the guard. A person does a step by hand first; the install can not repair them. */
export type HandKind = 'program-unknown' | 'git-folder' | 'folder-not-plain' | 'folder-not-real' | 'folder-too-big';

/** The step of each case in `HandKind`. None of them names `upgrade`, because that command stops at the same case. */
const HAND_REMEDY: Readonly<Record<HandKind, string>> = {
  'program-unknown': `Start ${program} through its installed command. The hook needs the absolute path of the program.`,
  'git-folder': `Make ${join(dirs.state, GIT_ENTRY)} the git folder of ${dirs.state}. It must be a folder, not a file or a link.`,
  'folder-not-plain': `Move ${guardFolderLabel} away. It must be a folder, not a link or a file.`,
  'folder-not-real': `Make ${guardFolderLabel} a folder at its real path, with no link in the path.`,
  'folder-too-big': `Remove the entries of ${guardFolderLabel} that are not hook files. It holds more than ${stateGuard.maxEntries}.`,
};

/**
 * The text of the delete guard hook: a shell script that starts this program with the words `state guard`. The node program and the
 * script are written by their absolute paths, so the hook never reads PATH. The hook first checks with shell built-ins that the node
 * program can run and that the script is a file. When one is gone, it prints one line with the remedy and stops with exit 1, so the
 * commit stops with a line that names `factory upgrade` and not with a shell error. Each word is quoted for the shell, so a path
 * with a space or a `$(` stays one word. A program path that is not known (an empty list) or not absolute gives no text: a hook
 * that names no program can not check anything.
 */
export const guardHookText = (programArgv: readonly string[]): CliResult<string> => {
  if (programArgv.length !== PROGRAM_WORDS || !programArgv.every((word) => isAbsolute(word))) {
    return safetyRefusal(
      `${program} does not know the absolute path of its own program, so it writes no hook that starts it`,
      HAND_REMEDY['program-unknown'],
    );
  }
  const quoted = programArgv.map(shellWord);
  const [node, script] = quoted;
  const words = [...quoted, ...[commands.state, stateCommands.guard].map(shellWord)].join(' ');
  return ok(
    [
      stateGuard.interpreter,
      stateGuard.comment,
      `if [ ! -x ${node} ] || [ ! -f ${script} ]; then`,
      `  printf '%s\\n' ${shellWord(stateGuard.programMissing)} >&2`,
      '  exit 1',
      'fi',
      `exec ${words}`,
      '',
    ].join('\n'),
  );
};

/** The line of the hook that names the two program words. */
const PROGRAM_LINE = /^if \[ ! -x (.+) \] \|\| \[ ! -f (.+) \]; then$/;
const PROGRAM_LINE_INDEX = 2;

/** The path that a quoted word of the hook names. A word that `shellWord` did not write gives a path that no hook text matches. */
const unquoted = (word: string): string => (word.startsWith("'") ? word.slice(1, -1).replace(/'\\''/g, "'") : word);

/** Whether `text` is the hook text of the package for any program path. A hook of a moved node program is ours too. */
const isOwnHookText = (text: string): boolean => {
  const words = PROGRAM_LINE.exec(text.split('\n')[PROGRAM_LINE_INDEX] ?? '');
  const own = guardHookText((words ?? []).slice(1).map(unquoted));
  return own.ok && own.value === text;
};

/** Why the guard is off. */
export type GuardOffKind =
  | HandKind
  | 'hooks-path'
  | 'folder-missing'
  | 'extra-entry'
  | 'hook-missing'
  | 'hook-not-plain'
  | 'hook-mode'
  | 'hook-bytes';

/** Who repairs an off guard: the install (`factory upgrade`), or a person by hand (the kinds in `HandKind`). */
export type GuardRepair = 'install' | 'hand';

export type GuardState =
  | { readonly on: true }
  /** `why` is one sentence for a message. `remedy` is the sentence that names the step that repairs the guard. */
  | {
      readonly on: false;
      readonly kind: GuardOffKind;
      readonly why: string;
      readonly repair: GuardRepair;
      readonly remedy: string;
    };

type GuardOff = Extract<GuardState, { readonly on: false }>;

/** An off guard that `factory upgrade` repairs. */
const off = (kind: Exclude<GuardOffKind, HandKind>, why: string): CliResult<GuardState> =>
  ok({ on: false, kind, why, repair: 'install', remedy: stateGuard.remedy });

/** An off guard that a person repairs by hand: the install refuses it. */
const offByHand = (kind: HandKind, why: string): CliResult<GuardState> =>
  ok({ on: false, kind, why, repair: 'hand', remedy: HAND_REMEDY[kind] });

const hookFiles: readonly string[] = stateGuard.hookFiles;

/**
 * The git folder of the state repo as git prints it, when it is the folder `.git` inside `stateDir`: a real folder, not a link, and
 * the same folder as the real path of that entry. Null for a git file, a link, or any other git folder (for example one that
 * `GIT_DIR` names). The guard is written only into the git folder that the state folder owns.
 */
const ownGitFolderOf = async (deps: Deps, stateDir: string): Promise<CliResult<string | null>> => {
  const entry = join(stateDir, GIT_ENTRY);
  const kind = await deps.fs.lstat(entry);
  if (!kind.ok) return kind;
  if (kind.value !== 'dir') return ok(null);
  const [asked, real] = [await absoluteGitDirOf(deps, stateDir), await deps.fs.realpath(entry)];
  if (!asked.ok) return asked;
  if (!real.ok) return real;
  return ok(comparable(deps, asked.value) === comparable(deps, real.value) ? asked.value : null);
};

const gitFolderRefusal = (stateDir: string): CliResult<never> =>
  safetyRefusal(
    `the git folder of ${stateDir} is not the folder ${GIT_ENTRY} inside it, so ${program} writes no guard there`,
    HAND_REMEDY['git-folder'],
  );

/** A fault of the guard folder that the install can not repair: `what` ends the sentence "the guard folder ... <what>". */
interface FolderBlock {
  readonly kind: Extract<HandKind, 'folder-not-plain' | 'folder-not-real' | 'folder-too-big'>;
  readonly what: string;
}

const NOT_A_FOLDER: FolderBlock = { kind: 'folder-not-plain', what: 'is not a folder' };
const NOT_AT_REAL_PATH: FolderBlock = { kind: 'folder-not-real', what: 'is not at its real path' };

const folderRefusal = (folder: string, block: FolderBlock): CliResult<never> =>
  safetyRefusal(`the guard folder ${folder} ${block.what}, so ${program} changes nothing in it`, HAND_REMEDY[block.kind]);

/** The guard folder as the disk shows it: not there, a fault that the install can not repair, or a real folder with its entries. */
type GuardFolder =
  | { readonly kind: 'missing' }
  | { readonly kind: 'blocked'; readonly block: FolderBlock }
  | { readonly kind: 'folder'; readonly names: readonly string[] };

const blocked = (block: FolderBlock): CliResult<GuardFolder> => ok({ kind: 'blocked', block });

/**
 * Read the guard folder without a change, by the rules of the install: a link is never followed, and anything that is not a folder is
 * a fault. A folder with more entries than the install removes is a fault, and so is a folder that is not at its real path.
 */
const readGuardFolder = async (deps: Deps, folder: string): Promise<CliResult<GuardFolder>> => {
  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok({ kind: 'missing' });
  if (kind.value === 'link') return blocked({ kind: 'folder-not-plain', what: 'is a link' });
  if (kind.value !== 'dir') return blocked(NOT_A_FOLDER);
  const names = await deps.fs.listLimited(folder, stateGuard.maxEntries + 1);
  if (!names.ok) return names;
  if (names.value.length > stateGuard.maxEntries) {
    return blocked({ kind: 'folder-too-big', what: `holds more than ${stateGuard.maxEntries} entries` });
  }
  const real = await deps.fs.realpath(folder);
  if (!real.ok) return real;
  if (comparable(deps, real.value) !== comparable(deps, folder)) return blocked(NOT_AT_REAL_PATH);
  return ok({ kind: 'folder', names: [...names.value].sort() });
};

/** The guard folder as `readGuardFolder` gives it, made first when it is not there. A link can take the place of the new folder, so the new folder is read again. */
const guardFolderMade = async (deps: Deps, folder: string, read: GuardFolder): Promise<CliResult<GuardFolder>> => {
  if (read.kind !== 'missing') return ok(read);
  const made = await deps.fs.mkdir(folder, stateGuard.folderMode);
  if (!made.ok) return made;
  const again = await readGuardFolder(deps, folder);
  return again.ok && again.value.kind === 'missing' ? blocked(NOT_A_FOLDER) : again;
};

/**
 * The path that `core.hooksPath` gets: the guard folder of the final state folder. In the staging folder of `init` the state folder
 * has another name until the rename, so the path is built from the real folder above the final state folder.
 */
const hooksPathOf = async (deps: Deps, stateDir: string, finalStateDir: string, gitDir: string): Promise<CliResult<string>> => {
  if (stateDir === finalStateDir) return ok(join(gitDir, stateGuard.folder));
  const parent = await deps.fs.realpath(dirname(finalStateDir));
  return parent.ok ? ok(join(parent.value, basename(finalStateDir), GIT_ENTRY, stateGuard.folder)) : parent;
};

interface GuardEntry {
  readonly name: string;
  readonly info: LinkInfo | null;
  readonly text: string | null;
  readonly digest?: string;
}

type GuardSnapshot = readonly GuardEntry[] | null;

export interface GuardDeferral {
  readonly action: 'unsupported';
  readonly why: string;
  readonly remedy: string;
  /** The old guard folder in the backups folder, when the run moved it there before the stop. */
  readonly saved?: string;
}

const guardChanged = (command: CommandName): GuardDeferral => ({
  action: 'unsupported', why: stateGuard.changed, remedy: `Run "${commandText(command)}" again.`,
});

const guardEntryError = (error: CliError, command: CommandName): CliResult<never> => err({
  ...error,
  message: `Could not check 1 entry in ${guardFolderLabel}.`,
  hint: `Check the guard folder. Then run "${commandText(command)}" again.`,
  [localErrorDetails]: [visibleLine(error.message), ...(error.hint === undefined ? [] : [visibleLine(error.hint)])],
});

/** Read entry facts and bounded text or a byte digest. Do not follow links. */
const snapshotOf = async (deps: Deps, folder: string, read: GuardFolder, command: CommandName): Promise<CliResult<GuardSnapshot>> => {
  if (read.kind !== 'folder') return ok(null);
  const entries: GuardEntry[] = [];
  for (const name of read.names) {
    const path = join(folder, name);
    const info = await deps.fs.lstatInfo(path);
    if (!info.ok) return guardEntryError(info.error, command);
    if (info.value?.kind !== 'file') {
      entries.push({ name, info: info.value, text: null });
      continue;
    }
    const opened = await deps.fs.openChecked(path, { uid: null, access: 'content', maxBytes: stateGuard.maxPlanFileBytes, decode: 'fatal' });
    if (!opened.ok) return guardEntryError(opened.error, command);
    const found = opened.value;
    const entry = found.state === 'absent' ? null : found.state === 'link' ? { kind: 'link' as const } : found.info;
    const text = found.state === 'opened' ? found.text : null;
    if (text === null && entry?.kind === 'file' && entry.size <= maxFileBytes) {
      const digest = await deps.fs.digestFile(path, 0, maxFileBytes, 'no-follow');
      if (!digest.ok) return guardEntryError(digest.error, command);
      if (digest.value !== null) {
        entries.push({ name, info: entry, text, digest: digest.value.sha256 });
        continue;
      }
    }
    entries.push({ name, info: entry, text });
  }
  return ok(entries);
};

/** Whether the folder holds text that is not ours. An entry with no text that can be compared counts as not ours. */
const holdsOtherText = (snapshot: GuardSnapshot): boolean =>
  (snapshot ?? []).some(({ name, info, text }) =>
    !hookFiles.includes(name) || info?.kind !== 'file' || text === null || !isOwnHookText(text));

const checkGuardSnapshot = async (
  deps: Deps, folder: string, read: GuardFolder, expected: GuardSnapshot, command: CommandName,
): Promise<CliResult<boolean>> => {
  if (read.kind === 'blocked') return ok(false);
  const current = await snapshotOf(deps, folder, read, command);
  return current.ok ? ok(JSON.stringify(current.value) === JSON.stringify(expected)) : current;
};

/**
 * Make the guard folder hold the hook files and nothing else. The folder is checked first: a link, or anything that is not a folder, is
 * a stop (exit 4) before any entry is removed. A folder with many entries is a stop too. An entry is removed by its name inside the real
 * folder, and a link is removed itself, never followed. A hook file that is not a plain file is removed too.
 */
const prepareGuardFolder = async (
  deps: Deps, folder: string, before: GuardFolder, command?: CommandName,
): Promise<CliResult<GuardDeferral | null>> => {
  const read = await guardFolderMade(deps, folder, before);
  if (!read.ok) return read;
  if (command !== undefined && before.kind === 'missing' && (read.value.kind !== 'folder' || read.value.names.length !== 0)) {
    return ok(guardChanged(command));
  }
  if (read.value.kind === 'blocked') return folderRefusal(folder, read.value.block);
  const names = read.value.kind === 'folder' ? read.value.names : [];
  for (const name of names) {
    const entry = join(folder, name);
    if (hookFiles.includes(name)) {
      const hook = await deps.fs.lstat(entry);
      if (!hook.ok) return hook;
      if (hook.value === 'file') continue;
    }
    const removed = await deps.fs.remove(entry);
    if (!removed.ok) return removed;
  }
  return ok(null);
};

/**
 * Write the guard into the state repo `stateDir`: the hook files from the package text in the guard folder of the git folder (mode
 * 755), then the setting `core.hooksPath` with the absolute path of that folder inside `finalStateDir`. `finalStateDir` is the state
 * folder as it is after a rename of the staging folder; it equals `stateDir` for a state folder that stays in place.
 * Every refusal is exit 4 and comes before the first change: a program path that is not known, a git folder that is not the folder
 * `.git` of the state folder, a guard folder that is a link or not a folder. A failed write or setting is exit 1; the next install
 * repairs the part that is left.
 */
export const installGuard = async (
  deps: Deps, stateDir: string, finalStateDir: string,
  planned?: { readonly expected: GuardSnapshot; readonly command: CommandName },
): Promise<CliResult<GuardDeferral | null>> => {
  const text = guardHookText(deps.programArgv);
  if (!text.ok) return text;
  const gitDir = await ownGitFolderOf(deps, stateDir);
  if (!gitDir.ok) return gitDir;
  if (gitDir.value === null) return gitFolderRefusal(stateDir);
  const folder = join(gitDir.value, stateGuard.folder);
  const hooksPath = await hooksPathOf(deps, stateDir, finalStateDir, gitDir.value);
  if (!hooksPath.ok) return hooksPath;
  const read = await readGuardFolder(deps, folder);
  if (!read.ok) return read;
  if (planned !== undefined) {
    const matches = await checkGuardSnapshot(deps, folder, read.value, planned.expected, planned.command);
    if (!matches.ok) return matches;
    if (!matches.value) return ok(guardChanged(planned.command));
  }
  const prepared = await prepareGuardFolder(deps, folder, read.value, planned?.command);
  if (!prepared.ok || prepared.value !== null) return prepared;
  for (const name of hookFiles) {
    const written = await deps.fs.writeTextAtomic(join(folder, name), text.value, gitDir.value, stateGuard.hookMode);
    if (!written.ok) return written;
  }
  const saved = await setStateConfig(deps, stateDir, stateGuard.hooksPathKey, hooksPath.value);
  return saved.ok ? ok(null) : saved;
};

/** Undo a complete or partial install only if the folder still holds just our hooks. */
const removeGuardFolder = async (deps: Deps, folder: string, command: CommandName, check?: CheckLock): Promise<CliResult<void>> => {
  const read = await readGuardFolder(deps, folder);
  if (!read.ok) return read;
  if (read.value.kind === 'missing') return ok(undefined);
  if (read.value.kind === 'blocked') return folderRefusal(folder, read.value.block);
  const current = await snapshotOf(deps, folder, read.value, command);
  if (!current.ok) return current;
  const hook = guardHookText(deps.programArgv);
  if (!hook.ok) return hook;
  const entries = current.value ?? [];
  if (entries.some(({ name, info, text }) => !hookFiles.includes(name) || info?.kind !== 'file' ||
      info.mode !== stateGuard.hookMode || text !== hook.value)) {
    return failure(`${stateGuard.changed}. Check ${guardFolderLabel} before you restore it`);
  }
  for (const [index, { name }] of entries.entries()) {
    const held = await check?.();
    if (held?.ok === false) return held;
    // The HEAD check can take time. Compare the remaining hooks after it, not before it.
    const now = await readGuardFolder(deps, folder);
    if (!now.ok) return now;
    const matches = await checkGuardSnapshot(deps, folder, now.value, entries.slice(index), command);
    if (!matches.ok) return matches;
    if (!matches.value) return failure(`${stateGuard.changed}. Check ${guardFolderLabel} before you restore it`);
    const removed = await deps.fs.removeFile(join(folder, name));
    if (!removed.ok) return removed;
  }
  const held = await check?.();
  return held?.ok === false ? held : deps.fs.removeEmptyDir(folder);
};

/** The two parts of an install that a failed run puts back. */
export interface GuardChange {
  /**
   * Put the old setting and folder back. Stop at the first failed step.
   */
  readonly undo: (check?: CheckLock) => Promise<CliResult<void>>;
  /** The install stays: remove the copy of the old guard folder. A copy in the backups folder stays. */
  readonly keep: () => Promise<CliResult<void>>;
  /** The old guard folder in the backups folder, relative to the factory folder, or null when it held only text of the package. */
  readonly saved: string | null;
}

interface GuardBefore {
  readonly folder: string;
  /** The copy of the old guard folder, or null when the folder was not a folder before. */
  readonly copy: string | null;
  /** The backups folder when this run made it for the copy, or null. */
  readonly madeDir: string | null;
  /** True when the install may have created or replaced the guard folder. */
  readonly changesFolder: boolean;
  /** The value of the setting in the config file of the state folder, or null when it had none. */
  readonly hooksPath: string | null;
}

const guardRecovery = Symbol();

export const guardRecoveryOf = (error: CliError): string | null =>
  guardRecovery in error && typeof error[guardRecovery] === 'string' ? error[guardRecovery] : null;

const restoreGuard = async (deps: Deps, stateDir: string, before: GuardBefore, command: CommandName, check?: CheckLock): Promise<CliResult<void>> => {
  if (before.changesFolder) {
    const removed = await removeGuardFolder(deps, before.folder, command, check);
    if (!removed.ok) return removed;
    if (before.copy !== null) {
      const held = await check?.();
      if (held?.ok === false) return held;
      const back = await deps.fs.rename(before.copy, before.folder);
      if (!back.ok) return back;
      if (before.madeDir !== null) {
        const held = await check?.();
        if (held?.ok === false) return held;
        await deps.fs.removeEmptyDir(before.madeDir);
      }
    }
  }
  const held = await check?.();
  if (held?.ok === false) return held;
  const now = await stateConfigValue(deps, stateDir, stateGuard.hooksPathKey, 'local');
  if (!now.ok) return now;
  if (now.value === before.hooksPath) return ok(undefined);
  if (now.value !== before.folder) return failure(`${stateGuard.hooksPathKey} changed after the write. Check the setting before you restore it`);
  return before.hooksPath === null ? unsetStateConfig(deps, stateDir, stateGuard.hooksPathKey)
    : setStateConfig(deps, stateDir, stateGuard.hooksPathKey, before.hooksPath);
};

const putGuardBack = async (
  deps: Deps, stateDir: string, before: GuardBefore, command: CommandName, check?: CheckLock,
): Promise<Result<void, { readonly cause: CliError; readonly state: string }>> => {
  const restored = await restoreGuard(deps, stateDir, before, command, check);
  if (restored.ok) return restored;
  const left = before.copy === null ? ok(null) : await deps.fs.lstat(before.copy);
  const now = await deps.fs.lstat(before.folder);
  const copyFact = left.ok && left.value === 'dir' ? ` The old guard folder stays in ${before.copy}.` : '';
  const folderFact = !now.ok ? 'Check the guard folder.'
    : now.value === null ? 'The new guard folder is absent.' : 'A guard folder stays in place.';
  const state = `Putting the guard back failed. ${folderFact}${copyFact}`;
  return err({ cause: restored.error, state });
};

/** The line for an old guard folder that stays in the backups folder. */
export const guardBackupText = (saved: string): string => `Kept the old text of the delete guard in ${saved}.`;

interface FolderAside {
  readonly copy: string;
  readonly snapshot: GuardSnapshot;
  /** True when the copy is a backup that stays. */
  readonly backup: boolean;
  readonly madeDir: string | null;
}

/**
 * Check the plan, then move the old folder. A folder with text that is not ours goes to a free path in the backups folder. Any
 * other folder goes to a copy beside it, which replaces a copy from an earlier run.
 */
const setFolderAside = async (
  deps: Deps, stateDir: string, folder: string, command: CommandName, expected?: GuardSnapshot,
): Promise<CliResult<GuardDeferral | FolderAside>> => {
  const read = await readGuardFolder(deps, folder);
  if (!read.ok) return read;
  if (read.value.kind === 'blocked') return expected === undefined ? folderRefusal(folder, read.value.block) : ok(guardChanged(command));
  const found = await snapshotOf(deps, folder, read.value, command);
  if (!found.ok) return found;
  if (expected !== undefined && JSON.stringify(found.value) !== JSON.stringify(expected)) return ok(guardChanged(command));
  const backup = holdsOtherText(found.value);
  const copy = `${folder}${stateGuard.copyWord}${deps.pid}`;
  const target = backup ? await guardBackupPlace(deps, dirname(stateDir), command) : ok({ path: copy, madeDir: null });
  if (!target.ok) return target;
  if (!backup) {
    const stale = await deps.fs.remove(copy);
    if (!stale.ok) return stale;
  }
  const moved = await deps.fs.rename(folder, target.value.path);
  return moved.ok ? ok({ copy: target.value.path, snapshot: found.value, backup, madeDir: target.value.madeDir }) : moved;
};

/**
 * `installGuard` for a state repo that stays in place, with an undo. An old guard folder is kept as a copy until `keep` runs, and
 * after it when the folder holds text that is not ours (`setFolderAside`), so `undo` puts the folder back as it was; an old setting
 * in the config file of the state folder is read first and put back too. An install that fails undoes itself. A refusal (exit 4) comes before any change. The undo follows the rules of the install:
 * a link is never followed, and a folder is removed only at its real path.
 */
export function installGuardWithUndo(deps: Deps, stateDir: string): Promise<CliResult<GuardChange>>;
export function installGuardWithUndo(deps: Deps, stateDir: string, expected: GuardSnapshot, command?: CommandName, check?: CheckLock): Promise<CliResult<GuardChange | GuardDeferral>>;
export async function installGuardWithUndo(
  deps: Deps, stateDir: string, expected?: GuardSnapshot, command: CommandName = commands.init, check?: CheckLock,
): Promise<CliResult<GuardChange | GuardDeferral>> {
  // The program path is checked before the old guard folder moves aside, so this refusal changes nothing.
  const text = guardHookText(deps.programArgv);
  if (!text.ok) return text;
  const gitDir = await ownGitFolderOf(deps, stateDir);
  if (!gitDir.ok) return gitDir;
  if (gitDir.value === null) return gitFolderRefusal(stateDir);
  const folder = join(gitDir.value, stateGuard.folder);
  const hooksPath = await stateConfigValue(deps, stateDir, stateGuard.hooksPathKey, 'local');
  if (!hooksPath.ok) return hooksPath;
  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return kind;
  const copied = kind.value === 'dir';
  if (expected !== undefined && kind.value !== (expected === null ? null : 'dir')) return ok(guardChanged(command));
  let aside: FolderAside | null = null;
  if (copied) {
    const moved = await setFolderAside(deps, stateDir, folder, command, expected);
    if (!moved.ok) return moved;
    if ('action' in moved.value) return ok(moved.value);
    aside = moved.value;
  }
  const copy = aside?.copy ?? null;
  const saved = aside?.backup === true ? relative(dirname(stateDir), aside.copy) : null;
  const before: GuardBefore = {
    folder,
    copy,
    madeDir: aside?.madeDir ?? null,
    changesFolder: kind.value === null || copied,
    hooksPath: hooksPath.value,
  };
  const undo = (allowed = check) => putGuardBack(deps, stateDir, before, command, allowed);
  const installed = await installGuard(deps, stateDir, stateDir,
    expected === undefined ? undefined : { expected: null, command });
  if (!installed.ok) {
    const undone = await undo();
    if (undone.ok) {
      if (command !== commands.upgrade || !before.changesFolder) return installed;
      const restored = copied ? 'The old guard folder is back.' : 'The new guard folder was removed.';
      return err({ ...withErrorFacts(installed.error, [restored]), [guardRecovery]: restored });
    }
    const { state, cause } = undone.error;
    return err({ ...withErrorFacts(installed.error, [state], [visibleLine(cause.message)]), [guardRecovery]: state });
  }
  if (installed.value !== null) {
    // Leave the new folder alone. If we moved the old folder, keep its copy too.
    const remedy = copy === null ? installed.value.remedy
      : `The previous folder stays in ${visibleLine(saved ?? basename(copy))}. ${installed.value.remedy}`;
    return ok({ ...installed.value, remedy, ...(saved === null ? {} : { saved }) });
  }
  return ok({
    undo: async (allowed) => {
      const undone = await undo(allowed);
      return undone.ok ? undone : err(withErrorFacts(undone.error.cause, [undone.error.state]));
    },
    saved,
    keep: async () => {
      if (aside === null || aside.backup) return ok(undefined);
      const held = await check?.();
      if (held?.ok === false) return failure(`${held.error.message} The old guard folder stays in ${aside.copy}.`);
      const read = await readGuardFolder(deps, aside.copy);
      const same = read.ok ? await checkGuardSnapshot(deps, aside.copy, read.value, aside.snapshot, command) : read;
      if (!same.ok || !same.value) return failure(`Check the copy of the old guard folder at ${aside.copy}.`);
      return deps.fs.remove(aside.copy);
    },
  });
}

/** Whether one hook file is as the package writes it: a plain file with mode 755 and the text `expected`. */
const hookStateOf = async (deps: Deps, hook: string, name: string, expected: string): Promise<CliResult<GuardState>> => {
  const kind = await deps.fs.lstat(hook);
  if (!kind.ok) return kind;
  if (kind.value !== 'file') return off('hook-not-plain', `the hook file ${name} is a link or not a file`);
  const info = await deps.fs.statInfo(hook);
  if (!info.ok) return info;
  if (info.value?.mode !== stateGuard.hookMode) return off('hook-mode', `the hook file ${name} does not have mode ${stateGuard.hookMode.toString(8)}`);
  const length = Buffer.byteLength(expected, 'utf8');
  const differs = (): CliResult<GuardState> => off('hook-bytes', `the hook file ${name} differs from the text of the package`);
  // A file of another size differs, so only a file of the right size is read. A read that fails then is an error, not "off".
  if (info.value.size !== length) return differs();
  const text = await deps.fs.readTextLimited(hook, length);
  if (!text.ok) return text;
  return text.value === expected ? ok({ on: true }) : differs();
};

/**
 * Whether the guard of the state repo `stateDir` is on. It is on when all of these hold: the program path is known; the git folder is the
 * folder `.git` of the state folder; `core.hooksPath` (as git reads it, with every config level) is the guard folder; the guard folder is
 * a real folder that holds the hook files and nothing else; each hook file is a plain file with mode 755; and its bytes are the package
 * text for this program path. A missing hook file is off, so the install writes it again. Any other case is off, with the first reason
 * found, and with the remedy: the first cases are the ones that the install refuses (`repair` is `hand`: the program path, the git
 * folder, the faults of the guard folder), and they come before the setting and the files, because no install repairs the later cases
 * while one of them holds. A read that fails is an error, never "on". A moved package or a moved state folder is off until the guard
 * is installed again.
 */
export const guardStateOf = async (deps: Deps, stateDir: string): Promise<CliResult<GuardState>> => {
  const expected = guardHookText(deps.programArgv);
  if (!expected.ok) return offByHand('program-unknown', `${program} does not know the absolute path of its own program`);
  const gitDir = await ownGitFolderOf(deps, stateDir);
  if (!gitDir.ok) return gitDir;
  if (gitDir.value === null) {
    return offByHand('git-folder', `the git folder of ${dirs.state} is not the folder ${GIT_ENTRY} inside it`);
  }

  const folder = join(gitDir.value, stateGuard.folder);
  const read = await readGuardFolder(deps, folder);
  if (!read.ok) return read;
  if (read.value.kind === 'blocked') return offByHand(read.value.block.kind, `the guard folder ${folder} ${read.value.block.what}`);
  const configured = await stateConfigValue(deps, stateDir, stateGuard.hooksPathKey);
  if (!configured.ok) return configured;
  if (configured.value !== folder) {
    const found = configured.value === null ? 'is not set, not the guard folder' : 'names 1 path other than the guard folder';
    return off('hooks-path', `${stateGuard.hooksPathKey} ${found}`);
  }

  if (read.value.kind === 'missing') return off('folder-missing', `the guard folder ${folder} is missing`);
  const { names } = read.value;
  const missing = hookFiles.find((name) => !names.includes(name));
  if (missing !== undefined) return off('hook-missing', `the hook file ${missing} is missing`);
  if (names.length > hookFiles.length) return off('extra-entry', `the guard folder holds a file other than ${hookFiles.join(', ')}`);

  for (const name of hookFiles) {
    const state = await hookStateOf(deps, join(folder, name), name, expected.value);
    if (!state.ok || !state.value.on) return state;
  }
  return ok({ on: true });
};

/**
 * The guard of the state folder `stateDir` when it is off, or null when there is nothing to report. A folder with no `.git` entry is no
 * repo, so there is nothing to guard and no git command runs; the check of the state repo names that case where a command needs the
 * repo. Any other `.git` entry (a link, a git file, a folder) gets the full check. A read that fails is an error, never null.
 */
const guardOffOf = async (deps: Deps, stateDir: string): Promise<CliResult<GuardOff | null>> => {
  const entry = await deps.fs.lstat(join(stateDir, GIT_ENTRY));
  if (!entry.ok) return entry;
  if (entry.value === null) return ok(null);
  const state = await guardStateOf(deps, stateDir);
  if (!state.ok) return state;
  return ok(state.value.on ? null : state.value);
};

/**
 * The hooks of the state repo that stop running when the install points `core.hooksPath` at the guard folder, each as a short text
 * for a message. Git then runs only the hook files of the guard folder, so these stop: the hook files in the default hooks folder
 * (only while no setting names another folder), the hooks in the folder that another setting of `core.hooksPath` names (the local
 * config or a global or system config), and the entries of the guard folder that the install removes. It reads only and starts no hook.
 */
const stoppedHooksOf = async (deps: Deps, stateDir: string, gitDir: string): Promise<CliResult<string[]>> => {
  const guardFolder = join(gitDir, stateGuard.folder);
  const active = await stateConfigValue(deps, stateDir, stateGuard.hooksPathKey);
  if (!active.ok) return active;
  const stops: string[] = [];
  if (active.value === null) {
    const hooksFolder = join(gitDir, stateGuard.defaultHooksFolder);
    const kind = await deps.fs.lstat(hooksFolder);
    if (!kind.ok) return kind;
    if (kind.value === 'dir') {
      const names = await deps.fs.list(hooksFolder);
      if (!names.ok) return names;
      const label = join(dirs.state, GIT_ENTRY, stateGuard.defaultHooksFolder);
      const hooks = names.value.filter((name) => !name.endsWith(stateGuard.sampleSuffix)).slice(0, stateGuard.maxEntries);
      stops.push(...hooks.map((name) => join(label, name)));
    }
  } else if (active.value !== guardFolder) {
    stops.push(`the hooks in ${active.value}, which ${stateGuard.hooksPathKey} names`);
  }
  return ok(stops);
};

/**
 * What a tool that writes the guard does in the state folder: `current` when the guard is on or the folder is no repo, `install` when
 * the install repairs the guard, `unsupported` when only a person can repair it. An `install` carries `stops`, the hooks that stop
 * running because of it (`stoppedHooksOf`), so the tool can warn before it writes. The last case carries the cause and the step (the
 * install would stop with exit 4), so the tool warns and goes on with its other work.
 */
interface GuardInstall {
  readonly action: 'install';
  readonly stops: readonly string[];
  readonly replaces: readonly string[];
  readonly expected: GuardSnapshot;
}

export type GuardPlan = { readonly action: 'current' } | GuardInstall | GuardDeferral;

/**
 * The plan of a tool that writes the guard in the state folder `stateDir`. It reads only. A read that fails is an error. While the
 * delete guard of the node is off, the plan is `current`: no tool writes the hook or warns about it, and the installed hook stays.
 */
export const guardPlanOf = async (deps: Deps, stateDir: string, command: CommandName = commands.upgrade): Promise<CliResult<GuardPlan>> => {
  const found = await guardOffOf(deps, stateDir);
  // Only a hook that is not on asks for the guard value, so the plan of a hook that is on reads no value.
  if (!found.ok || found.value !== null) {
    if (!(await guardOn(deps, guardIds.deleteGuard, dirname(stateDir)))) return ok({ action: 'current' });
  }
  if (!found.ok) return found;
  if (found.value === null) return ok({ action: 'current' });
  const { repair, why, remedy } = found.value;
  if (repair === 'hand') return ok({ action: 'unsupported', why, remedy });
  const gitDir = await ownGitFolderOf(deps, stateDir);
  if (!gitDir.ok) return gitDir;
  if (gitDir.value === null) return ok(guardChanged(command));
  const folder = join(gitDir.value, stateGuard.folder);
  const read = await readGuardFolder(deps, folder);
  if (!read.ok) return read;
  if (read.value.kind === 'blocked') return ok(guardChanged(command));
  const expected = await snapshotOf(deps, folder, read.value, command);
  if (!expected.ok) return expected;
  const stops = await stoppedHooksOf(deps, stateDir, gitDir.value);
  if (!stops.ok) return stops;
  const text = guardHookText(deps.programArgv);
  if (!text.ok) return text;
  const entries = expected.value ?? [];
  const replaces = hookFiles.flatMap((name) => {
    const entry = entries.find((file) => file.name === name);
    return entry !== undefined && entry.info !== null && entry.text !== text.value ? [join(guardFolderLabel, name)] : [];
  });
  const extra = entries.filter(({ name }) => !hookFiles.includes(name)).map(({ name }) => join(guardFolderLabel, name));
  return ok({ action: 'install', stops: [...stops.value, ...extra], replaces, expected: expected.value });
};

/**
 * The warnings of a plan, for a tool that writes the guard (`init`, `upgrade`): for a guard that only a person can repair, the cause
 * and the step; for an install, one line that names the hooks that stop running (none when no hook stops). The tool shows them before
 * it writes, also in a dry run.
 */
export const guardAffectedPaths = (plan: GuardPlan): number =>
  plan.action === 'install' ? plan.replaces.length + plan.stops.length : 0;

export const guardPlanWarnings = (plan: GuardPlan, showNames = true): readonly string[] => {
  switch (plan.action) {
    case 'current':
      return [];
    case 'unsupported':
      return [`The delete guard of ${dirs.state} is off, and ${program} can not write it: ${plan.why}. ${plan.remedy}`];
    case 'install': {
      const count = guardAffectedPaths(plan);
      if (count === 0) return [];
      const ending = `Git runs only the hooks of ${guardFolderLabel}, and ${program} runs no other hook.`;
      if (!showNames) return [`The delete guard replaces or stops ${count === 1 ? '1 path' : `${count} paths`}. ${ending}`];
      const files = [...plan.replaces, ...plan.stops];
      const { maxShownStops } = stateGuard;
      const shown = files.slice(0, maxShownStops).map(visibleLine).join(', ');
      const rest = files.length > maxShownStops ? ` and ${files.length - maxShownStops} more` : '';
      const lead = plan.replaces.length === 0
        ? `These hooks of ${dirs.state} stop running when ${program} writes the delete guard`
        : `These files change or stop running when ${program} writes the delete guard`;
      return [
        `${lead}: ${shown}${rest}. ${ending}`,
      ];
    }
    default: {
      const unreachable: never = plan;
      return unreachable;
    }
  }
};

/**
 * The warning line for a command that only warns about the guard of the state folder `stateDir` (`doctor` and `start`), or null when
 * the guard is on, the folder has no repo or the delete guard of the node is off. An off guard names its reason and the remedy. A
 * read that fails gives a line too: the guard is then not known to be on, and the command goes on.
 */
export const guardWarning = async (deps: Deps, stateDir: string): Promise<string | null> => {
  const found = await guardOffOf(deps, stateDir);
  if (!found.ok || found.value !== null) {
    if (!(await guardOn(deps, guardIds.deleteGuard, dirname(stateDir)))) return null;
  }
  if (!found.ok) return `The delete guard of ${dirs.state} is not checked: ${found.error.message}`;
  return found.value === null ? null : `The delete guard of ${dirs.state} is off: ${found.value.why}. ${found.value.remedy}`;
};

/**
 * Stop (exit 4) when the guard is off, with the remedy that repairs it: `factory upgrade` where the install repairs the guard, the
 * step by hand where it does not. A tool that commits to the state repo asks this before it writes. It reads only. While the delete
 * guard of the node is off, the hook is not needed, and nothing stops.
 */
export const requireGuardOn = async (deps: Deps, stateDir: string): Promise<CliResult<void>> => {
  const state = await guardStateOf(deps, stateDir);
  if (!state.ok || !state.value.on) {
    if (!(await guardOn(deps, guardIds.deleteGuard, dirname(stateDir)))) return ok(undefined);
  }
  if (!state.ok) return state;
  return state.value.on ? ok(undefined) : safetyRefusal(`the delete guard of ${dirs.state} is off: ${state.value.why}`, state.value.remedy);
};
