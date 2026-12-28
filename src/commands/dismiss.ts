import { asSentence, failure, usageError, type CliResult } from '../cli/errors.js';
import { displayLine, printable, tableLines, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import { loadConfig } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { hookSettingsPlaceOf, type ReturnDone, type ReturnPlan } from '../core/claude-settings.js';
import type { KeptCommit } from '../core/git.js';
import { locateHomeFolder } from '../core/home.js';
import { err, ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import type { PaneRow } from '../launch/tmux.js';
import {
  capitalize, commandLines, commands, commandText, dismissStopCases, dismissWords, files, flags, flagText, hookNames, program, roles, schemaIds, statusWords, workerListWords,
} from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import {
  countOf,
  dismissLine,
  dismissYesLine,
  fileListText,
  freeWorker,
  ignoredRemovalText,
  keptCommitText,
  lookAtWorkCopy,
  stashNoteOf,
  unlistedText,
  type DismissStop,
  type FreedWorker,
  type IgnoredFiles,
  type Unlisted,
  type WorkCopyLook,
} from '../workers/dismiss.js';
import { freeFolderWorker, planFolderDismiss, type FolderDismissPlan, type FreedFolderWorker } from '../workers/dismiss-folder.js';
import { readPanes } from '../workers/panes.js';
import { requireRecord, workCopyOf, type FolderWorkerRecord, type WorkerRemainder } from '../workers/registry.js';
import { readStatus } from '../workers/status-read.js';
import type { CopyWorkerStatus, WorkerState, WorkerStatus } from '../workers/status.js';
import { deletedDraftLine, draftFields, requireOtherPane, stopDrafts, stopStateText, type StopOutcome } from '../workers/stop.js';
import type { WorkItem, WorkItemPort } from '../workers/work-items.js';
import { shownOtherFiles, workerFilesIn, type WorkerFileList } from '../workers/worker-files.js';

export interface DismissOptions {
  readonly home: string | undefined;
  /** The words after the command: the id of the worker. With `idle` there is none. */
  readonly words: readonly string[];
  /** True for `--idle`: list the idle workers, and let the user pick. */
  readonly idle: boolean;
  /** True for `--yes`: do the free. Without it, the command is a dry run. */
  readonly yes: boolean;
  /** True for `--json`: stdout holds only the document. */
  readonly json: boolean;
}

const text = (line: string): OutLine => ({ level: 'text', text: line });
const warn = (line: string): OutLine => ({ level: 'warn', text: line });
const fail = (line: string): OutLine => ({ level: 'fail', text: line });

const IDLE_LINE = `${commands.dismiss} ${flagText(flags.idle)}`;
/** The most bytes of the ids on the standard input. */
const MAX_IDLE_ANSWER_BYTES = 64 * 1024;

const usage = (what: string): CliResult<never> =>
  usageError(what, `Run "${commandText(commands.dismiss)} ${flagText(flags.help)}".`);

/** The words of the command line: one id, or `--idle` with no id and no yes flag. */
const checkWords = (options: DismissOptions): CliResult<void> => {
  if (!options.idle) {
    return options.words.length === 1 ? ok(undefined) : usage(`${commands.dismiss} takes one argument: the id of the ${roles.worker}`);
  }
  if (options.words.length > 0) return usage(`${flagText(flags.idle)} takes no ${roles.worker} id`);
  return options.yes ? usage(`${flagText(flags.idle)} takes no ${flagText(flags.yes)}: the pick is the consent`) : ok(undefined);
};

const openItemsOf = (work: WorkItem): readonly string[] => (work.state === 'known' ? work.open : []);

/** A warning for the stash of the repo: it never stops a free. A stash that git can not read is a warning too. */
const stashWarningOf = async (deps: Deps, clone: string): Promise<readonly string[]> => {
  const note = await stashNoteOf(deps, clone);
  if (!note.ok) return [note.error.message];
  return note.value === null ? [] : [`${note.value}. The stash stays in the clone.`];
};

/** One STUCK line for each stop. */
const stopLines = (stops: readonly DismissStop[]): readonly OutLine[] =>
  stops.map(({ reason, remedy }) => fail(`${dismissWords.stuck} ${reason}. ${remedy}`));

/** The last line of a worker that is not freed now. */
const stuckEnd = (id: string): OutLine =>
  text(`Nothing changed for the ${roles.worker} ${id}. After these steps, run "${commandText(dismissLine(id))}" again.`);

/** The ignored files and the separate git repos in ignored folders that the removal of the work copy deletes. No line for none. */
const ignoredLines = (ignored: IgnoredFiles | null, verb: 'deletes' | 'deleted'): readonly OutLine[] => {
  const line = ignoredRemovalText(ignored, verb);
  return line === null ? [] : [text(line)];
};

/** The patches of an open `git am`, and a search for separate repos that did not look everywhere. */
const unlistedLines = (unlisted: Unlisted | null, verb: 'deletes' | 'deleted'): readonly OutLine[] =>
  unlisted === null ? [] : unlistedText(unlisted, verb).map(text);

/** The separate git repos in the ignored folders, for the JSON document. */
const ignoredRepoFacts = (ignored: IgnoredFiles | null) => ({
  ignoredRepos: ignored?.repos.folders ?? [],
  ...(ignored?.repos.unsearched === true ? { ignoredReposUnsearched: true } : {}),
});

/** The same facts for the JSON document. */
const unlistedFacts = (unlisted: Unlisted | null) => ({
  patches: unlisted?.patches?.names ?? [],
  ...(unlisted?.reposUnsearched === true ? { reposUnsearched: true } : {}),
});

const otherMoveLines = ({ otherPaths }: WorkerFileList, verb: 'Would move' | 'Moved', to: string): readonly OutLine[] => {
  const other = fileListText(shownOtherFiles(otherPaths), 'other', ['entry', 'entries']);
  return other === null ? [] : [text(`${verb} ${other.count} to ${to}: ${other.names}.`)];
};

/** The entries of the worker and the folder that they move to. No line for none. */
const workerFileLines = (filesToMove: WorkerFileList, verb: 'Would move' | 'Moved', to: string): readonly OutLine[] => {
  const { inbox, hasNotes } = filesToMove;
  const list = fileListText(inbox, 'inbox');
  return [
    ...(list === null ? [] : [text(`${verb} ${list.count} to ${to}: ${list.names}.`)]),
    ...(hasNotes ? [text(`${verb} the notes file ${files.sessionNotes} to ${to}.`)] : []),
    ...otherMoveLines(filesToMove, verb, to),
  ];
};

const dryDestination = (home: string): string => `a new folder in ${layoutOf(home).reviewsDir}`;

const otherCanStay = (home: string, id: string, { otherReadIncomplete }: WorkerFileList): readonly OutLine[] =>
  otherReadIncomplete ? [text(`Other entries can stay in ${displayLine(workerPathsOf(home, id).dir)}.`)] : [];

const wouldMoveLines = (home: string, id: string, workerFiles: WorkerFileList): readonly OutLine[] => [
  ...workerFileLines(workerFiles, 'Would move', dryDestination(home)), ...otherCanStay(home, id, workerFiles),
];

const movedLines = ({ kept, remaining }: Pick<FreedWorker, 'kept' | 'remaining'>): readonly OutLine[] => {
  const moved = kept === null ? [] : workerFileLines(kept.files, 'Moved', kept.folder);
  if (remaining === null) return moved;
  const { folder, paths, reachedCap } = remaining;
  const names = paths.map((name) => displayLine(name)).join(', ');
  const suffix = paths.length === 0 ? '' : ` with these entries: ${names}${reachedCap ? ' and more' : ''}`;
  return [...moved, text(`The folder ${displayLine(folder)} stays${suffix}.`)];
};

/** Where the commits of the work copy are after the free. */
const keptBranchLine = ({ head, branch }: { readonly head: string | null; readonly branch: string | null }): OutLine => {
  if (head === null) return text('The work copy has no commit.');
  return text(branch === null ? `The commit ${head} stays on another branch.` : `The branch ${branch} stays at the commit ${head}.`);
};

/** The commits that only the work copy names, and the names that keep them in the clone. No line for none. */
const wouldKeepLines = (older: readonly KeptCommit[]): readonly OutLine[] =>
  older.length === 0 ? [] : [text(`Would ${keptCommitText(older, 'keep')}.`)];

const keptCommitLines = (clone: string, older: readonly KeptCommit[]): readonly OutLine[] => {
  const [first] = older;
  if (first === undefined) return [];
  return [text(`${capitalize(keptCommitText(older))}. To see one, run "git -C ${shellWord(clone)} log ${first.ref}".`)];
};

/** What a dry run says about a session that does not wait at its prompt: it is a fact and not a stop, because the free ends it. */
const sessionLines = (state: WorkerState): readonly OutLine[] => {
  const { prompt, unknown } = workerListWords.states;
  if (state === prompt) return [];
  const fact = state === unknown ? 'The state of its session is not known.' : `Its session does not wait at its prompt now: ${state}.`;
  return [text(`${fact} The dismiss ends it.`)];
};

/** What a dry run says about the pane of the worker: a live pane ends, and a pane that ended is closed. */
const paneStepLines = ({ id, pane, running, state }: WorkerStatus): readonly OutLine[] => {
  if (pane === null) return [];
  if (!running) return [text(`Would close the ended pane ${pane} of the ${roles.worker} ${id}.`)];
  return [text(`Would end the pane ${pane} of the ${roles.worker} ${id}.`), ...sessionLines(state)];
};

/** What a free did to the pane of the worker. */
const stoppedLines = (stopped: StopOutcome, id: string): readonly OutLine[] => {
  if (stopped.kind === 'no-pane') return [];
  const [words, panes] = stopped.kind === 'stopped' ? ['Ended the pane', stopped.paneId] : ['Closed the ended pane', stopped.paneIds.join(', ')];
  return [
    text(`${words} ${panes} of the ${roles.worker} ${id}${stopStateText(stopped)}.`),
    ...stopDrafts(stopped).map((draft) => ({ ...text(deletedDraftLine(draft)), alwaysPrint: true })),
  ];
};

/** A warning for each open item that names the worker. The free does not change the board. */
const openItemLines = (id: string, work: WorkItem): readonly OutLine[] =>
  openItemsOf(work).map((item) =>
    warn(`The open item ${item} names the ${roles.worker} ${id}. To change that, run "${commandText(commandLines.itemUnassign)} ${item}".`));

/** What the run read of a worker with a work copy. `look` is null when no work copy is there. */
interface Seen {
  readonly entry: CopyWorkerStatus;
  readonly look: WorkCopyLook | null;
  readonly workerFiles: WorkerFileList;
}

const stopsOf = ({ look }: Seen): readonly DismissStop[] => look?.stops ?? [];

const dryRunLines = (home: string, seen: Seen): readonly OutLine[] => {
  const { entry, look, workerFiles } = seen;
  const { id, project } = entry;
  const stops = stopsOf(seen);
  return [
    ...stopLines(stops),
    ...paneStepLines(entry),
    ...(look === null
      ? [text(`The work copy ${workCopyOf(home, project, id)} is not there.`)]
      : [
          text(`Would remove the work copy ${look.workCopy}.`), keptBranchLine(look), ...wouldKeepLines(look.older),
          ...ignoredLines(look.ignored, 'deletes'), ...unlistedLines(look.unlisted, 'deletes'),
        ]),
    ...wouldMoveLines(home, id, workerFiles),
    text(`Would delete the record of the ${roles.worker} ${id} and its last-seen line.`),
    ...openItemLines(id, entry.workItem),
    stops.length > 0 ? stuckEnd(id) : text(`Nothing changed. Run "${commandText(dismissYesLine(id))}" to do it.`),
  ];
};

const freedLines = (home: string, { entry: { id, project, workItem }, look }: Seen, freed: FreedWorker): readonly OutLine[] => [
  ...stoppedLines(freed.stopped, id),
  ...movedLines(freed),
  ...(look === null
    ? [text(`The work copy ${workCopyOf(home, project, id)} is not there. ${capitalize(program)} did not look for commits there.`)]
    : [
        text(`Removed the work copy ${look.workCopy}.`), ...ignoredLines(freed.ignored, 'deleted'), ...unlistedLines(freed.unlisted, 'deleted'),
        keptBranchLine(freed), ...keptCommitLines(look.clone, freed.older),
      ]),
  text(`Deleted the record of the ${roles.worker} ${id}.`),
  ...openItemLines(id, workItem),
];

/** What the return of the settings file does, for a dry run and after a free. `claudeFolder` is the folder that holds it. */
const returnLines = (settingsFile: string, claudeFolder: string, plan: ReturnPlan, done: ReturnDone | null): readonly OutLine[] => {
  const dryRun = done === null;
  const file = `The settings file ${settingsFile}`;
  const removedFolder = `Removed the folder ${claudeFolder}, which ${program} made.`;
  const state = (): string => {
    switch (plan.state) {
      case 'as-before':
        if (plan.present === null) return `There was no settings file ${settingsFile} before ${program}, and there is none now.`;
        return `${file} ${dryRun ? 'would be' : 'is'} back as it was.`;
      case 'removed':
        return `${dryRun ? 'Would remove' : 'Removed'} the settings file ${settingsFile}, which ${program} made.`;
      case 'deleted':
        return `${file} is not there. ${capitalize(program)} does not make it again.`;
      case 'changed':
        if (plan.write === null) return `${file} holds no entry of ${program}, so ${program} writes nothing there.`;
        return dryRun
          ? `Would remove the entries of ${program} from ${settingsFile}. Your later changes would stay. The new text would have an indent of two spaces.`
          : `Removed the entries of ${program} from ${settingsFile}. Your later changes stay. The new text has an indent of two spaces.`;
    }
  };
  const folder = (): readonly OutLine[] => {
    if (!plan.removeFolder) return [];
    if (done === null) return [text(`Would remove the folder ${claudeFolder}, which ${program} made, if nothing else is in it.`)];
    return [text(done.folderRemoved ? removedFolder : `The folder ${claudeFolder} stays: ${done.folderStays}.`)];
  };
  return [
    text(state()),
    ...(plan.givenBack.length === 0 ? [] : [text(`${dryRun ? 'Would give back' : 'Gave back'} your value of ${plan.givenBack.join(' and ')}.`)]),
    ...plan.stays.map((key) => text(`${key} stays as it is: it is not the value that ${program} writes.`)),
    ...folder(),
  ];
};

/** What the dismiss does with the settings file, or why it does nothing there. */
const settingsLines = ({ folder, settingsFile, settings }: FolderDismissPlan, done: ReturnDone | null): readonly OutLine[] => {
  if (settings.kind === 'untouched') {
    return [warn(`No value is given back, and ${program} writes nothing in ${settingsFile}: ${settings.reason}.`)];
  }
  if (settings.kind === 'none') return [text(`No value is given back: ${settings.reason}.`)];
  return returnLines(settingsFile, hookSettingsPlaceOf(folder).claudeFolder, settings.plan, done);
};

/** What happens to the backup of the record, and to the facts that another worker of the folder gets. */
const backupLines = ({ backup, backupSpent, heir }: FolderDismissPlan, dryRun: boolean, copy: string | null): readonly OutLine[] => {
  const record = heir === null ? '' : `The record of the ${roles.worker} ${heir.worker.id}`;
  if (backup === null) {
    return heir === null ? [] : [text(`${record} ${dryRun ? 'would hold' : 'holds'} the facts of the settings file now.`)];
  }
  const copied = heir === null
    ? []
    : [text(copy === null ? `${record} would name a copy of the backup.` : `${record} names a copy of the backup now: ${copy}.`)];
  if (!backupSpent) {
    return [...copied, text(`The backup ${backup} stays. No record names it after the dismiss, so a later cleanup can remove it.`)];
  }
  return [...copied, text(`${dryRun ? 'Would delete' : 'Deleted'} the backup ${backup}, which is not needed then.`)];
};

/** The folder and the settings file, and what happens to them. `freed` is null for a dry run. */
const folderLines = (plan: FolderDismissPlan, freed: FreedFolderWorker | null): readonly OutLine[] => {
  const { folder, folderThere, copyFault } = plan;
  const backupFault = freed?.backupFault ?? null;
  return [
    ...(folderThere ? [text(`The folder ${folder} and its files stay.`)] : []),
    ...settingsLines(plan, freed?.returned ?? null),
    ...(backupFault === null
      ? backupLines(plan, freed === null, freed?.copy ?? null)
      : [warn(asSentence(`The backup ${plan.backup} stays: ${backupFault}`))]),
    ...(copyFault === null ? [] : [warn(`${capitalize(copyFault)}.`)]),
  ];
};

/** The same facts for the JSON document. */
const folderFacts = ({ settingsFile, backup, heir, settings }: FolderDismissPlan, copy: string | null) => {
  const returned = settings.kind === 'return' ? settings.plan : null;
  return {
    settingsFile,
    settingsBackup: backup,
    backupNamedBy: backup === null ? null : (heir?.worker.id ?? null),
    backupCopy: copy,
    settingsState: returned?.state ?? null,
    givenBack: returned?.givenBack ?? [],
    stays: returned?.stays ?? [],
    notGivenBack: settings.kind === 'return' ? null : settings.reason,
  };
};

const folderDryRunLines = (home: string, entry: WorkerStatus, plan: FolderDismissPlan, workerFiles: WorkerFileList): readonly OutLine[] => [
  ...paneStepLines(entry),
  ...folderLines(plan, null),
  ...wouldMoveLines(home, entry.id, workerFiles),
  text(`Would delete the record of the ${roles.worker} ${entry.id} and its last-seen line.`),
  ...openItemLines(entry.id, entry.workItem),
  text(`Nothing changed. Run "${commandText(dismissYesLine(entry.id))}" to do it.`),
];

const folderFreedLines = (entry: WorkerStatus, freed: FreedFolderWorker): readonly OutLine[] => [
  ...stoppedLines(freed.stopped, entry.id),
  ...folderLines(freed.plan, freed),
  ...movedLines(freed),
  text(`Deleted the record of the ${roles.worker} ${entry.id}.`),
  ...openItemLines(entry.id, entry.workItem),
];

/** What the run read before its first decision: the folder, the config, the session and the table of the workers. */
interface Facts {
  readonly home: string;
  readonly config: FactoryConfig;
  readonly session: string;
  /** The list of the panes that the run read once, or null when no session runs. */
  readonly panes: readonly PaneRow[] | null;
  readonly entries: readonly WorkerStatus[];
  readonly warnings: readonly string[];
}

const factsOf = async (
  deps: Deps,
  workItems: WorkItemPort,
  home: string,
  config: FactoryConfig,
  remedy: string,
): Promise<CliResult<Facts>> => {
  const session = config.core.node.id;
  const panes = await readPanes(deps, session, home, commandText(remedy));
  if (!panes.ok) return panes;
  const read = await readStatus(deps, { home, config, workItems, panes: panes.value });
  if (!read.ok) return read;
  return ok({ home, config, session, panes: panes.value, entries: read.value.entries, warnings: read.value.warnings });
};

/** Read the work copy and the files of a worker. It changes nothing. */
const seenOf = async (deps: Deps, { home, config }: Facts, entry: CopyWorkerStatus): Promise<CliResult<Seen>> => {
  const look = await lookAtWorkCopy(deps, home, config, entry);
  if (!look.ok) return look;
  const workerFiles = await workerFilesIn(deps, home, entry.id);
  return workerFiles.ok ? ok({ entry, look: look.value, workerFiles: workerFiles.value }) : workerFiles;
};

/** The output of `dismiss ID`: the lines, and the JSON document with the facts of the one worker. */
const outputOfWorker = (
  options: DismissOptions, home: string, warnings: readonly string[], worker: Readonly<Record<string, unknown>>,
) => (lines: readonly OutLine[], freed: boolean, more: Readonly<Record<string, unknown>> = {}): CommandOutput => ({
  lines,
  json: { schema: schemaIds.dismiss, home, idle: false, yes: options.yes, freed, workers: [{ ...worker, ...more }] },
  warnings,
  failed: false,
});

/** The entry of one worker in the table that the run read. */
const entryIn = (facts: Facts, id: string): CliResult<WorkerStatus> => {
  const entry = facts.entries.find((candidate) => candidate.id === id);
  return entry === undefined
    ? failure(`cannot read the state of the ${roles.worker} ${id}`, `Run "${commandText(dismissLine(id))}" again.`)
    : ok(entry);
};

/** The entries of the worker, as the JSON document names them. */
const workerFileFacts = (kept: WorkerFileList | null, remaining: WorkerRemainder | null = null) => ({
  inbox: kept?.inbox.paths ?? [],
  ...(kept?.hasNotes === true ? { notes: [files.sessionNotes] } : {}),
  otherFiles: { ...shownOtherFiles(kept?.otherPaths ?? []), ...(remaining === null ? {} : { remaining }) },
});

/** What a free did, as the JSON document says it. */
const freedFacts = ({ stopped, kept, remaining }: Pick<FreedWorker, 'stopped' | 'kept' | 'remaining'>) => ({
  ended: stopped.kind !== 'no-pane',
  ...draftFields(stopDrafts(stopped)),
  movedTo: kept?.folder ?? null,
  ...workerFileFacts(kept?.files ?? null, remaining),
});

/** The same free facts for a work copy in single-worker and idle output. */
const freedCopyFacts = (freed: FreedWorker) => ({
  ...freedFacts(freed),
  branch: freed.branch,
  head: freed.head,
  keptCommits: freed.older,
  ignored: freed.ignored?.paths ?? [],
  ...ignoredRepoFacts(freed.ignored),
  ...unlistedFacts(freed.unlisted),
});

/**
 * `dismiss ID` for a worker with a folder of the user: the dry run, or the free with the yes flag. The folder and its files stay, so
 * there is no look at files or commits there.
 */
const dismissFolder = async (
  deps: Deps, options: DismissOptions, workItems: WorkItemPort, home: string, config: FactoryConfig, record: FolderWorkerRecord,
): Promise<CliResult<CommandOutput>> => {
  const { id, folder } = record;
  const facts = await factsOf(deps, workItems, home, config, dismissLine(id));
  if (!facts.ok) return facts;
  const { session, panes, warnings } = facts.value;
  const found = entryIn(facts.value, id);
  if (!found.ok) return found;
  const entry = found.value;
  const workerFiles = await workerFilesIn(deps, home, id);
  if (!workerFiles.ok) return workerFiles;
  const outputOf = outputOfWorker(options, home, warnings, {
    id,
    project: null,
    folder,
    openItems: entry.workItem.state === 'known' ? entry.workItem.open : null,
    stuck: [],
  });
  if (!options.yes) {
    const plan = await planFolderDismiss(deps, home, record);
    if (!plan.ok) return plan;
    const details = { ...workerFileFacts(workerFiles.value), ...folderFacts(plan.value, null) };
    return ok(outputOf(folderDryRunLines(home, entry, plan.value, workerFiles.value), false, details));
  }
  const freed = await freeFolderWorker(deps, { home, session, workerId: id, panes });
  if (!freed.ok) return freed;
  const { plan, copy } = freed.value;
  return ok(outputOf(folderFreedLines(entry, freed.value), true, { ...freedFacts(freed.value), ...folderFacts(plan, copy) }));
};

/** `dismiss ID`: the look, then the dry run, or the free with the yes flag. A stop ends the run with every flag (exit 1). */
const dismissOne = async (deps: Deps, options: DismissOptions, registry: RecipeRegistry, workItems: WorkItemPort): Promise<CliResult<CommandOutput>> => {
  const [id = ''] = options.words;
  const again = dismissLine(id);
  const located = await locateHomeFolder(deps, options.home, commands.dismiss);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const record = await requireRecord(deps, home, id, commandText(commands.dismiss));
  if (!record.ok) return record;
  if (record.value.folder !== undefined) return dismissFolder(deps, options, workItems, home, loaded.value, record.value);
  const read = await factsOf(deps, workItems, home, loaded.value, again);
  if (!read.ok) return read;
  const facts = read.value;
  const found = entryIn(facts, id);
  if (!found.ok) return found;
  const entry = found.value;
  if ('folder' in entry) return failure(`the record of the ${roles.worker} ${id} changed`, `Run "${commandText(again)}" again.`);
  const checked = await seenOf(deps, facts, entry);
  if (!checked.ok) return checked;
  const seen = checked.value;
  const { look, workerFiles } = seen;
  const stops = stopsOf(seen);
  const warnings = [...facts.warnings, ...(look === null ? [] : await stashWarningOf(deps, look.clone))];
  const outputOf = outputOfWorker(options, home, warnings, {
    id,
    project: entry.project,
    openItems: entry.workItem.state === 'known' ? entry.workItem.open : null,
    stuck: stops.map(({ reason }) => reason),
    keptCommits: look?.older ?? [],
    ignored: look?.ignored.paths ?? [],
    ...ignoredRepoFacts(look?.ignored ?? null),
    ...unlistedFacts(look?.unlisted ?? null),
  });
  if (!options.yes || stops.length > 0) {
    const details = { branch: look?.branch ?? null, head: look?.head ?? null, ...workerFileFacts(workerFiles) };
    const shown = outputOf(options.yes ? [...stopLines(stops), stuckEnd(id)] : dryRunLines(home, seen), false, details);
    return ok(stops.length > 0 ? { ...shown, failed: true, exitCode: 1 } : shown);
  }
  const freed = await freeWorker(deps, { home, session: facts.session, workerId: id, panes: facts.panes }, look);
  if (!freed.ok) return freed;
  return ok(outputOf(freedLines(home, seen, freed.value), true, freedCopyFacts(freed.value)));
};

const stateText = (entry: WorkerStatus): string => (entry.running ? entry.state : statusWords.stopped);

/**
 * The workers that `dismiss --idle` lists and lets the user pick: idle (a live pane at its prompt with an old event) and with a
 * work item that the board knows and that has no open item. The idle state alone never lists a worker, and a work item that is
 * unknown never does.
 */
const listableOf = (entries: readonly WorkerStatus[]): readonly CopyWorkerStatus[] =>
  entries.filter((entry): entry is CopyWorkerStatus => !('folder' in entry) && entry.idle && entry.noOpenWork);

/** The ids of an answer: words parted by spaces or commas, each once, in order. */
const idsOf = (answer: string): readonly string[] => [...new Set(answer.split(/[\s,]+/).filter((word) => word !== ''))];

/** The lines, the facts of each free, and the ids that could not be freed. */
interface PicksDone {
  readonly lines: readonly OutLine[];
  readonly freed: ReadonlyMap<string, FreedWorker>;
  readonly stuck: readonly string[];
}

const freedBeforeFault = (freed: ReadonlyMap<string, FreedWorker>): string => {
  if (freed.size === 0) return '';
  const lines = [`Freed before this fault: ${[...freed.keys()].join(', ')}.`];
  for (const [id, result] of freed) {
    const kept = result.older.length === 0 ? [] : [text(`${capitalize(keptCommitText(result.older))}.`)];
    const details = [...movedLines(result), ...kept, ...ignoredLines(result.ignored, 'deleted'), ...unlistedLines(result.unlisted, 'deleted')]
      .map((line) => line.text);
    if (details.length > 0) lines.push(`${id}: ${details.join(' ')}`);
  }
  return ` ${lines.join(' ')}`;
};

/**
 * A pick with a stop gets STUCK lines. A worker that began to work after the list gets no signal, and that is a fault. A fault
 * names each worker that was freed, where its files went, and its deleted ignored files.
 */
const freePicks = async (deps: Deps, { home, session, panes }: Facts, picks: readonly Seen[]): Promise<CliResult<PicksDone>> => {
  const lines: OutLine[] = [];
  const freed = new Map<string, FreedWorker>();
  const stuck: string[] = [];
  for (const pick of picks) {
    const { id } = pick.entry;
    const stops = stopsOf(pick);
    if (stops.length > 0) {
      lines.push(...stopLines(stops), stuckEnd(id));
      stuck.push(id);
      continue;
    }
    const done = await freeWorker(deps, { home, session, workerId: id, panes, allowed: dismissStopCases }, pick.look);
    if (!done.ok) return err({ ...done.error, message: `${asSentence(done.error.message)}${freedBeforeFault(freed)}` });
    lines.push(...freedLines(home, pick, done.value));
    freed.set(id, done.value);
  }
  return ok({ lines, freed, stuck });
};

/** A worker of the list step: its entry, and what the run read of it, or the fault of that read. */
interface ListedWorker {
  readonly entry: CopyWorkerStatus;
  readonly seen: CliResult<Seen>;
}

const NO_IGNORED: IgnoredFiles = { paths: [], reachedCap: false, repos: { folders: [], unsearched: false } };

const ignoredIn = ({ seen }: ListedWorker): IgnoredFiles | null => (seen.ok ? (seen.value.look?.ignored ?? NO_IGNORED) : null);

/** The rows of the list, and below them the ignored files, the stops and the read fault of each worker by name. */
const listLines = (home: string, listed: readonly ListedWorker[]): readonly OutLine[] => [
  ...tableLines(
    Object.values(dismissWords.columns),
    listed.map((worker) => [worker.entry.id, worker.entry.project, stateText(worker.entry), countOf(ignoredIn(worker))].map((cell) => displayLine(cell))),
  ),
  ...listed.flatMap(({ entry: { id }, seen }) => {
    const about = seen.ok
      ? [
          ...ignoredLines(seen.value.look?.ignored ?? null, 'deletes'),
          ...unlistedLines(seen.value.look?.unlisted ?? null, 'deletes'),
          ...wouldKeepLines(seen.value.look?.older ?? []),
          ...otherMoveLines(seen.value.workerFiles, 'Would move', dryDestination(home)),
          ...otherCanStay(home, id, seen.value.workerFiles),
          ...stopLines(stopsOf(seen.value)),
        ]
      : [fail(asSentence(seen.error.message))];
    return about.map((line) => ({ ...line, text: `${id}: ${line.text}` }));
  }),
];

/** The entry of the JSON for a worker of the list. At the cap, `ignoredCount` is the cap, and `ignoredMore` is true. Null means not read. */
const listedFacts = (worker: ListedWorker, freed?: FreedWorker) => {
  const ignored = freed === undefined ? ignoredIn(worker) : (freed.ignored ?? NO_IGNORED);
  const { entry, seen } = worker;
  const stuck = seen.ok ? stopsOf(seen.value).map(({ reason }) => reason) : [seen.error.message];
  return {
    id: entry.id,
    project: entry.project,
    state: stateText(entry),
    ignoredCount: ignored?.paths.length ?? null,
    ignoredMore: ignored?.reachedCap ?? false,
    ...(freed === undefined ? { ignored: ignored?.paths ?? null, ...(ignored === null ? { ignoredRepos: null } : ignoredRepoFacts(ignored)), stuck } : { ...freedCopyFacts(freed), stuck: [] }),
    ...(freed === undefined && seen.ok
      ? { keptCommits: seen.value.look?.older ?? [], ...unlistedFacts(seen.value.look?.unlisted ?? null), otherFiles: shownOtherFiles(seen.value.workerFiles.otherPaths) }
      : {}),
  };
};

/** One line of ids from the terminal, or the first line of the standard input. A closed input with no text is an empty answer. */
const readIdleAnswer = async (deps: Deps, shown: string): Promise<CliResult<string>> => {
  if (deps.stdinIsTTY) {
    return deps.prompt(printable(`${shown}Dismiss which ${roles.worker}s? Type their ids with spaces, or press Enter to end nothing: `));
  }
  const answer = await deps.readStdin(MAX_IDLE_ANSWER_BYTES, hookNames.stdinTimeoutMs);
  return answer.ok ? ok(answer.value.split(/[\r\n]/, 1)[0] ?? '') : answer;
};

/** The lines of a run with no pick. A run with no terminal says how to pick. */
const nothingPicked = (deps: Deps): readonly OutLine[] => [
  text('Nothing picked. Nothing changed.'),
  ...(deps.stdinIsTTY ? [] : [text(`To pick, run "${commandText(IDLE_LINE)}" in a terminal window, or give the ids on its standard input.`)]),
];

/** A picked worker as the list showed it, with a new look at its work. An id that the list did not show is a failure. */
const seenPick = async (deps: Deps, facts: Facts, listed: readonly ListedWorker[], id: string): Promise<CliResult<Seen>> => {
  const again = `run "${commandText(IDLE_LINE)}" again.`;
  const shown = listed.find(({ entry }) => entry.id === id);
  if (shown === undefined) {
    return failure(
      `the ${roles.worker} ${id} is not in the list of idle ${roles.worker}s`,
      `Run "${commandText(commands.status)}" to see the state of each ${roles.worker}, or ${again}`,
    );
  }
  if (!shown.seen.ok) return shown.seen;
  const record = await requireRecord(deps, facts.home, id, commandText(commands.dismiss));
  if (!record.ok) return record;
  // Another worker can have the id now. The list did not show that worker.
  if (record.value.project !== shown.entry.project) return failure(`the project of the ${roles.worker} ${id} changed`, capitalize(again));
  return seenOf(deps, facts, shown.entry);
};

/**
 * The pick step of `dismiss --idle` reads one line from a terminal or from bounded standard input. After the answer, every picked id
 * must be in the list, and every work copy is looked at again before the first change. Then each picked worker is freed as
 * `dismiss ID --yes` frees it. The list goes to stdout before the question. For JSON, the list is part of the terminal question.
 * The result names the ignored files from the final read for each free.
 */
const pickAndFree = async (deps: Deps, facts: Facts, listed: readonly ListedWorker[], json: JsonDoc, asJson: boolean): Promise<CliResult<CommandOutput>> => {
  const tableText = `${listLines(facts.home, listed).map((line) => printable(line.text)).join('\n')}\n`;
  const shown = asJson ? ok(undefined) : await deps.writeStdout(tableText);
  if (!shown.ok) return shown;
  const answer = await readIdleAnswer(deps, asJson ? tableText : '');
  if (!answer.ok) return answer;
  const ids = idsOf(answer.value);
  if (ids.length === 0) return ok({ lines: nothingPicked(deps), json, warnings: facts.warnings, failed: false });
  const picks: Seen[] = [];
  for (const id of ids) {
    const pick = await seenPick(deps, facts, listed, id);
    if (!pick.ok) return pick;
    picks.push(pick.value);
  }
  // The panes are read again: a worker can have a new pane after the wait for the answer.
  const panes = await readPanes(deps, facts.session, facts.home, commandText(IDLE_LINE));
  if (!panes.ok) return panes;
  const other = requireOtherPane(deps, panes.value ?? [], ids, IDLE_LINE);
  if (!other.ok) return other;
  const clones = new Set(picks.flatMap(({ look }) => (look === null ? [] : [look.clone])));
  const warnings = [...facts.warnings];
  for (const clone of clones) warnings.push(...(await stashWarningOf(deps, clone)));
  const done = await freePicks(deps, { ...facts, panes: panes.value }, picks);
  if (!done.ok) return done;
  const { lines, freed, stuck } = done.value;
  return ok({
    lines,
    json: {
      ...json, freed: freed.size > 0, picked: ids, stuck,
      workers: listed.map((worker) => listedFacts(worker, freed.get(worker.entry.id))),
    },
    warnings,
    failed: stuck.length > 0,
    ...(stuck.length > 0 ? { exitCode: 1 } : {}),
  });
};

/**
 * `dismiss --idle`: lists the idle workers that have no open work, with their state and the ignored files that their free deletes.
 * Then the pick step reads the ids to dismiss. With no pick, nothing changes.
 */
const dismissIdle = async (deps: Deps, options: DismissOptions, registry: RecipeRegistry, workItems: WorkItemPort): Promise<CliResult<CommandOutput>> => {
  const located = await locateHomeFolder(deps, options.home, commands.dismiss);
  if (!located.ok) return located;
  const home = located.value;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const facts = await factsOf(deps, workItems, home, loaded.value, IDLE_LINE);
  if (!facts.ok) return facts;
  const listed: ListedWorker[] = [];
  for (const entry of listableOf(facts.value.entries)) listed.push({ entry, seen: await seenOf(deps, facts.value, entry) });
  const json = { schema: schemaIds.dismiss, home, idle: true, yes: false, freed: false, workers: listed.map((worker) => listedFacts(worker)), picked: [], stuck: [] };
  if (listed.length === 0) return ok({ lines: [text(`No idle ${roles.worker}s.`)], json, warnings: facts.value.warnings, failed: false });
  return pickAndFree(deps, facts.value, listed, json, options.json);
};

/**
 * `dismiss ID`: ends a worker and frees its work copy. It is a dry run, and `--yes` does the free. `dismiss --idle` lists the idle
 * workers and lets the user pick. Two reasons stop a free, and no flag passes them (exit 1): changed or untracked files, and commits
 * on no branch. The free ends the pane, reads the commits again under the state lock, gives each older commit that only the work
 * copy names a name in the clone, moves the files of the worker to a reviews folder, removes the work copy with the plain git command (no force), and deletes the last-seen line and the record. The removal also
 * deletes the ignored files of the work copy and the patches of an open `git am`, so the dry run and the free name them (read before
 * the removal). A separate git repo below tracked files counts as a changed file. The branch stays.
 *
 * A worker with a folder of the user has its own path (`dismissFolder`): the folder and its files stay. It gives back the values of
 * the user in the settings file, moves the files of the worker, and deletes the record.
 */
export const runDismiss = async (
  deps: Deps,
  options: DismissOptions,
  registry: RecipeRegistry,
  workItems: WorkItemPort,
): Promise<CliResult<CommandOutput>> => {
  const checked = checkWords(options);
  if (!checked.ok) return checked;
  return options.idle ? dismissIdle(deps, options, registry, workItems) : dismissOne(deps, options, registry, workItems);
};
