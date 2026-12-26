import { join } from 'node:path';
import { asSentence, failure, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import { hookSettingsPlaceOf, planGiveBack, writeGiveBack, type GiveBackPlan, type GiveBackRequest } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { err, ok } from '../core/result.js';
import type { PaneRow } from '../launch/tmux.js';
import { commands, commandText, dirs, dismissStopCases, flags, flagText, maxFileBytes, program, roles } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { keepSettings } from '../state/session-settings.js';
import { withStateLock } from '../state/state-lock.js';
import { dismissLine, stoppedStep } from './dismiss.js';
import { requireWorkerFolder } from './folder.js';
import { removeLastSeen } from './last-seen.js';
import {
  listWorkerRecords,
  readCheckedFile,
  removeWorkerRecord,
  requireRecord,
  workersInFolder,
  type FolderWorkerRecord,
  type InvalidWorker,
} from './registry.js';
import { stopWorker, type StopOutcome } from './stop.js';

/**
 * The dismiss of a worker with a folder of the user. Factory did not make that folder, so this path removes, moves and empties
 * nothing there, and it runs no git command. It ends the pane, gives back the status line and the idle compaction value in the
 * settings file, and removes the record of the worker as the last step.
 */

/** What the dismiss does with the two values of the user in the settings file of the folder. */
export type GiveBack =
  /** The folder, the settings file or the backup failed a check: nothing is written below the folder. */
  | { readonly kind: 'untouched'; readonly reason: string }
  /** There is nothing to give back now: no backup, or another worker can use the folder. */
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'values'; readonly plan: GiveBackPlan; readonly request: GiveBackRequest };

export interface FolderDismissPlan {
  readonly folder: string;
  readonly settingsFile: string;
  /** True when something is at the path of the folder. False also for a path that cannot be checked. */
  readonly folderThere: boolean;
  /** The path of the backup that the record names, or null for no name and for a backup that is gone. */
  readonly backup: string | null;
  /** The other worker of the folder that gets a copy of the backup, with the text of the copy, or null. */
  readonly heir: { readonly worker: FolderWorkerRecord; readonly text: string } | null;
  /** Why the other worker can get no copy, or null. */
  readonly copyFault: string | null;
  readonly giveBack: GiveBack;
}

/** Why no value is given back while another worker can use the folder, or null. A record that cannot be read can name the folder. */
const sharedReason = (others: readonly FolderWorkerRecord[], unread: readonly InvalidWorker[]): string | null => {
  if (others.length > 0) {
    const ids = others.map(({ id }) => id).join(', ');
    return others.length === 1 ? `the ${roles.worker} ${ids} uses this folder too` : `the ${roles.worker}s ${ids} use this folder too`;
  }
  if (unread.length === 0) return null;
  return `cannot read the record of ${unread.map(({ name }) => name).join(', ')}, so another ${roles.worker} can use this folder`;
};

/** The text of the backup, read with no link in its path. */
const readBackup = async (deps: Deps, home: string, path: string): Promise<CliResult<string>> => {
  const { stateDir, backupsDir } = layoutOf(home);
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

/** The checks of the folder, of the settings file and of the backup, and the change that the give back makes. It writes nothing. */
const giveBackOf = async (
  deps: Deps, home: string, config: FactoryConfig, record: FolderWorkerRecord, shared: string | null,
): Promise<GiveBack> => {
  const untouched = (error: CliError): GiveBack => ({ kind: 'untouched', reason: error.message });
  const checked = await requireWorkerFolder(deps, home, record, dismissLine(record.id));
  if (!checked.ok) return untouched(checked.error);
  const { file } = hookSettingsPlaceOf(record.folder);
  const found = await deps.fs.lstat(file);
  if (!found.ok) return untouched(found.error);
  if (found.value === null) return { kind: 'untouched', reason: `the settings file ${file} is gone` };
  if (shared !== null) return { kind: 'none', reason: shared };
  if (record.settingsBackup === undefined) {
    return { kind: 'none', reason: `${program} kept no backup of the settings file for the ${roles.worker} ${record.id}` };
  }
  const oldFile = join(layoutOf(home).backupsDir, record.settingsBackup);
  const text = await readBackup(deps, home, oldFile);
  if (!text.ok) return untouched(text.error);
  const request: GiveBackRequest = {
    home,
    folder: record.folder,
    command: `${dismissLine(record.id)} ${flagText(flags.yes)}`,
    idleCompaction: config.core.session.idle_compaction,
  };
  const plan = await planGiveBack(deps, request, { text: text.value, file: oldFile });
  return plan.ok ? { kind: 'values', plan: plan.value, request } : untouched(plan.error);
};

/**
 * What a dismiss of this worker does with the folder. It reads only. While another record names the folder, or a record cannot be
 * read, nothing is given back. Another worker of the folder that has no backup then gets a copy of this one, so a record names the
 * old values of the user. A record names only a backup of its own worker, so the file itself does not change hands.
 */
export const planFolderDismiss = async (
  deps: Deps, home: string, config: FactoryConfig, record: FolderWorkerRecord,
): Promise<CliResult<FolderDismissPlan>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  const others = workersInFolder(deps, listed.value.workers, record.folder).filter(({ id }) => id !== record.id);
  const folder = await deps.fs.lstat(record.folder);
  let backup: string | null = null;
  if (record.settingsBackup !== undefined) {
    const path = join(layoutOf(home).backupsDir, record.settingsBackup);
    const found = await deps.fs.lstat(path);
    if (!found.ok) return found;
    backup = found.value === null ? null : path;
  }
  const next = backup === null ? undefined : others.find((other) => other.settingsBackup === undefined);
  const copied = next === undefined || backup === null ? null : await readBackup(deps, home, backup);
  return ok({
    folder: record.folder,
    settingsFile: hookSettingsPlaceOf(record.folder).file,
    folderThere: folder.ok && folder.value !== null,
    backup,
    heir: next !== undefined && copied?.ok === true ? { worker: next, text: copied.value } : null,
    copyFault: next !== undefined && copied?.ok === false
      ? `the ${roles.worker} ${next.id} gets no copy of the backup: ${copied.error.message}`
      : null,
    giveBack: await giveBackOf(deps, home, config, record, sharedReason(others, listed.value.invalid)),
  });
};

