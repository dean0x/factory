import { dirname, join, relative } from 'node:path';
import { failure, type CliResult } from '../cli/errors.js';
import type { Deps } from '../core/deps.js';
import { gitInit, hasStateIdentity, requireNoStateFilters, requireStateConfigSafe, requireWorkTreeTop, stateHeadOf } from '../core/git.js';
import { ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { createInFolder } from '../core/safe-write.js';
import { commands, commandText, dirs, files, keptStateFolder, privateFile, program, stateLock } from '../names.js';
import { landSave, prepareSave } from '../state/save.js';
import { moveToFreePath, restoreFile } from '../upgrade/apply.js';
import { guardPlanOf, guardPlanWarnings, installGuard } from '../state/guard.js';
import type { Layout } from '../state/layout.js';
import type { StateFile } from './init.js';

const FIRST_COMMIT_MESSAGE = 'chore: initialize the state';

export interface ShareBackup {
  readonly path: string;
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
  return created.ok ? ok({ path: join(layout.backupsDir, target.name) }) : created;
};

/** Keep the files and Git data of a state folder that this run installed. */
export const keepNewState = async (deps: Deps, { home, stateDir }: Layout): Promise<CliResult<string>> => {
  const stays = (cause: string) => failure(`${stateDir} stays in place. ${cause}`,
    `Look in ${stateDir} for your text. Move ${stateDir} outside ${home}, then run "${commandText(commands.init)}" again.`);
  const parent = await deps.fs.lstat(home);
  if (!parent.ok || parent.value !== 'dir') return stays(`The ${program} folder cannot be checked as a plain folder.`);
  const kind = await deps.fs.lstat(stateDir);
  if (!kind.ok) return stays(kind.error.message);
  if (kind.value !== 'dir') return stays('The state path is not a plain folder.');
  for (let number = 1; number <= 100; number += 1) {
    const folder = join(home, `${dirs.state}.kept-${number}`);
    const found = await deps.fs.lstat(folder);
    if (!found.ok) return stays(found.error.message);
    if (found.value !== null) continue;
    const made = await deps.fs.mkdirOne(folder, privateFile.folderMode);
    if (!made.ok) return stays(made.error.message);
    const text = '*\n';
    const ignore = await createInFolder(deps, { parent: home, folder, name: files.gitignore, mode: privateFile.fileMode }, text);
    if (ignore.ok) {
      const target = join(folder, keptStateFolder);
      const plain = await requireNoLinks(deps, home, [folder]);
      const source = plain.ok ? await deps.fs.lstat(stateDir) : plain;
      const moved = !source.ok ? source : source.value === 'dir' ? await moveToFreePath(deps, stateDir, target, commands.init)
        : failure('The state path is not a plain folder.');
      if (moved.ok) return ok(target);
      await restoreFile(deps, home, { path: ignore.value, text, previous: null });
      if (plain.ok) await deps.fs.removeEmptyDir(folder);
      return stays(moved.error.message);
    }
    await deps.fs.removeEmptyDir(folder);
    return stays(ignore.error.message);
  }
  return stays('There is no free name for the kept state folder.');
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
  const safe = await requireStateConfigSafe(deps, staging, commands.init, false, TEMPLATE_REMEDY);
  if (!safe.ok) return safe;
  const guard = await guardPlanOf(deps, staging, commands.init);
  if (!guard.ok) return guard;
  let outcome = guard.value;
  if (outcome.action === 'install') {
    const guarded = await installGuard(deps, staging, layout.stateDir, { expected: outcome.expected, command: commands.init });
    if (!guarded.ok) return guarded;
    outcome = guarded.value ?? outcome;
  }
  const paths = stateFiles.map(({ rel }) => rel);
  const filter = await requireNoStateFilters(deps, staging, new Set(paths), commands.init);
  if (!filter.ok) return filter;
  const locks = await deps.fs.mkdirOne(join(staging, dirs.locks), stateLock.folderMode);
  if (!locks.ok) return locks;
  const committed = await hasStateIdentity(deps, staging);
  const warnings = [...guardPlanWarnings(outcome, false)];
  if (committed) {
    const head = await stateHeadOf(deps, staging);
    if (!head.ok) return head;
    if (head.value !== null) return failure('The temporary repository already has a commit.');
    const first = await prepareSave(deps, {
      stateDir: staging, ready: { head: null, paths, oldEntries: new Map() },
      files: stateFiles.map(({ rel, text }) => ({ path: rel, expected: null, text })),
      message: FIRST_COMMIT_MESSAGE, command: commands.init,
    });
    if (!first.ok) return first;
    const landed = await landSave(deps, first.value, {
      moved: [], written: stateFiles.map(({ rel, text }) => ({ path: join(staging, rel), previous: null, text })),
    });
    if (landed.kind !== 'saved') return failure(`cannot commit the state files: ${landed.cause.message}`);
    warnings.push(...landed.warnings.map((warning) => warning.replace(`${staging}/`, `${layout.stateDir}/`)));
  }

  const target = await deps.fs.lstat(layout.stateDir);
  if (!target.ok) return target;
  if (target.value !== null) return failure(`${dirs.state} was made by another program during the run`);
  const moved = await deps.fs.rename(staging, layout.stateDir);
  return moved.ok ? ok({ committed, warnings,
    guardDetails: outcome.action === 'install' ? guardPlanWarnings(outcome, true) : [] }) : moved;
};
