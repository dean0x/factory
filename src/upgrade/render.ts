import { join, relative } from 'node:path';
import { blockRecordsOf, inspectBlocks } from '../blocks/status.js';
import { safetyRefusal, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { GIT_ENTRY, requireStateRepoCommit } from '../core/git.js';
import { err, ok } from '../core/result.js';
import type { CheckLock } from '../core/safe-write.js';
import { commands, commandText, dirs, files, mergeBlockNames, setupBlockNames, shareListLabel, type CommandName } from '../names.js';
import { MERGE_GITIGNORE_LINE, SHARE_LIST_END, SHARE_LIST_PART } from '../state/files.js';
import { rootGitignoreOf } from '../state/gitignore.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { beforeSaveWrite, landSave, prepareSave, saveState, saveUndoCheck, undoSave, type SaveJournal, type UndoInput } from '../state/save.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor } from '../templates/index.js';
import type { SetupTexts } from '../templates/types.js';
import { blockFileTexts, inStateRepo, stateFileText, writeAll, type NewFile } from './apply.js';
import { baseFilesFor, mergeStoreRemedy } from './merge-store.js';
import { planBlock, planFile, planStateGitignore, type BlockPlan } from './plan.js';
import { planTextlessSetup, type KeptSetupBlock, type RetiredBlock } from './retired-blocks.js';
import { stateUpgradeFile } from './spec.js';

/** These actions need no note: the block is current, holds owner text with no update, or is not there. */
const QUIET: readonly BlockPlan['action'][] = ['current', 'owner-text', 'skip-missing'];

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
  const repo = await deps.fs.lstat(join(layout.stateDir, GIT_ENTRY));
  if (!repo.ok) return repo;
  if (repo.value !== null && repo.value !== 'dir') {
    return safetyRefusal(`${dirs.state}/${GIT_ENTRY} is not a plain folder`, `Keep the state folder. Check Git with "${commandText(commands.doctor)}".`);
  }
  // The paths of the render are checked too, so a render that can not go on makes no commit of the ignore file.
  const ready = await requireStateRepoCommit(deps, layout.stateDir, [files.gitignore, ...paths], command);
  if (!ready.ok) return ready;
  const saved = await saveState(deps, {
    stateDir: layout.stateDir, ready: ready.value, command, message: IGNORE_COMMIT_MESSAGE, stopsCommand: true,
    files: [{ path: files.gitignore, text, expected: original }],
  }, checkLock);
  if (saved.kind !== 'saved') return err(saved.error);
  if (original === null) deps.warn(`Created ${IGNORE_LABEL} with ${MERGE_GITIGNORE_LINE}, so Git ignores the stored package texts.`);
  else if (added.length === 1) deps.warn(`Added ${MERGE_GITIGNORE_LINE} to ${IGNORE_LABEL}, so Git ignores the stored package texts.`);
  else deps.warn(`Added ${MERGE_GITIGNORE_LINE} and ${added.length - 1} other ${added.length === 2 ? 'rule' : 'rules'} to ${IGNORE_LABEL}. Git ignores the stored package texts.`);
  return ok(true);
};

/** The setup blocks that a render removes, and the node state with the records of the setup blocks after the render. */
interface SetupExtras {
  readonly removals: readonly RetiredBlock[];
  readonly node: readonly NewFile[];
}

const NO_EXTRAS: SetupExtras = { removals: [], node: [] };

/**
 * The new node state for a render, or none when only this record needs a commit and the state repo is not ready for one. A record is
 * no reason to stop the render of a file outside the state repo: the block gets its text, and one line says that it has no record.
 */
const usableRecord = async (
  deps: Deps, layout: Layout, node: readonly NewFile[], blockTexts: readonly NewFile[], command: CommandName,
): Promise<readonly NewFile[]> => {
  if (node.length === 0 || inStateRepo(layout, blockTexts.map((file) => file.path)).length > 0) return node;
  const ready = await requireStateRepoCommit(deps, layout.stateDir, inStateRepo(layout, node.map((file) => file.path)), command);
  if (ready.ok) return node;
  deps.warn(`${dirs.state}/${files.nodeState} does not record the change of the setup block: ${ready.error.message}.`);
  return [];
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
  { removals, node }: SetupExtras,
): Promise<CliResult<boolean>> => {
  const blockTexts = await blockFileTexts(deps, home, changes, [], command, undefined, removals);
  if (!blockTexts.ok) return blockTexts;
  // A record can name a block that is not in its file: the next run adds the block, or it has nothing to remove. A block with no
  // record stays for ever, so a new record is written before the blocks, and a record goes after its block.
  const record = await usableRecord(deps, layout, node, blockTexts.value, command);
  const texts = ok(removals.length === 0 ? [...record, ...blockTexts.value] : [...blockTexts.value, ...record]);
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
    const ready = await requireStateRepoCommit(deps, stateDir, touched, command);
    if (!ready.ok) return ready;
    const files = texts.value.flatMap((file) => {
      const path = relative(stateDir, file.path);
      return touched.includes(path) ? [{ ...file, path, expected: file.expected ?? null }] : [];
    });
    return prepareSave(deps, { stateDir, ready: ready.value, files, command, message: COMMIT_MESSAGE, stopsCommand: true }, checkLock);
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
  extras: SetupExtras = NO_EXTRAS,
): Promise<CliResult<boolean>> => {
  if (changes.length + extras.removals.length === 0) return Promise.resolve(ok(false));
  const layout = layoutOf(home);
  return withStateLock(deps, layout, (checkLock) => writeAndCommit(deps, home, layout, changes, command, checkLock, extras), command);
};