export interface FolderFreeRequest {
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  readonly config: FactoryConfig;
  readonly workerId: string;
  /** The list of the panes of the session that the command read once, or null when no session runs. */
  readonly panes: readonly PaneRow[] | null;
  /** The session whose last-seen line this worker owns, or null when no line is known to be its own. */
  readonly lineSession: string | null;
  /** The check that runs under the state lock, after the pane ended and before the first change. The check takes no lock. */
  readonly beforeRemoval: () => Promise<CliResult<void>>;
}

export interface FreedFolderWorker {
  readonly stopped: StopOutcome;
  /** The plan that the free used: read under the state lock. */
  readonly plan: FolderDismissPlan;
  /** The path of the copy of the backup that another worker got, or null. */
  readonly copy: string | null;
}

/** The same error with what is done and what is left. A second run does the steps that are left. */
const withStepsLeft = (error: CliError, workerId: string, done: readonly string[], left: readonly string[]): CliError => ({
  ...error,
  message: `${asSentence(error.message)} ${done.length === 0 ? 'Nothing was done' : `Done before this fault: ${done.join(', ')}`}. Left: ${left.join(', and ')}.`,
  hint: error.hint ?? `Run "${commandText(`${dismissLine(workerId)} ${flagText(flags.yes)}`)}" again.`,
});

/**
 * Frees a worker with a folder after every check passed. In order: the pane ends (`stopWorker`). Then, under the state lock, so
 * that no launch writes the settings of a folder between the steps: the check of the request; another worker of the folder gets a
 * copy of the backup; the values of the user are given back; the last-seen line and the record folder are deleted. A step that
 * fails stops the free, and the record stays.
 */
export const freeFolderWorker = async (deps: Deps, request: FolderFreeRequest): Promise<CliResult<FreedFolderWorker>> => {
  const { home, session, config, workerId, panes, lineSession, beforeRemoval } = request;
  const giveBackStep = 'give back the values of the user';
  const recordStep = `delete the record of the ${roles.worker} ${workerId}`;
  const done: string[] = [];
  const stopped: CliResult<StopOutcome> =
    panes === null
      ? ok({ kind: 'no-pane' })
      : await stopWorker(deps, {
          home, session, workerId, panes, allowed: dismissStopCases, again: dismissLine(workerId),
        });
  if (!stopped.ok) return err(withStepsLeft(stopped.error, workerId, done, ['end the pane', giveBackStep, recordStep]));
  done.push(...stoppedStep(stopped.value));
  let left = [giveBackStep, recordStep];
  const steps = async (): Promise<CliResult<Omit<FreedFolderWorker, 'stopped'>>> => {
    const checked = await beforeRemoval();
    if (!checked.ok) return checked;
    const current = await requireRecord(deps, home, workerId, commandText(commands.dismiss));
    if (!current.ok) return current;
    const record = current.value;
    if (record.folder === undefined) return failure(`the record of the ${roles.worker} ${workerId} changed`);
    const planned = await planFolderDismiss(deps, home, config, record);
    if (!planned.ok) return planned;
    const { heir, giveBack } = planned.value;
    let copy: string | null = null;
    if (heir !== null) {
      const kept = await keepSettings(deps, {
        home, folder: heir.worker.folder, workerId: heir.worker.id, folderRecord: heir.worker,
        command: `${dismissLine(workerId)} ${flagText(flags.yes)}`, idleCompaction: config.core.session.idle_compaction,
      }, heir.text);
      if (!kept.ok) return kept;
      copy = kept.value;
      done.push(`put a copy of the backup in ${copy} for the ${roles.worker} ${heir.worker.id}`);
    }
    if (giveBack.kind === 'values' && giveBack.plan.givenBack.length > 0) {
      const written = await writeGiveBack(deps, giveBack.request, giveBack.plan);
      if (!written.ok) return written;
      done.push(`gave back your value of ${giveBack.plan.givenBack.join(' and ')}`);
    }
    left = [recordStep];
    if (lineSession !== null) {
      const line = await removeLastSeen(deps, home, lineSession);
      if (!line.ok) return line;
      done.push('deleted the last-seen line');
    }
    const removed = await removeWorkerRecord(deps, home, workerId);
    return removed.ok ? ok({ plan: planned.value, copy }) : removed;
  };
  const result = await withStateLock(deps, layoutOf(home), steps);
  return result.ok
    ? ok({ stopped: stopped.value, ...result.value })
    : err(withStepsLeft(result.error, workerId, done, left));
};
