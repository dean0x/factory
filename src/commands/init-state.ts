import { basename, dirname, join, relative } from 'node:path';
import { failure, safetyRefusal, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { commitAll, gitInit, hasIdentity, requireStateConfigSafe, requireWorkTreeTop } from '../core/git.js';
import { ok } from '../core/result.js';
import { createInFolder } from '../core/safe-write.js';
import { commands, commandText, dirs, files, maxFileBytes, privateFile } from '../names.js';
import { withStateLock } from '../state/state-lock.js';
import { guardPlanOf, guardPlanWarnings, installGuard } from '../state/guard.js';
import type { Layout } from '../state/layout.js';
import type { StateFile } from './init.js';

const FIRST_COMMIT_MESSAGE = 'chore: initialize the state';

export interface ShareBackup {
  readonly path: string;
  readonly text: string;
}

/** Save the full old root ignore file. The first state commit is already complete. */
export const backupRootGitignore = async (deps: Deps, layout: Layout, text: string): Promise<CliResult<ShareBackup>> => {
  const folder = await deps.fs.lstatInfo(layout.backupsDir);
  if (!folder.ok) return folder;
  if (folder.value !== null && (folder.value.kind !== 'dir' || folder.value.mode !== privateFile.folderMode ||
      (deps.uid !== null && folder.value.uid !== deps.uid))) {
    return failure(`cannot write in ${relative(layout.home, layout.backupsDir)}: it is not a private folder`);
  }
  const stamp = deps.now().toISOString().replace(/[:.]/g, '-');
  const target = {
    parent: layout.stateDir,
    folder: layout.backupsDir,
    name: `${stamp}-root${files.gitignore}`,
    mode: privateFile.fileMode,
    folderMode: privateFile.folderMode,
  };
  const created = await createInFolder(deps, target, text);
  return created.ok ? ok({ path: join(layout.backupsDir, target.name), text }) : created;
};

/** Only this run's unchanged backup may go with the state folder. */
const checkBackupsForDiscard = async (deps: Deps, layout: Layout, backup: ShareBackup | null): Promise<CliResult<void>> => {
  const name = relative(layout.home, layout.backupsDir);
  const kind = await deps.fs.lstat(layout.backupsDir);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok(undefined);
  if (kind.value !== 'dir') return failure(`${name} is not a folder`);
  const entries = await deps.fs.listLimited(layout.backupsDir, 2);
  if (!entries.ok) return entries;
  if (entries.value.length === 0) return ok(undefined);
  if (backup === null || entries.value.length !== 1 || entries.value[0] !== basename(backup.path)) {
    return failure(`${name} holds another file`);
  }
  const read = await deps.fs.openChecked(backup.path, { uid: null, access: 'content', maxBytes: maxFileBytes, decode: 'fatal' });
  if (!read.ok) return read;
  return read.value.state === 'opened' && read.value.text === backup.text
    ? ok(undefined) : failure(`${name} changed after the write`);
};

/** Do not remove a new state folder if another writer now owns the lock or changed a file. */
export const discardNewState = async (
  deps: Deps, layout: Layout, stateFiles: readonly StateFile[], backup: ShareBackup | null = null,
): Promise<CliResult<void>> => {
  const checked = await withStateLock(deps, layout, async () => {
    for (const { rel, text } of stateFiles) {
      const file = join(layout.stateDir, rel);
      const read = await deps.fs.openChecked(file, { uid: null, access: 'content', maxBytes: maxFileBytes, decode: 'fatal' });
      if (!read.ok) return read;
      if (read.value.state !== 'opened' || read.value.text !== text) {
        return failure(`${file} changed after the write. Check the file before you remove ${dirs.state}`);
      }
    }
    return checkBackupsForDiscard(deps, layout, backup);
  });
  return checked.ok ? deps.fs.remove(layout.stateDir) : checked;
};

/**
 * The remedy of a key that names a program in the config of the new repository. The repository has only the settings that git copied
 * from its template folder, and this run removes the staging folder, so the key is removed at its source.
 */
const TEMPLATE_REMEDY = `Remove the filter and hook settings from the git template folder (init.templateDir). Then run "${commandText(commands.init)}" again.`;

/**
 * What the new state folder holds: whether its first commit was made (git makes none when it has no identity), and the warnings
 * about the delete guard. A guard that only a person can repair is a warning, and the folder is made without it.
 */
export interface MadeState {
  readonly committed: boolean;
  readonly warnings: readonly string[];
  readonly guardDetails: readonly string[];
}

/**
 * Make the state folder. The state files go into a staging folder first. The staging folder becomes a git repo, holds
 * the first commit when git has an identity, and is then renamed onto the state path. The staging folder can sit in a
 * folder of a repo (the root repo), so a commit waits until the folder is the top of its own work tree. The config of the new repo
 * must name no program that has no switch to turn it off for one call (a filter or a config hook, from a git template): the run
 * stops with a security stop before it stages a file. The delete guard is written into the staging folder before the first commit
 * (when the install can write it, see `guardPlanOf`); its setting names the path that the folder has after the rename.
 * The rename needs an absent target: a state folder that another program made during the run is never replaced. A run that
 * fails may leave the staging folder, and the caller removes it.
 */
export const makeStateFolder = async (
  deps: Deps,
  layout: Layout,
  staging: string,
  stateFiles: readonly StateFile[],
): Promise<CliResult<MadeState>> => {
  const cleared = await deps.fs.remove(staging);
  if (!cleared.ok) return cleared;
  for (const file of stateFiles) {
    const target = join(staging, file.rel);
    const folder = await deps.fs.mkdir(dirname(target));
    if (!folder.ok) return folder;
    const written = await deps.fs.writeText(target, file.text);
    if (!written.ok) return written;
  }

  const initialized = await gitInit(deps, staging);
  if (!initialized.ok) return initialized;
  const top = await requireWorkTreeTop(deps, staging, dirs.state);
  if (!top.ok) return top;
  // A git template folder can put a key that names a program (a filter) into the config of the new repository, and the first
  // `git add` would run it. So the config is checked before any step that stages a file.
  const safe = await requireStateConfigSafe(deps, staging, commands.init);
  if (!safe.ok) return safe.error.kind === 'safety' ? safetyRefusal(safe.error.message, TEMPLATE_REMEDY) : safe;
  const guard = await guardPlanOf(deps, staging, commands.init);
  if (!guard.ok) return guard;
  let outcome = guard.value;
  if (outcome.action === 'install') {
    const guarded = await installGuard(deps, staging, layout.stateDir, { expected: outcome.expected, command: commands.init });
    if (!guarded.ok) return guarded;
    outcome = guarded.value ?? outcome;
  }
  const committed = await hasIdentity(deps, staging);
  if (committed) {
    const first = await commitAll(deps, staging, FIRST_COMMIT_MESSAGE);
    if (!first.ok) return first;
  }

  const target = await deps.fs.stat(layout.stateDir);
  if (!target.ok) return target;
  if (target.value !== null) return failure(`${dirs.state} was made by another program during the run`);
  const moved = await deps.fs.rename(staging, layout.stateDir);
  return moved.ok ? ok({ committed, warnings: guardPlanWarnings(outcome, false),
    guardDetails: outcome.action === 'install' ? guardPlanWarnings(outcome, true) : [] }) : moved;
};