interface IgnoreRepair {
  readonly original: string | null;
  readonly text: string;
  /** The lines of the share list that the file did not hold. */
  readonly added: readonly string[];
  /** The lines of the person that go from inside the share list to the place below it. */
  readonly moved: readonly string[];
}

/** The repair of the root `.gitignore`, or null when it holds the current share list. Each line of the person stays, in its order. */
const planIgnoreRepair = async (deps: Deps, layout: Layout, command: CommandName): Promise<CliResult<IgnoreRepair | null>> => {
  const current = await rootGitignoreOf(deps, layout, command);
  if (!current.ok) return current;
  const { original, text, dropped } = current.value;
  if (text === original) return ok(null);
  const lines = text.split('\n');
  const below = lines.indexOf(SHARE_LIST_END) + 1;
  const old = new Set((original ?? '').split('\n'));
  return ok({
    original,
    text: [...lines.slice(0, below), ...dropped, ...lines.slice(below)].join('\n'),
    added: SHARE_LIST_PART.split('\n').filter((line) => line !== '' && !old.has(line)),
    moved: dropped,
  });
};

/**
 * Put the share list back in the root `.gitignore`, and give the notes about it. The write takes the state lock and compares the file
 * with the read. A fault is a note and stops nothing: the root checks name each path that git does not ignore. A dry run writes nothing.
 */
export const repairRootIgnore = async (deps: Deps, home: string, command: CommandName, dryRun: boolean): Promise<readonly string[]> => {
  const layout = layoutOf(home);
  const notRepaired = (error: CliError): readonly string[] =>
    [`${files.gitignore} is not repaired: ${error.message}.${error.hint === undefined ? '' : ` ${error.hint}`}`];
  const first = await planIgnoreRepair(deps, layout, command);
  if (!first.ok) return notRepaired(first.error);
  if (first.value === null) return [];
  const repaired = dryRun ? first : await withStateLock(deps, layout, async (checkLock) => {
    const plan = await planIgnoreRepair(deps, layout, command);
    if (!plan.ok || plan.value === null) return plan;
    const { original, text } = plan.value;
    const wrote = await writeAll(deps, home, [{ path: layout.gitignoreFile, text, expected: original }], [], command, checkLock);
    return wrote.ok ? plan : wrote;
  }, command);
  if (!repaired.ok) return notRepaired(repaired.error);
  if (repaired.value === null) return [];
  const { added, moved } = repaired.value;
  const lines = added.map((line) => `"${line}"`).join(', ');
  const what = added.length > 0
    ? `${dryRun ? 'A real run adds these lines' : 'Added these lines'} to ${files.gitignore}: ${lines}.`
    : `${dryRun ? 'A real run puts' : 'Put'} the ${shareListLabel} of ${files.gitignore} in its order again.`;
  return [moved.length === 0 ? what : `${what} Your lines from inside the ${shareListLabel} ${dryRun ? 'go' : 'are now'} below it.`];
};

interface SetupRender {
  /** The names of the blocks that the render writes, or that a dry run finds out of date. */
  readonly changed: readonly string[];
  /** The names of the blocks that the render leaves as they are: edited, malformed, or of an older version. */
  readonly kept: readonly string[];
  /** The names of the setup blocks that go, because their setup file has no text. */
  readonly removed: readonly string[];
  /** The setup blocks that stay although their setup file has no text. */
  readonly textless: readonly KeptSetupBlock[];
}

/**
 * Render the setup blocks from the texts of the setup files: the coordinator text and the worker text. A block that holds its text
 * already is not written, and a dry run writes nothing. A setup block that a person edited stays as it is, and the result names
 * it, because `upgrade` puts the text back and keeps the edit in a backup file. A setup block whose setup file has no text goes when
 * it is not edited (`planTextlessSetup`). The node state records each block that the render adds, and only a record that changes is
 * written. A node state that is not valid, or of an older version, gives no record and is not written.
 */
export const renderSetupText = async (
  deps: Deps,
  home: string,
  { config, texts, command, dryRun }: {
    readonly config: FactoryConfig; readonly texts: SetupTexts; readonly command: CommandName; readonly dryRun: boolean;
  },
): Promise<CliResult<SetupRender>> => {
  const templates = blockTemplatesFor(blockInputOf(config, texts)).filter((template) => setupBlockNames.includes(template.name));
  const plans = (await inspectBlocks(deps, home, templates)).map((status) => planBlock(status, false));
  const namesOf = (some: readonly BlockPlan[]): readonly string[] => some.map((plan) => plan.template.name);
  const kept = namesOf(plans.filter((plan) => ![...QUIET, ...SETUP_WRITES].includes(plan.action)));
  const changes = plans.filter((plan) => SETUP_WRITES.includes(plan.action));
  const layout = layoutOf(home);
  const read = await planFile(deps, layout.nodeJson, stateUpgradeFile);
  const state = read.ok && read.value.kind === 'current' ? read.value : null;
  const records = blockRecordsOf(state?.raw) ?? {};
  const textless = await planTextlessSetup(deps, layout, texts, records);
  const removals = textless.removals.filter(({ block }) => block !== null);
  const unrecorded = changes.filter(({ template }) => records[template.name] !== template.version);
  const stateText = state === null ? ok(null) : stateFileText(state, { state: stateUpgradeFile }, unrecorded, [], removals);
  if (!stateText.ok) return stateText;
  const node = state === null || stateText.value === null
    ? []
    : [{ path: layout.nodeJson, text: stateText.value, expected: state.text }];
  const wrote = dryRun ? ok(false) : await writeBlockPlans(deps, home, changes, command, { removals, node });
  if (!wrote.ok) return wrote;
  return ok({ changed: namesOf(changes), kept, removed: removals.map(({ name }) => name), textless: textless.kept });
};
