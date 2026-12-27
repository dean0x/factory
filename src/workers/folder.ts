import { failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { rerunOf } from '../core/paths.js';
import { ok } from '../core/result.js';
import { tmuxFolderWord } from '../launch/tmux.js';
import { commandLines, commands, commandText, roles } from '../names.js';
import type { WorkerLocation } from './registry.js';

export const resumeLine = (workerId: string): string => `${commandLines.workerResume} ${workerId}`;

export const resumeCommand = (workerId: string): string => commandText(resumeLine(workerId));

const requireWorkCopy = async (deps: Deps, workerId: string, workCopy: string): Promise<CliResult<void>> => {
  const kind = await deps.fs.stat(workCopy);
  if (!kind.ok) return kind;
  if (kind.value === 'dir') return ok(undefined);
  return failure(
    `the work copy ${workCopy} of the ${roles.worker} ${workerId} is not a folder`,
    `Restore the folder. Then run "${resumeCommand(workerId)}" to try again.`,
  );
};

const subjectOf = (id: string, folder: string): string => `the folder ${folder} of the ${roles.worker} ${id}`;

/** The end of each remedy for a folder of a user. For `reboot` it also names the way out. */
const retryOf = (id: string, again: string): string =>
  again === commands.reboot ? `Or run "${commandText(commands.dismiss)} ${id}". ${rerunOf(again)}` : rerunOf(again);

/**
 * A fault of the settings file of a folder of a user, with the name of its worker. The kind of the error stays. The end with the
 * way out takes the place of the last sentence of the remedy, which says to run the command again.
 */
export const folderSettingsFault = (id: string, folder: string, again: string, error: CliError): CliError => {
  const remedy = error.hint?.replace(rerunOf(again), '').trimEnd() ?? 'Check the settings file.';
  return { ...error, message: `cannot use ${subjectOf(id, folder)}: ${error.message}`, hint: `${remedy} ${retryOf(id, again)}` };
};

/** The folder of a worker must be there before a launch or a step that uses its settings. */
export const requireWorkerFolder = async (
  deps: Deps, worker: WorkerLocation, again: string = resumeLine(worker.id),
): Promise<CliResult<void>> => {
  const { id, folder } = worker;
  if (folder === undefined) return requireWorkCopy(deps, id, worker.workCopy);
  const subject = subjectOf(id, folder);
  const retry = retryOf(id, again);
  if (!tmuxFolderWord(folder).ok) {
    return safetyRefusal(
      `cannot use ${subject}: the session would start in another folder`,
      `Use a folder with no "##[" in its path. ${retry}`,
    );
  }
  const kind = await deps.fs.stat(folder);
  if (!kind.ok) return failure(`cannot check ${subject}: ${kind.error.message}`, `Check the folder. ${retry}`);
  return kind.value === 'dir' ? ok(undefined) : failure(`${subject} is not a folder`, `Restore the folder. ${retry}`);
};
