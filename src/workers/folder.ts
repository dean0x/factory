import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { workerFolderHome } from '../core/home.js';
import { isWrittenInside, requireOutsideWorkerSettings, rerunOf } from '../core/paths.js';
import { ok } from '../core/result.js';
import { LINK_REMEDY, requireNoLinks } from '../core/root-paths.js';
import { tmuxFolderWord } from '../launch/tmux.js';
import { commandLines, commands, commandText, dirs, places, roles } from '../names.js';
import { workCopyOf, type WorkerLocation } from './registry.js';

export const resumeLine = (workerId: string): string => `${commandLines.workerResume} ${workerId}`;

export const resumeCommand = (workerId: string): string => commandText(resumeLine(workerId));

/** The work copy must be the exact folder of its worker, with no link below the Factory folder. */
const requireWorkCopy = async (deps: Deps, home: string, workerId: string, workCopy: string): Promise<CliResult<void>> => {
  if (!isAbsolute(workCopy)) return failure(`the work copy of the ${roles.worker} ${workerId} is not an absolute path`);
  const project = basename(dirname(workCopy));
  if (!isSlug(project) || workCopy !== workCopyOf(home, project, workerId)) {
    return safetyRefusal(
      `the work copy of the ${roles.worker} ${workerId} is not the folder ${dirs.workCopies}/<project>/${workerId} of this ${places.folder}, so the launch starts no session there`,
      `Check the record of the ${roles.worker}. Then run "${resumeCommand(workerId)}" again.`,
    );
  }
  const linked = await requireNoLinks(deps, home, [workCopy]);
  if (!linked.ok) return linked;
  const kind = await deps.fs.lstat(workCopy);
  if (!kind.ok) return kind;
  if (kind.value === 'dir') return ok(undefined);
  if (kind.value === 'link') return safetyRefusal(`the work copy of the ${roles.worker} ${workerId} became a link`, LINK_REMEDY);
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
 * The remedy of a settings check without its last sentence, which says to run the command again. The end with the way out
 * takes its place.
 */
const remedyOf = (error: CliError, again: string, fallback: string): string =>
  error.hint?.replace(rerunOf(again), '').trimEnd() ?? fallback;

/** A fault of the settings file of a folder of a user, with the name of its worker. The kind of the error stays. */
export const folderSettingsFault = (id: string, folder: string, again: string, error: CliError): CliError => {
  const remedy = remedyOf(error, again, 'Check the settings file.');
  return { ...error, message: `cannot use ${subjectOf(id, folder)}: ${error.message}`, hint: `${remedy} ${retryOf(id, again)}` };
};

/** Check the folder before a launch or a step that uses its settings. A refusal changes nothing. */
export const requireWorkerFolder = async (
  deps: Deps, home: string, worker: WorkerLocation, again: string = resumeLine(worker.id),
): Promise<CliResult<void>> => {
  const { id, folder } = worker;
  if (folder === undefined) return requireWorkCopy(deps, home, id, worker.workCopy);
  const subject = subjectOf(id, folder);
  const retry = retryOf(id, again);
  const refuse = (reason: string, remedy: string) => safetyRefusal(`cannot use ${subject}: ${reason}`, `${remedy} ${retry}`);
  if (!isAbsolute(folder) || folder.includes('\0') || resolve(folder) !== folder) {
    return refuse('it must be an absolute path with no extra parts', 'Use the full path of the folder.');
  }
  if (!tmuxFolderWord(folder).ok) return refuse('the session would start in another folder', 'Use a folder with no "##[" in its path.');
  const settings = await requireOutsideWorkerSettings(deps, folder, again);
  if (!settings.ok) return refuse(settings.error.message, remedyOf(settings.error, again, 'Check the settings folder of Claude Code.'));

  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return failure(`cannot check ${subject}: ${kind.error.message}`, `Check the folder. ${retry}`);
  if (kind.value !== 'dir' && kind.value !== 'link') {
    return failure(`${subject} is not a folder`, `Restore the folder. ${retry}`);
  }
  const real = await deps.fs.realpath(folder);
  if (!real.ok) return refuse('its real path cannot be found', 'Use a folder with no link in its path.');
  if (kind.value === 'link' || real.value !== folder) {
    return refuse('a link leads to it', `Use the real path ${real.value}.`);
  }
  const factory = await workerFolderHome(deps, home, folder);
  if (!factory.ok) return refuse(factory.error.message, `Check the ${places.list}.`);
  if (factory.value !== null) {
    const relation = isWrittenInside(deps, folder, factory.value) ? 'it is or holds' : 'it is a reserved part of';
    return refuse(`${relation} the ${places.folder} ${factory.value}`,
      `Use a folder outside the ${places.folder}, or in a project clone.`);
  }
  return ok(undefined);
};
