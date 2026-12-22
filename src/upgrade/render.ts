import { join } from 'node:path';
import { inspectBlocks } from '../blocks/status.js';
import { failure, localErrorDetails, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import {
  commitOnlyStatePath, commitPaths, GIT_ENTRY, markStatePathForCommit, requireCleanStatePath, requireStateRepoCommit,
  stateHeadOf, stateIndexEntryAt, unstagePaths, type RepoPaths,
} from '../core/git.js';
import { err, ok } from '../core/result.js';
import { allOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { commandText, dirs, files, mergeBlockNames, setupBlockNames, type CommandName } from '../names.js';
import type { ApprovalModes } from '../recipes/index.js';
import { MERGE_GITIGNORE_LINE } from '../state/files.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { BlockTemplate, SetupTexts } from '../templates/types.js';
import { blockFileTexts, inStateRepo, restore, writeAll, type Written } from './apply.js';
import { baseFilesFor, mergeStoreRemedy } from './merge-store.js';
import { planBlock, planStateGitignore, type BlockPlan } from './plan.js';

/** The blocks of the coordinator file leave out the setup texts: a render of the modes never carries a text that is not accepted. */
const NO_SETUP: SetupTexts = { coordinator: null, worker: null };

/** These actions need no note: the block is current, holds owner text with no update, or is not there. */
const QUIET: readonly BlockPlan['action'][] = ['current', 'owner-text', 'skip-missing'];

/** The actions of `planBlock` that the render of the text of the modes writes: an intact block that differs from its template. */
const MODE_WRITES: readonly BlockPlan['action'][] = ['render'];

/** The actions that the render of the setup text writes: a changed text, and a block that is not there yet. */
const SETUP_WRITES: readonly BlockPlan['action'][] = ['render', 'add'];

const COMMIT_MESSAGE = 'chore: render the state text';
const IGNORE_COMMIT_MESSAGE = 'chore: update the state ignore file';
const IGNORE_PATHS: RepoPaths = { present: [files.gitignore], gone: [] };
const IGNORE_LABEL = `${dirs.state}/${files.gitignore}`;

const undoIgnoreIndex = async (deps: Deps, stateDir: string): Promise<CliResult<void>> => {
  const entry = await stateIndexEntryAt(deps, stateDir, files.gitignore);
  if (!entry.ok) return entry;
  return entry.value === null ? ok(undefined) : unstagePaths(deps, stateDir, IGNORE_PATHS);
};

/** Commit the ignore change on its own, under the render lock, before any base or block write. */
const writeMergeIgnore = async (deps: Deps, layout: Layout, command: CommandName): Promise<CliResult<void>> => {
  const plan = await planStateGitignore(deps, layout, command);
  if (!plan.ok) return plan;
  const { added, original, filePath, text } = plan.value;
  if (text === null || (original !== null && !added.includes(MERGE_GITIGNORE_LINE))) return ok(undefined);
  const ready = await requireCleanStatePath(deps, layout.stateDir, files.gitignore, command);
  if (!ready.ok) return ready;
  const gitRemedy = `Fix the Git error in ${dirs.state}, then run "${commandText(command)}" again.`;
  const before = await stateHeadOf(deps, layout.stateDir);
  if (!before.ok) return failure(before.error.message, gitRemedy);
  const written: Written[] = [];
  const wrote = await writeAll(deps, layout.home, [{ path: filePath, text, expected: original }], written, command);
  if (!wrote.ok) return wrote;

  const marked = original === null ? await markStatePathForCommit(deps, layout.stateDir, files.gitignore) : ok(undefined);
  const committed = marked.ok
    ? await commitOnlyStatePath(deps, layout.stateDir, files.gitignore, IGNORE_COMMIT_MESSAGE) : marked;
  if (!committed.ok) {
    const after = await stateHeadOf(deps, layout.stateDir);
    const message = `cannot commit the state files: ${IGNORE_LABEL}`;
    const details = [committed.error.message];
    if (!after.ok || after.value !== before.value) {
      const cause = after.ok ? 'HEAD changed' : 'Git could not read HEAD';
      return err({ kind: 'failure', message: `${message}. ${cause}. The file stays.`, [localErrorDetails]: details,
        hint: `Run "git -C ${dirs.state} log -1 --stat" to check the commit.` });
    }
    const problems = await restore(deps, layout.home, written);
    const index = original === null ? await undoIgnoreIndex(deps, layout.stateDir) : ok(undefined);
    const indexLock = join(GIT_ENTRY, 'index.lock');
    const lock = await deps.fs.lstat(join(layout.stateDir, indexLock));
    const locked = lock.ok && lock.value !== null;
    return err({ kind: 'failure', message: locked ? `${message}. The Git index is locked.` : message,
      hint: locked ? `Wait for Git to finish. If no Git process runs, remove ${dirs.state}/${indexLock}. Run "${commandText(command)}" again.` : gitRemedy,
      [localErrorDetails]: [...details, ...problems, ...(index.ok ? [] : [index.error.message])] });
  }
  if (original === null) deps.warn(`Created ${IGNORE_LABEL} with ${MERGE_GITIGNORE_LINE}, so Git ignores the stored package texts.`);
  else if (added.length === 1) deps.warn(`Added ${MERGE_GITIGNORE_LINE} to ${IGNORE_LABEL}, so Git ignores the stored package texts.`);
  else deps.warn(`Added ${MERGE_GITIGNORE_LINE} and ${added.length - 1} other ${added.length === 2 ? 'rule' : 'rules'} to ${IGNORE_LABEL}. Git ignores the stored package texts.`);
  return ok(undefined);
};

/**
 * Read and write the texts under the state lock. Only changes to tracked state need a ready check and a commit.
 */
const writeAndCommit = async (
  deps: Deps,
  home: string,
  layout: Layout,
  changes: readonly BlockPlan[],
  command: CommandName,
): Promise<CliResult<boolean>> => {
  const texts = await blockFileTexts(deps, home, changes, [], command);
  if (!texts.ok) return texts;
  const touched = inStateRepo(layout, texts.value.map((file) => file.path));
  if (touched.length > 0) {
    const ready = await requireStateRepoCommit(deps, layout.stateDir, touched, 'the render', command);
    if (!ready.ok) return ready;
  }

  const templates = changes.map(({ template }) => template);
  if (templates.some(({ name }) => mergeBlockNames.includes(name))) {
    const ignored = await writeMergeIgnore(deps, layout, command);
    if (!ignored.ok) return ignored;
  }
  const before = touched.length > 0 ? await stateHeadOf(deps, layout.stateDir) : ok(null);
  if (!before.ok) return before;
  const bases = await baseFilesFor(deps, layout, templates, command);
  if (!bases.ok) return bases;
  const written: Written[] = [];
  const stored = await writeAll(deps, home, bases.value, written, command);
  const wrote = stored.ok
    ? await writeAll(deps, home, texts.value, written, command)
    : err({ ...stored.error, hint: mergeStoreRemedy });
  const paths: RepoPaths = { present: inStateRepo(layout, written.map((entry) => entry.path)), gone: [] };
  const committed = wrote.ok && paths.present.length > 0 ? await commitPaths(deps, layout.stateDir, paths, COMMIT_MESSAGE) : wrote;
  if (committed.ok) return ok(written.length > 0);

  if (wrote.ok) {
    // Git can report an error after the commit. Undo only a confirmed failure.
    const after = await stateHeadOf(deps, layout.stateDir);
    if (!after.ok || after.value !== before.value) {
      return failure(`${committed.error.message}. The files stay. Run "git log -1 --stat" in ${layout.stateDir} to check the commit.`);
    }
  }
  const problems = await restore(deps, home, written);
  const unstaged = wrote.ok ? await unstagePaths(deps, layout.stateDir, paths) : ok(undefined);
  const notes = [...problems, ...(unstaged.ok ? [] : [unstaged.error.message])];
  return notes.length === 0 ? committed : err({ ...committed.error, message: `${committed.error.message}. ${notes.join('; ')}` });
};

/**
 * Write the new text of each file that holds one of these planned blocks: the same edit and the same atomic write as
 * `upgrade`. Every write takes the state lock, even when there is no commit. If another writer holds the lock for the whole wait,
 * the failure names the lock file, and nothing is written. A confirmed failure puts back files that still match our writes.
 * `command` is the command that the person runs
 * again after a stop. The value is true when a file was written.
 */
export const writeBlockPlans = (
  deps: Deps,
  home: string,
  changes: readonly BlockPlan[],
  command: CommandName,
): Promise<CliResult<boolean>> => {
  if (changes.length === 0) return Promise.resolve(ok(false));
  const layout = layoutOf(home);
  return withStateLock(deps, layout, () => writeAndCommit(deps, home, layout, changes, command), command);
};

export interface CoordinatorRender {
  /** True when the render wrote a file. */
  readonly wrote: boolean;
  /** The names of the blocks that the render leaves as they are: edited, malformed, or of an older version. */
  readonly kept: readonly string[];
}

/**
 * Render these templates again with the checks of `upgrade`: the same templates, the same check of each block, the same
 * edit and the same atomic write. It writes a block only when its plan has one of the `writes` actions. A block that was
 * edited, a file that is not valid and a block of an older version stay as they are, and the result names them. A file or
 * a block that is not there is not written, unless the actions say so.
 */
const renderTemplates = async (
  deps: Deps,
  home: string,
  templates: readonly BlockTemplate[],
  writes: readonly BlockPlan['action'][],
  command: CommandName,
): Promise<CliResult<CoordinatorRender>> => {
  const plans = (await inspectBlocks(deps, home, templates)).map((status) => planBlock(status, false));
  const kept = plans.filter((plan) => ![...QUIET, ...writes].includes(plan.action)).map((plan) => plan.template.name);
  const changes = plans.filter((plan) => writes.includes(plan.action));
  if (changes.length === 0) return ok({ wrote: false, kept });

  const wrote = await writeBlockPlans(deps, home, changes, command);
  return wrote.ok ? ok({ wrote: wrote.value, kept }) : wrote;
};

/**
 * Render the blocks of the coordinator file again for these modes. This is the render of `upgrade`. It changes only a block
 * that is intact, of the current version and different from its template.
 */
export const renderCoordinatorText = (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  modes: ApprovalModes,
  command: CommandName,
  guards: GuardValues = allOn,
): Promise<CliResult<CoordinatorRender>> =>
  renderTemplates(
    deps,
    home,
    blockTemplatesFor(blockInputOf(config, NO_SETUP, modes, guards)).filter((template) => template.target === 'claudeFile'),
    MODE_WRITES,
    command,
  );

/**
 * Render the setup blocks again from the texts that the owner accepted: the coordinator text and the worker text. These are
 * the bytes that the hash of the acceptance covers. A setup block that a person edited stays as it is, and the result names
 * it, because `upgrade` puts the text back and keeps the edit in a backup file.
 */
export const renderSetupText = (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  modes: ApprovalModes,
  texts: SetupTexts,
  command: CommandName,
): Promise<CliResult<CoordinatorRender>> =>
  renderTemplates(
    deps,
    home,
    blockTemplatesFor(blockInputOf(config, texts, modes, allOn)).filter((template) => setupBlockNames.includes(template.name)),
    SETUP_WRITES,
    command,
  );
