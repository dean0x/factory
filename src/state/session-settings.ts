import { basename, relative } from 'node:path';
import { withErrorFacts, type CliResult } from '../cli/errors.js';
import { ensureHookSettings, type HookSettingsOutcome, type HookSettingsRequest, type HookSettingsTarget } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { err } from '../core/result.js';
import { setWorkerSettingsBackup, type FolderWorkerRecord } from '../workers/registry.js';
import { keepText, settingsSuffix } from './kept-texts.js';
import { layoutOf } from './layout.js';

/**
 * The write of the hook settings of one session folder, for each command that sets up or starts a session. The old text of a
 * settings file goes into the backups folder of the node before the write replaces a value of the user.
 */

/** The settings of one session folder, and the worker of that folder, or null for the coordinator. */
export interface SessionSettings extends Omit<HookSettingsTarget, 'folderWorker'> {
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

const keepSettings = async (deps: Deps, target: SessionSettings, text: string): Promise<CliResult<string>> => {
  const { home, command, workerId, folderRecord } = target;
  const kept = await keepText(deps, home, settingsSuffix(workerId), text, command);
  if (!kept.ok || folderRecord === undefined || folderRecord.settingsBackup !== undefined) return kept;
  const saved = await setWorkerSettingsBackup(deps, home, folderRecord, basename(kept.value));
  return saved.ok ? kept : err(withErrorFacts(saved.error, [`A copy of the file is in ${kept.value}.`]));
};

/** Keep the old text and record the first backup name before the settings write. */
export const settingsRequestOf = (deps: Deps, settings: SessionSettings, dryRun: boolean): HookSettingsRequest => {
  const { folderRecord, workerId: _workerId, ...target } = settings;
  return {
    ...target, dryRun,
    ...(folderRecord === undefined ? {} : { folderWorker: true }),
    keepOld: (text) => keepSettings(deps, settings, text),
  };
};

/** The old text that a write kept, or null when the write replaced no value of the user. */
export const keptSettingsOf = (home: string, outcome: HookSettingsOutcome): KeptSettings | null => {
  if (outcome.kind !== 'written' || outcome.kept === undefined) return null;
  const path = relative(home, outcome.kept.path);
  return { path, line: `Replaced your value of ${outcome.kept.replaced.join(' and ')} in ${outcome.file}. Kept the old file in ${path}.` };
};

/** Bring the settings of one session folder up to date. The change shows before the write, and a line names a kept text after it. */
export const settleSessionSettings = async (deps: Deps, settings: SessionSettings, dryRun = false): Promise<CliResult<HookSettingsOutcome>> => {
  const outcome = await ensureHookSettings(deps, settingsRequestOf(deps, settings, dryRun));
  if (!outcome.ok) return outcome;
  const kept = keptSettingsOf(settings.home, outcome.value);
  if (kept !== null) deps.warn(kept.line);
  return outcome;
};
