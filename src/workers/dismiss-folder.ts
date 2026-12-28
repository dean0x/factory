import { join } from 'node:path';
import { failure, type CliError, type CliResult } from '../cli/errors.js';
import {
  applySettingsReturn,
  hookSettingsPlaceOf,
  planSettingsReturn,
  type BeforeFactory,
  type ReturnDone,
  type ReturnPlan,
  type ReturnRequest,
} from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, commandText, program, roles } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { readSettingsBackup, recordSettings } from '../state/session-settings.js';
import {
  dismissLine,
  dismissYesLine,
  endAndFree,
  movedStep,
  moveStep,
  recordStep,
  removeLineAndRecord,
  type FreeRequest,
  type Progress,
} from './dismiss.js';
import { requireWorkerFolder } from './folder.js';
import {
  listWorkerRecords,
  requireRecord,
  workersInFolder,
  type FolderWorkerRecord,
  type InvalidWorker,
  type SettingsFacts,
} from './registry.js';
import type { StopOutcome } from './stop.js';
import { moveWorkerFiles, type KeptFiles } from './worker-files.js';

/**
 * The dismiss of a worker with a folder of the user. Factory did not make that folder, so this path removes nothing there that
 * factory did not make, moves and empties nothing, and runs no git command there. It ends the pane, takes factory out of the
 * settings file when no other worker can use the folder, moves the inbox and the notes away, and removes the record of the worker.
 * With another worker in the folder, that worker gets the facts of the settings file, so the last dismiss gives the file back.
 */

/** What the dismiss does with the settings file of the folder. */
export type SettingsReturn =
  /** The folder, the settings file or the backup failed a check: nothing is written below the folder. */
  | { readonly kind: 'untouched'; readonly reason: string }
  /** There is nothing to do with the file now: no facts, or another worker can use the folder. */
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'return'; readonly plan: ReturnPlan; readonly request: ReturnRequest };

export interface FolderDismissPlan {
  readonly folder: string;
  readonly settingsFile: string;
  /** True when something is at the path of the folder. False also for a path that cannot be checked. */
  readonly folderThere: boolean;
  /** The path of the backup that the record names, or null for no name and for a backup that is gone. */
  readonly backup: string | null;
  /** True when the dismiss removes that backup: the return uses it up (`usesBackup`), or another worker holds a copy. */
  readonly backupSpent: boolean;
  /** The other worker of the folder that gets the facts, with the text of the backup for its own copy, or null. */
  readonly heir: { readonly worker: FolderWorkerRecord; readonly facts: SettingsFacts; readonly text: string | null } | null;
  /** Why the other worker can get no facts, or null. */
  readonly copyFault: string | null;
  readonly settings: SettingsReturn;
}

/** Why the file stays as it is while another worker can use the folder, or null. A record that cannot be read can name the folder. */
const sharedReason = (others: readonly FolderWorkerRecord[], unread: readonly InvalidWorker[]): string | null => {
  if (others.length > 0) {
    const ids = others.map(({ id }) => id).join(', ');
    return others.length === 1 ? `the ${roles.worker} ${ids} uses this folder too` : `the ${roles.worker}s ${ids} use this folder too`;
  }
  if (unread.length === 0) return null;
  return `cannot read the record of ${unread.map(({ name }) => name).join(', ')}, so another ${roles.worker} can use this folder`;
};

/**
 * True when the return uses up the backup: the old text is in the file again, or the write gives back each replaced value and no
 * value of the user stands in its place.
 */
const usesBackup = ({ state, write, stays }: ReturnPlan): boolean =>
  state === 'as-before' || (state === 'changed' && write !== null && stays.length === 0);

/** What the facts say that the file was before factory. A backup that cannot be read is a failure. */
const beforeFactoryOf = async (deps: Deps, home: string, { before }: SettingsFacts): Promise<CliResult<BeforeFactory>> => {
  if ('made' in before) return ok({ kind: 'no-file', madeFolder: before.made === 'folder' });
  const text = await readSettingsBackup(deps, home, before.backup);
  return text.ok ? ok({ kind: 'text', text: text.value, file: join(layoutOf(home).backupsDir, before.backup) }) : text;
};

/** The checks of the folder, of the settings file and of the backup, and the change that takes factory out. It writes nothing. */
const settingsReturnOf = async (deps: Deps, home: string, record: FolderWorkerRecord, shared: string | null): Promise<SettingsReturn> => {
  if (shared !== null) return { kind: 'none', reason: shared };
  const facts = record.settings;
  if (facts === undefined) {
    return { kind: 'none', reason: `${program} recorded no write of the settings file for the ${roles.worker} ${record.id}` };
  }
  const untouched = (error: CliError): SettingsReturn => ({ kind: 'untouched', reason: error.message });
  const checked = await requireWorkerFolder(deps, record, dismissLine(record.id));
  if (!checked.ok) return untouched(checked.error);
  const before = await beforeFactoryOf(deps, home, facts);
  if (!before.ok) return untouched(before.error);
  const request: ReturnRequest = { home, folder: record.folder, command: dismissYesLine(record.id) };
  const plan = await planSettingsReturn(deps, request, before.value, facts);
  return plan.ok ? { kind: 'return', plan: plan.value, request } : untouched(plan.error);
};

/**
 * What a dismiss of this worker does with the folder. It reads only. While another record names the folder, or a record cannot be
 * read, the settings file stays. When this worker holds the facts and no other worker of the folder does, one of them gets the
 * facts, with a backup of its own, because a record names only a backup of its own worker.
 */
