import { basename, join, relative } from 'node:path';
import { sha256Hex } from '../blocks/managed.js';
import { asSentence, failure, withErrorFacts, type CliResult } from '../cli/errors.js';
import {
  ensureHookSettings,
  hookSettingsPlaceOf,
  textAfterUserChange,
  type HookSettingsOutcome,
  type HookSettingsTarget,
  type SettingsWrite,
} from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { err, ok } from '../core/result.js';
import { capitalize, commandLines, commandText, dirs, maxFileBytes, program, roles } from '../names.js';
import {
  listWorkerRecords,
  readCheckedFile,
  setWorkerSettings,
  workersInFolder,
  type FolderWorkerRecord,
  type SettingsFacts,
} from '../workers/registry.js';
import { keepText, settingsSuffix } from './kept-texts.js';
import { layoutOf, workerPathsOf } from './layout.js';
import { withStateLock } from './state-lock.js';

/**
 * The write of the hook settings of one session folder, for each command that sets up or starts a session. The old text of a
 * settings file goes into the backups folder of the node before the write replaces a value of the user. For a folder of the user,
 * the record of one worker of the folder also keeps the facts that let the last dismiss give the file back.
 */

/** The settings of one session folder, and the worker of that folder, or null for the coordinator. */
export interface SessionSettings extends Omit<HookSettingsTarget, 'folderWorker' | 'writtenIdle'> {
  readonly workerId: string | null;
  readonly folderRecord?: FolderWorkerRecord;
}

/** The old text of a settings file that a write kept: its path relative to the home, and the line that names it. */
export interface KeptSettings {
  readonly path: string;
  readonly line: string;
}

/** The settings of the coordinator folder of a node. */
export const coordinatorSettingsOf = (home: string, command: string, idleCompaction: boolean): SessionSettings =>
  ({ home, folder: layoutOf(home).coordinatorDir, command, idleCompaction, workerId: null });

/** Keep a text of the settings file of a session folder as a new backup, and give its path. */
const keepSettings = (
  deps: Deps, home: string, workerId: string | null, text: string, command: string, retry?: true,
): Promise<CliResult<string>> => keepText(deps, home, settingsSuffix(workerId), text, command, undefined, retry);

/** The text of the settings backup with this name. */
export const readSettingsBackup = async (deps: Deps, home: string, name: string): Promise<CliResult<string>> => {
  const { stateDir, backupsDir } = layoutOf(home);
  const path = join(backupsDir, name);
  const read = await readCheckedFile(
    deps,
    [{ path: stateDir, what: 'the state folder' }, { path: backupsDir, what: `the ${dirs.backups} folder` }],
    { path, what: 'the backup' },
    maxFileBytes,
    'fatal',
  );
  if (!read.ok) return read;
  if (read.value.state === 'text') return ok(read.value.text);
  return failure(read.value.state === 'absent' ? `the backup ${path} is gone` : `cannot read the backup ${path}: ${read.value.reason}`);
};

/** The facts of a write. A text in `before` is not in a backup yet. */
export type NewSettingsFacts = Omit<SettingsFacts, 'before'> & { readonly before: SettingsFacts['before'] | { readonly text: string } };

/**
 * Let the record hold these facts. A text in them goes into a new backup of the worker first, so a record never names a backup
 * that is not there. The value is the path of that backup, or null when the facts hold no text.
 */
export const recordSettings = async (
  deps: Deps, home: string, record: FolderWorkerRecord, facts: NewSettingsFacts, command: string, retry?: true,
): Promise<CliResult<string | null>> => {
  const { before } = facts;
  if (!('text' in before)) {
    const saved = await setWorkerSettings(deps, home, record, { ...facts, before });
    return saved.ok ? ok(null) : saved;
  }
  const kept = await keepSettings(deps, home, record.id, before.text, command, retry);
  if (!kept.ok) return kept;
  const saved = await setWorkerSettings(deps, home, record, { ...facts, before: { backup: basename(kept.value) } });
  return saved.ok ? kept : err(withErrorFacts(saved.error, [`A copy of the file is in ${kept.value}.`]));
};

/**
 * What the file was before factory, when somebody changed it after the last write. Its entries of factory do not count, so a
 * later value of the user is kept. With an old text that cannot be read, the file of now is kept, with one warning.
 */
const beforeAfterChange = async (
  deps: Deps, { home, folder, command }: HookSettingsTarget, held: SettingsFacts, text: string,
): Promise<NewSettingsFacts['before']> => {
  const { file } = hookSettingsPlaceOf(folder);
  const name = 'backup' in held.before ? held.before.backup : null;
  const prior = name === null ? ok('{}') : await readSettingsBackup(deps, home, name);
  const rest = prior.ok
    ? textAfterUserChange({ text, file }, { text: prior.value, file: name ?? file }, held.idle, command)
    : prior;
  if (!rest.ok) {
    deps.warn(`${asSentence(rest.error.message)} ${capitalize(program)} keeps a copy of ${file} as it is now.`);
    return { text };
  }
  return rest.value === null ? held.before : { text: rest.value };
};

