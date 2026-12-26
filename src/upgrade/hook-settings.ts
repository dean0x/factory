import { failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { OutLine } from '../cli/output.js';
import { ensureHookSettings, holdsOwnHook } from '../core/claude-settings.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, commandText } from '../names.js';
import { coordinatorSettingsOf, keptSettingsOf, settingsRequestOf, type KeptSettings, type SessionSettings } from '../state/session-settings.js';
import { listWorkerRecords } from '../workers/registry.js';

/**
 * The step of `upgrade` that brings the hook settings up to date (design 4.6): the settings file of the coordinator folder and of
 * each recorded work copy gets the events that the file lacks. A folder whose settings file holds no own hook command is left as
 * it is: the next start of its session writes the entries. The plan checks the current paths before the first write. After `upgrade`
 * writes the state, `ensureHookSettings` checks the paths again.
 */

/**
 * A settings file that needs a change: the folder, the file and the change as a person reads it. `idleCompaction` is the value
 * that the plan used. The apply step writes the same value and does not read the config again.
 */
export interface HookChange extends SessionSettings {
  readonly file: string;
  readonly change: string;
}

/** What the step did: the settings files that it wrote, and the lines to show. */
export interface HookApplied {
  readonly changed: readonly string[];
  readonly lines: readonly OutLine[];
}

const text = (line: string): OutLine => ({ level: 'text', text: line });

/** The folders to check: the coordinator, then the folder of each valid record, in the order of the ids. */
const targetsOf = async (deps: Deps, home: string, idleCompaction: boolean): Promise<CliResult<readonly SessionSettings[]>> => {
  const listed = await listWorkerRecords(deps, home);
  if (!listed.ok) return listed;
  const coordinator = coordinatorSettingsOf(home, commands.upgrade, idleCompaction);
  return ok([coordinator, ...listed.value.workers.flatMap((record): readonly SessionSettings[] =>
    'folder' in record ? [] : [{ ...coordinator, folder: record.workCopy, workerId: record.id }],
  )]);
};

/**
 * The settings files that need a change. The call writes nothing. A check of a target that stops (a link, a file
 * that is no object) stops the plan with that error. The value is empty when all files are current. `idleCompaction` is the
 * value of `session.idle_compaction` in the config that the run migrates.
 */
export const planHookSettings = async (
  deps: Deps,
  home: string,
  idleCompaction: boolean,
): Promise<CliResult<readonly HookChange[]>> => {
  const targets = await targetsOf(deps, home, idleCompaction);
  if (!targets.ok) return targets;
  const changes: HookChange[] = [];
  for (const target of targets.value) {
    const holds = await holdsOwnHook(deps, target);
    if (!holds.ok) return holds;
    if (!holds.value) continue;
    const outcome = await ensureHookSettings(deps, settingsRequestOf(deps, target, true));
    if (!outcome.ok) return outcome;
    if (outcome.value.kind === 'would-write') changes.push({ ...target, file: outcome.value.file, change: outcome.value.change });
  }
  return ok(changes);
};

/** The lines of a dry run: the change of each file, and what a real run does. Nothing for a plan with no change. */
export const hookPlanLines = (changes: readonly HookChange[]): readonly OutLine[] =>
  changes.length === 0 ? [] : [...changes.flatMap((change) => change.change.split('\n').map(text)), text('A real run writes these changes.')];

/** The line about an old text that the step kept. */
export const keptSettingsLine = ({ line }: KeptSettings): OutLine => ({ level: 'ok', text: line });

/** The stop of a write: the error of the write, and the files that this step changed before it. A stop for safety stays one. */
const stoppedBy = (error: CliError, changed: readonly string[]): CliResult<never> => {
  const done = `Hook settings changed before the stop: ${changed.length === 0 ? 'none' : changed.join(', ')}.`;
  const message = `${error.message}. ${done}`;
  const remedy = error.hint ?? `Run "${commandText(commands.upgrade)}" again: it changes the hook settings that are left.`;
  return error.kind === 'safety' ? safetyRefusal(message, remedy) : failure(message, remedy);
};

/**
 * Write the planned changes, one file after the other. An error stops the step (exit 1, or exit 4 for a safety stop) and names the
 * files changed so far.
 */
export const applyHookSettings = async (
  deps: Deps, changes: readonly HookChange[], onWrite?: (file: string, kept: KeptSettings | null) => void,
): Promise<CliResult<HookApplied>> => {
  const changed: string[] = [];
  const lines: OutLine[] = [];
  for (const change of changes) {
    const outcome = await ensureHookSettings(deps, settingsRequestOf(deps, change, false));
    if (!outcome.ok) return stoppedBy(outcome.error, changed);
    if (outcome.value.kind !== 'written') continue;
    const { file } = outcome.value;
    const kept = keptSettingsOf(change.home, outcome.value);
    changed.push(file);
    onWrite?.(file, kept);
    lines.push({ level: 'ok', text: `Changed the hook settings in ${file}.` });
    if (kept !== null) lines.push(keptSettingsLine(kept));
  }
  return ok({ changed, lines });
};