export const planFolderDismiss = async (deps: Deps, home: string, record: FolderWorkerRecord): Promise<CliResult<FolderDismissPlan>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  const others = workersInFolder(deps, listed.value.workers, record.folder).filter(({ id }) => id !== record.id);
  const folder = await deps.fs.lstat(record.folder);
  const facts = record.settings;
  const name = facts !== undefined && 'backup' in facts.before ? facts.before.backup : null;
  let backup: string | null = null;
  if (name !== null) {
    const path = join(layoutOf(home).backupsDir, name);
    const found = await deps.fs.lstat(path);
    if (!found.ok) return found;
    backup = found.value === null ? null : path;
  }
  let heir: FolderDismissPlan['heir'] = null;
  let copyFault: string | null = null;
  const [next] = others;
  if (facts !== undefined && next !== undefined && others.every(({ settings }) => settings === undefined)) {
    const text = name === null ? ok(null) : await readSettingsBackup(deps, home, name);
    if (text.ok) heir = { worker: next, facts, text: text.value };
    else copyFault = `the ${roles.worker} ${next.id} gets no copy of the backup: ${text.error.message}`;
  }
  const settings = await settingsReturnOf(deps, home, record, sharedReason(others, listed.value.invalid));
  return ok({
    folder: record.folder,
    settingsFile: hookSettingsPlaceOf(record.folder).file,
    folderThere: folder.ok && folder.value !== null,
    backup,
    backupSpent: backup !== null && (heir !== null || (settings.kind === 'return' && usesBackup(settings.plan))),
    heir,
    copyFault,
    settings,
  });
};

export interface FreedFolderWorker {
  readonly stopped: StopOutcome;
  /** The plan that the free used: read under the state lock. */
  readonly plan: FolderDismissPlan;
  /** The path of the copy of the backup that another worker got, or null. */
  readonly copy: string | null;
  /** What happened with the folder `.claude`, or null when the free did not touch the folder. */
  readonly returned: ReturnDone | null;
  /** Where the inbox and the notes are now, or null when the worker had no such file. */
  readonly kept: KeptFiles | null;
  /** Why a backup that is spent stays, or null. */
  readonly backupFault: string | null;
}

/** The step that a return of the settings file has done, or none when it changed nothing. */
const returnedStep = ({ write, remove, givenBack }: ReturnPlan): readonly string[] => {
  if (write === null && !remove) return [];
  return [givenBack.length === 0 ? `took ${program} out of the settings file` : `gave back your value of ${givenBack.join(' and ')}`];
};

/**
 * Frees a worker with a folder. In order: the pane ends. Then, under the state lock, so that no launch writes the settings of a
 * folder between the steps: another worker of the folder gets the facts and a copy of the backup; factory goes out of the settings
 * file; the inbox and the notes move away; the last-seen line and the record folder are deleted; a spent backup is removed. A step
 * that fails stops the free, and the record stays. A backup that stays is a warning.
 */
export const freeFolderWorker = async (deps: Deps, request: FreeRequest): Promise<CliResult<FreedFolderWorker>> => {
  const { home, workerId } = request;
  const last = recordStep(workerId);
  const steps = async (progress: Progress): Promise<CliResult<Omit<FreedFolderWorker, 'stopped'>>> => {
    const current = await requireRecord(deps, home, workerId, commandText(commands.dismiss));
    if (!current.ok) return current;
    const record = current.value;
    if (record.folder === undefined) return failure(`the record of the ${roles.worker} ${workerId} changed`);
    const planned = await planFolderDismiss(deps, home, record);
    if (!planned.ok) return planned;
    const { heir, settings, backup } = planned.value;
    let plan = planned.value;
    let copy: string | null = null;
    if (heir !== null) {
      const facts = heir.text === null ? heir.facts : { ...heir.facts, before: { text: heir.text } };
      const given = await recordSettings(deps, home, heir.worker, facts, dismissYesLine(workerId));
      if (!given.ok) return given;
      copy = given.value;
      progress.done.push(copy === null
        ? `gave the facts of the settings file to the ${roles.worker} ${heir.worker.id}`
        : `put a copy of the backup in ${copy} for the ${roles.worker} ${heir.worker.id}`);
    }
    let returned: ReturnDone | null = null;
    if (settings.kind === 'return') {
      const applied = await applySettingsReturn(deps, settings.request, settings.plan);
      if (!applied.ok) return applied;
      returned = applied.value;
      plan = { ...plan, settings: { ...settings, plan: returned.plan }, backupSpent: backup !== null && usesBackup(returned.plan) };
      progress.done.push(...returnedStep(returned.plan));
    }
    progress.left = [moveStep, last];
    const moved = await moveWorkerFiles(deps, home, workerId);
    if (!moved.ok) return moved;
    progress.done.push(...movedStep(moved.value));
    progress.left = [last];
    const removed = await removeLineAndRecord(deps, home, workerId, progress);
    if (!removed.ok) return removed;
    const gone = backup === null || !plan.backupSpent ? ok(undefined) : await deps.fs.removeFile(backup);
    return ok({ plan, copy, returned, kept: moved.value, backupFault: gone.ok ? null : gone.error.message });
  };
  const freed = await endAndFree(deps, request, ['give back the settings file', moveStep, last], steps);
  return freed.ok ? ok({ stopped: freed.value.stopped, ...freed.value.value }) : freed;
};
