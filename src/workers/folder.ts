import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { Deps } from '../core/deps.js';
import { workerFolderHome } from '../core/home.js';
import { requireOutsideWorkerSettings } from '../core/paths.js';
import { ok } from '../core/result.js';
import { LINK_REMEDY, requireNoLinks } from '../core/root-paths.js';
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

/** True when the folder is gone, or a link now leads to it: it is not the folder of the session any more. */
const isLostFolder = async (deps: Deps, folder: string): Promise<CliResult<boolean>> => {
  const kind = await deps.fs.lstat(folder);
  if (!kind.ok) return kind;
  if (kind.value === null || kind.value === 'link') return ok(true);
  const real = await deps.fs.realpath(folder);
  return real.ok ? ok(real.value !== folder) : real;
};

/**
 * True for a worker whose folder is gone or became a link, when the caller lets such a folder pass: nothing is read there. Only a
 * dismiss does so, because it must end the worker of a folder that the user moved or removed.
 */
export const passesLostFolder = async (
  deps: Deps, worker: WorkerLocation, allowLostFolder: boolean,
): Promise<CliResult<boolean>> =>
  allowLostFolder && worker.folder !== undefined ? isLostFolder(deps, worker.folder) : ok(false);

/** Check the folder before a launch or a step that uses its settings. A refusal changes nothing. */
export const requireWorkerFolder = async (
  deps: Deps, home: string, worker: WorkerLocation, again: string = resumeLine(worker.id),
): Promise<CliResult<void>> => {
  const { id, folder } = worker;
  if (folder === undefined) return requireWorkCopy(deps, home, id, worker.workCopy);
  const subject = `the folder ${folder} of the ${roles.worker} ${id}`;
  const retry = again === commands.reboot
    ? `Repair the folder, or run "${commandText(commands.dismiss)} ${id}". Then run "${commandText(again)}" again.`
    : `Then run "${commandText(again)}" again.`;
  const refuse = (reason: string, remedy: string) => safetyRefusal(`cannot use ${subject}: ${reason}`, `${remedy} ${retry}`);
  if (!isAbsolute(folder) || folder.includes('\0') || resolve(folder) !== folder) {
    return refuse('it must be an absolute path with no extra parts', 'Use the full path of the folder.');
  }
  const settings = await requireOutsideWorkerSettings(deps, folder);
  if (!settings.ok) return refuse(settings.error.message, settings.error.hint ?? 'Check the settings folder of Claude Code.');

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
    return refuse(`it is a reserved part of the ${places.folder} ${factory.value}`,
      `Use a folder outside the ${places.folder}, or in a project clone.`);
  }
  return ok(undefined);
};