/** What the record must hold as the file before factory, when a write finds `text` there, or no file (null). */
const beforeOf = async (
  deps: Deps, target: HookSettingsTarget, held: SettingsFacts | undefined, text: string | null,
): Promise<CliResult<NewSettingsFacts['before']>> => {
  if (text === null) {
    // A folder `.claude` that factory made stays its folder, also when the write that made it did not finish.
    if (held !== undefined && 'made' in held.before && held.before.made === 'folder') return ok(held.before);
    const found = await deps.fs.stat(hookSettingsPlaceOf(target.folder).claudeFolder);
    return found.ok ? ok({ made: found.value === null ? 'folder' : 'file' }) : found;
  }
  if (held === undefined) return ok({ text });
  return ok(sha256Hex(text) === held.sha256 ? held.before : await beforeAfterChange(deps, target, held, text));
};

/**
 * The step before a write into a folder of the user: the backup, then the record of the holder, then the file. So a write that
 * stops after this step leaves facts that a later run and a dismiss can use. The value is the path of the backup that holds the
 * replaced values, or the path of a new backup. Each attempt uses the facts from before this call, not the facts of an attempt
 * that did not write the settings file.
 */
const recordFolderWrite = (deps: Deps, target: HookSettingsTarget, holder: FolderWorkerRecord) =>
  async ({ old, next, replaced, retry }: SettingsWrite): Promise<CliResult<string | null>> => {
    const before = await beforeOf(deps, target, holder.settings, old);
    if (!before.ok) return before;
    const facts = { before: before.value, sha256: sha256Hex(next), idle: target.idleCompaction };
    const kept = await recordSettings(deps, target.home, holder, facts, target.command, retry);
    if (!kept.ok || kept.value !== null || replaced.length === 0 || !('backup' in before.value)) return kept;
    return ok(join(layoutOf(target.home).backupsDir, before.value.backup));
  };

/**
 * The write into a folder of the user, under the state lock, as a dismiss runs: the records are read again there, so a dismiss
 * of a worker of the folder runs before the write or after it. The holder of the facts is the worker of the folder whose record
 * has them, and else the worker of this write.
 */
const writeFolderSettings = (
  deps: Deps, target: HookSettingsTarget, worker: FolderWorkerRecord,
): Promise<CliResult<HookSettingsOutcome>> =>
  withStateLock(deps, layoutOf(target.home), async () => {
    const listed = await listWorkerRecords(deps, target.home);
    if (!listed.ok) return listed;
    const inFolder = workersInFolder(deps, listed.value.workers, worker.folder);
    const now = inFolder.find(({ id, folder, createdAt }) => id === worker.id && folder === worker.folder && createdAt === worker.createdAt);
    if (now === undefined) {
      const { recordFile } = workerPathsOf(target.home, worker.id);
      return failure(`cannot write the settings of the ${roles.worker} ${worker.id}: ${recordFile} changed or is gone`);
    }
    const holder = inFolder.find(({ settings }) => settings !== undefined) ?? now;
    return ensureHookSettings(deps, {
      ...target, folderWorker: true, dryRun: false,
      ...(holder.settings === undefined ? {} : { writtenIdle: holder.settings.idle }),
      beforeWrite: recordFolderWrite(deps, target, holder),
    });
  });

/** Write the hook settings of one session folder, and keep before the write what the folder needs. */
export const ensureSessionSettings = async (
  deps: Deps, settings: SessionSettings, dryRun: boolean, onlyWithHooks?: true,
): Promise<CliResult<HookSettingsOutcome>> => {
  const { folderRecord, workerId, ...target } = settings;
  const preview = { dryRun, ...(onlyWithHooks === true ? { onlyWithHooks } : {}) };
  if (folderRecord !== undefined) {
    // A dry run writes nothing, so it needs no lock and keeps nothing.
    return dryRun
      ? ensureHookSettings(deps, { ...target, ...preview, folderWorker: true, beforeWrite: async () => ok(null) })
      : writeFolderSettings(deps, target, folderRecord);
  }
  const outcome = await ensureHookSettings(deps, {
    ...target, ...preview, ...(workerId === null ? {} : { workCopy: true }),
    beforeWrite: async ({ old, replaced, retry }) =>
      old === null || replaced.length === 0 ? ok(null) : keepSettings(deps, target.home, workerId, old, target.command, retry),
  });
  if (outcome.ok && outcome.value.kind === 'not-written') {
    deps.warn(`No ${program} hooks for ${roles.worker} ${workerId}. Set the settings link to a target in the work copy. ` +
      `If its pane is open, run "${commandText(commandLines.workerStop)} ${workerId}". Run "${commandText(commandLines.workerResume)} ${workerId}".`);
  }
  return outcome;
};

/** The old text that a write kept, or null when the write replaced no value of the user. */
export const keptSettingsOf = (home: string, outcome: HookSettingsOutcome): KeptSettings | null => {
  if (outcome.kind !== 'written' || outcome.kept === undefined) return null;
  const path = relative(home, outcome.kept.path);
  return { path, line: `Replaced your value of ${outcome.kept.replaced.join(' and ')} in ${outcome.file}. Kept the old file in ${path}.` };
};

/** Bring the settings of one session folder up to date. The change shows before the write, and a line names a kept text after it. */
export const settleSessionSettings = async (deps: Deps, settings: SessionSettings, dryRun = false): Promise<CliResult<HookSettingsOutcome>> => {
  const outcome = await ensureSessionSettings(deps, settings, dryRun);
  if (!outcome.ok) return outcome;
  const kept = keptSettingsOf(settings.home, outcome.value);
  if (kept !== null) deps.warn(kept.line);
  return outcome;
};
