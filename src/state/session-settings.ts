import { basename, relative } from 'node:path';
import { withErrorFacts, type CliResult } from '../cli/errors.js';
import { ensureHookSettings, type HookSettingsOutcome, type HookSettingsTarget } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { err, ok } from '../core/result.js';
import { readOwnLastSeen } from '../workers/last-seen.js';
import { listWorkerRecords, setWorkerSettingsBackup, workersInFolder, type FolderWorkerRecord } from '../workers/registry.js';
import { keepText, settingsSuffix } from './kept-texts.js';
import { layoutOf } from './layout.js';

/**
 * The write of the hook settings of one session folder, for each command that sets up or starts a session. The old text of a
 * settings file goes into the backups folder of the node before the write replaces a value of the user.
 */

/** The settings of one session folder, and the worker of that folder, or null for the coordinator. */
export interface SessionSettings extends Omit<HookSettingsTarget, 'folderWorker' | 'hooksLeftOver'> {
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

/** Keep a text of the settings file of a session folder as a new backup. A folder record that names no backup gets its name. */
export const keepSettings = async (deps: Deps, target: SessionSettings, text: string): Promise<CliResult<string>> => {
  const { home, command, workerId, folderRecord } = target;
  const kept = await keepText(deps, home, settingsSuffix(workerId), text, command);
  if (!kept.ok || folderRecord === undefined || folderRecord.settingsBackup !== undefined) return kept;
  const saved = await setWorkerSettingsBackup(deps, home, folderRecord, basename(kept.value));
  return saved.ok ? kept : err(withErrorFacts(saved.error, [`A copy of the file is in ${kept.value}.`]));
};

/**
 * True when the hooks of the program in the settings file of a folder prove nothing about its values: no worker of the folder had a
 * session or kept a backup. A dismiss leaves the hooks there and gives the values of the user back.
 */
const hooksLeftOverIn = async (deps: Deps, home: string, folder: string): Promise<CliResult<boolean>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  for (const record of workersInFolder(deps, listed.value.workers, folder)) {
    if (record.settingsBackup !== undefined) return ok(false);
    const seen = await readOwnLastSeen(deps, home, record.id);
    if (!seen.ok) return seen;
    if (seen.value.state === 'valid') return ok(false);
  }
  return ok(true);
};

/** Write the hook settings of one session folder, and keep the old text and the first backup name before the write. */
export const ensureSessionSettings = async (
  deps: Deps, settings: SessionSettings, dryRun: boolean,
): Promise<CliResult<HookSettingsOutcome>> => {
  const { folderRecord, workerId: _workerId, ...target } = settings;
  const leftOver = folderRecord === undefined ? ok(false) : await hooksLeftOverIn(deps, target.home, target.folder);
  if (!leftOver.ok) return leftOver;
  return ensureHookSettings(deps, {
    ...target, dryRun,
    ...(folderRecord === undefined ? {} : { folderWorker: true }),
    ...(leftOver.value ? { hooksLeftOver: true as const } : {}),
    keepOld: (text) => keepSettings(deps, settings, text),
  });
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
