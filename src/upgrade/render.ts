import { relative } from 'node:path';
import { inspectBlocks } from '../blocks/status.js';
import { withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { requireCleanStatePath, requireStateRepoCommit } from '../core/git.js';
import { err, ok } from '../core/result.js';
import type { CheckLock } from '../core/safe-write.js';
import { allOn } from '../guards/effective.js';
import type { GuardValues } from '../guards/types.js';
import { dirs, files, mergeBlockNames, setupBlockNames, type CommandName } from '../names.js';
import type { ApprovalModes } from '../recipes/index.js';
import { MERGE_GITIGNORE_LINE } from '../state/files.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { beforeSaveWrite, landSave, prepareSave, saveState, saveUndoCheck, undoSave, type SaveJournal, type UndoInput } from '../state/save.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { BlockTemplate, SetupTexts } from '../templates/types.js';
import { blockFileTexts, inStateRepo, writeAll } from './apply.js';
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
const IGNORE_LABEL = `${dirs.state}/${files.gitignore}`;

/** Commit the ignore change on its own, under the render lock, before any base or block write. */
const writeMergeIgnore = async (
  deps: Deps, layout: Layout, command: CommandName, paths: readonly string[], checkLock: CheckLock,
): Promise<CliResult<boolean>> => {
  const plan = await planStateGitignore(deps, layout, command);
  if (!plan.ok) return plan;
  const { added, original, text } = plan.value;
  if (text === null || (original !== null && !added.includes(MERGE_GITIGNORE_LINE))) return ok(false);
  const ready = await requireCleanStatePath(deps, layout.stateDir, files.gitignore, command, paths);
  if (!ready.ok) return ready;
  const saved = await saveState(deps, {
    stateDir: layout.stateDir, ready: ready.value, command, message: IGNORE_COMMIT_MESSAGE,
    files: [{ path: files.gitignore, text, expected: original }],
  }, checkLock);
  if (saved.kind !== 'saved') return err(saved.error);
  for (const warning of saved.warnings) deps.warn(warning);
  if (original === null) deps.warn(`Created ${IGNORE_LABEL} with ${MERGE_GITIGNORE_LINE}, so Git ignores the stored package texts.`);
  else if (added.length === 1) deps.warn(`Added ${MERGE_GITIGNORE_LINE} to ${IGNORE_LABEL}, so Git ignores the stored package texts.`);
  else deps.warn(`Added ${MERGE_GITIGNORE_LINE} and ${added.length - 1} other ${added.length === 2 ? 'rule' : 'rules'} to ${IGNORE_LABEL}. Git ignores the stored package texts.`);
  return ok(true);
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
  checkLock: CheckLock,
): Promise<CliResult<boolean>> => {
  const texts = await blockFileTexts(deps, home, changes, [], command);
  if (!texts.ok) return texts;
  const touched = inStateRepo(layout, texts.value.map((file) => file.path));
  const templates = changes.map(({ template }) => template);
  const keptPaths: string[] = [];
  if (templates.some(({ name }) => mergeBlockNames.includes(name))) {
    const ignored = await writeMergeIgnore(deps, layout, command, touched, checkLock);
    if (!ignored.ok) return ignored;
    if (ignored.value) keptPaths.push(IGNORE_LABEL);
  }
  const prepared = await (async () => {
    if (touched.length === 0) return ok(null);
    const { stateDir } = layout;
    const ready = await requireStateRepoCommit(deps, stateDir, touched, 'the render', command);
    if (!ready.ok) return ready;
    const files = texts.value.flatMap((file) => {
      const path = relative(stateDir, file.path);
      return touched.includes(path) ? [{ ...file, path, expected: file.expected ?? null }] : [];
    });
    return prepareSave(deps, { stateDir, ready: ready.value, files, command, message: COMMIT_MESSAGE }, checkLock);
  })();
  if (!prepared.ok) return prepared;
  const plan = prepared.value;
  const ready = await beforeSaveWrite(deps, plan, checkLock);
  if (!ready.ok) return ready;
  const bases = await baseFilesFor(deps, layout, templates, command, keptPaths);
  if (!bases.ok) return bases;
  const journal: SaveJournal = { written: [], moved: [] };
  const checkHeld = saveUndoCheck(deps, null, journal, checkLock);
  const stored = await writeAll(deps, home, bases.value, journal.written, command, checkHeld);
  const wrote = stored.ok
    ? await writeAll(deps, home, texts.value, journal.written, command, checkHeld)
    : err({ ...stored.error, hint: mergeStoreRemedy });
  const extraFiles = [...bases.value, ...texts.value].flatMap((file) =>
    file.expected === undefined ? [] : [{ ...file, expected: file.expected }]);
  const abort = async (cause: CliError, land?: UndoInput['land']) => {
    const back = await undoSave(deps, { home, plan, journal, checkLock, extraFiles, cause,
      ...(land === undefined ? {} : { land }),
      ...(keptPaths.length === 0 ? {} : { restoredText: 'The files covered by the undo are as they were.' }),
    });
    return err(withErrorFacts(back.error, keptPaths.map((path) => `${path} stays.`)));
  };
  if (!wrote.ok) return journal.written.length === 0 ? wrote : abort(wrote.error);
  if (plan !== null) {
    const land = await landSave(deps, plan, journal, checkLock);
    if (land.kind !== 'saved') return abort(land.cause, land);
    for (const warning of land.warnings) deps.warn(warning);
  }
  return ok(journal.written.length > 0);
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
  return withStateLock(deps, layout, (checkLock) => writeAndCommit(deps, home, layout, changes, command, checkLock), command);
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
