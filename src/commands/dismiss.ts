import { isDeepStrictEqual } from 'node:util';
import { asSentence, failure, usageError, type CliResult } from '../cli/errors.js';
import { displayLine, printable, tableLines, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import { ACCEPT_ANSWER, type Deps } from '../core/deps.js';
import { hookSettingsPlaceOf, type ReturnDone, type ReturnPlan } from '../core/claude-settings.js';
import type { IgnoredList } from '../core/git.js';
import { locateHomeFolder } from '../core/home.js';
import { err, ok, type Result } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import type { PaneRow } from '../launch/tmux.js';
import { capitalize, commandLines, commands, commandText, dismissWords, files, flags, flagText, lastSeen, program, roles, schemaIds, statusWords } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import {
  checkPushed,
  dismissLine,
  fetchClone,
  freeWorker,
  ignoredIn,
  workerFilesIn,
  planDismiss,
  requireEndable,
  stashNoteOf,
  type DismissPlan,
  type DismissStop,
  type FreedWorker,
  type WorkerFileList,
  type PushedCheck,
} from '../workers/dismiss.js';
import { freeFolderWorker, planFolderDismiss, type FolderDismissPlan, type FreedFolderWorker } from '../workers/dismiss-folder.js';
import { readOwnLastSeen } from '../workers/last-seen.js';
import { requireOtherPane } from '../workers/lifecycle.js';
import { readPanes } from '../workers/panes.js';
import { requireRecord, type FolderWorkerRecord } from '../workers/registry.js';
import { readStatus } from '../workers/status-read.js';
import type { CopyWorkerStatus, WorkerStatus } from '../workers/status.js';
import type { StopOutcome } from '../workers/stop.js';
import { unknownItem, type WorkItem, type WorkItemPort } from '../workers/work-items.js';

export interface DismissOptions {
  readonly home: string | undefined;
  /** The words after the command: the id of the worker. With `idle` there is none. */
  readonly words: readonly string[];
  /** True for `--idle`: list the idle workers, and let the user pick. */
  readonly idle: boolean;
  /** True for `--yes`: do the free. Without it, the command is a dry run. */
  readonly yes: boolean;
  /** True for `--force`: with `--yes`, the consent to each reason that needs one. The command then asks nothing. */
  readonly force: boolean;
  /** True for `--json`: the command asks no question, and stdout holds only the document. */
  readonly json: boolean;
}

const text = (line: string): OutLine => ({ level: 'text', text: line });
const warn = (line: string): OutLine => ({ level: 'warn', text: line });
const fail = (line: string): OutLine => ({ level: 'fail', text: line });

const IDLE_LINE = `${commands.dismiss} ${flagText(flags.idle)}`;
const MAX_IDLE_ANSWER_BYTES = 200;

/** The command that frees a worker, without the program name. */
const yesLine = (id: string): string => `${dismissLine(id)} ${flagText(flags.yes)}`;

/** The command that frees a worker with the consent to each reason that needs one, without the program name. */
const forceLine = (id: string): string => `${yesLine(id)} ${flagText(flags.force)}`;

const usage = (what: string): CliResult<never> =>
  usageError(what, `Run "${commandText(commands.dismiss)} ${flagText(flags.help)}".`);

/** The words of the command line: one id, or `--idle` with no id, no yes flag and no force flag. */
const checkWords = (options: DismissOptions): CliResult<void> => {
  if (!options.idle) {
    return options.words.length === 1 ? ok(undefined) : usage(`${commands.dismiss} takes one argument: the id of the ${roles.worker}`);
  }
  if (options.words.length > 0) return usage(`${flagText(flags.idle)} takes no ${roles.worker} id`);
  if (options.yes) return usage(`${flagText(flags.idle)} takes no ${flagText(flags.yes)}: the pick is the consent`);
  return options.force
    ? usage(`${flagText(flags.idle)} takes no ${flagText(flags.force)}: use "${commandText(forceLine('ID'))}" for one ${roles.worker}`)
    : ok(undefined);
};

/** What the run read of one worker before its first change: the plan, what the board says of its work, and the check of its work. */
interface Inspected {
  readonly plan: DismissPlan;
  readonly work: WorkItem;
  /** The cause of the fetch that failed, or null. */
  readonly remoteFault: string | null;
  readonly check: PushedCheck;
}

/** The heads that the board recorded for the closed items of the worker: a merge holds them, so they count as pushed. */
const mergedHeadsOf = (work: WorkItem): readonly string[] => (work.state === 'known' ? work.mergedPrHeads : []);

const openItemsOf = (work: WorkItem): readonly string[] => (work.state === 'known' ? work.open : []);

const openWorkConsents = (id: string, work: WorkItem): readonly string[] =>
  openItemsOf(work).map((item) => `the ${roles.worker} ${id} has open work: ${item}`);

/**
 * The checks of the path and of the work for the workers of one run. Each clone is fetched once for the run: a later call for a
 * worker of the same clone uses the answer of the first fetch, so every worker of a clone is judged by one state of the remote.
 */
const inspectorOf = (deps: Deps, home: string, config: FactoryConfig): ((entry: CopyWorkerStatus) => Promise<CliResult<Inspected>>) => {
  const fetched = new Map<string, CliResult<void>>();
  return async ({ id, project, workItem: work }) => {
    const plan = await planDismiss(deps, home, config, { id, project });
    if (!plan.ok) return plan;
    const { clone } = plan.value;
    const fetch = fetched.get(clone) ?? (await fetchClone(deps, plan.value));
    fetched.set(clone, fetch);
    const remoteFault = fetch.ok ? null : fetch.error.message;
    const check = await checkPushed(deps, plan.value, { acceptedHeads: mergedHeadsOf(work), remoteFault });
    return check.ok ? ok({ plan: plan.value, work, remoteFault, check: check.value }) : check;
  };
};

/** The reasons of a free that need the consent of the user: `--yes` with an answer in the terminal, or `--force`. */
const consentsOf = ({ plan, work, check }: Inspected): readonly string[] => [
  ...(check.unpushed === null ? [] : [check.unpushed]),
  ...openWorkConsents(plan.id, work),
];

/** True when the commits are on the remote and the removal of the work copy loses no file and no commit. */
const isPushed = ({ stops, unpushed }: PushedCheck): boolean => stops.length === 0 && unpushed === null;

/** The session whose last-seen line belongs to the worker, or null when the worker has no line that it owns. */
const lineSessionOf = async (deps: Deps, home: string, id: string): Promise<CliResult<string | null>> => {
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return seen;
  return ok(seen.value.state === 'valid' ? seen.value.line[lastSeen.keys.sessionId] : null);
};

/** One line for the stash of the repo as a warning: it never stops a free. A stash that git can not read is a warning too. */
const stashWarningOf = async (deps: Deps, plan: DismissPlan): Promise<readonly string[]> => {
  const note = await stashNoteOf(deps, plan);
  if (!note.ok) return [note.error.message];
  return note.value === null ? [] : [`${note.value}. The stash stays in the clone.`];
};

/** One line for each reason that needs consent. */
const consentLines = (consents: readonly string[]): readonly OutLine[] => consents.map((reason) => warn(`${dismissWords.consent} ${reason}.`));

/** The lines of a worker that no flag frees now: one STUCK line with its step for each stop, and the reasons that need consent. */
const stopLines = (id: string, stops: readonly DismissStop[], consents: readonly string[]): readonly OutLine[] => [
  ...stops.map(({ reason, remedy }) => fail(`${dismissWords.stuck} ${reason}. ${remedy}`)),
  ...consentLines(consents),
  text(`Nothing changed for the ${roles.worker} ${id}. After these steps, run "${commandText(dismissLine(id))}" again.`),
];

/** What a consent does not lose: a work copy goes and its commits stay, or the folder of the user stays. */
const STAYS = { copy: 'Its commits stay in the clone.', folder: 'Its folder stays.' } as const;

/** The lines of a worker that waits for consent in a run that can not ask: the remedy names the command that gives it. */
const forceNeededLines = (id: string, consents: readonly string[], stays: string): readonly OutLine[] => [
  ...consents.map((reason) => fail(`${dismissWords.stuck} ${reason}.`)),
  text(`Nothing changed for the ${roles.worker} ${id}. To free it all the same, run "${commandText(forceLine(id))}". ${stays}`),
];

/** The ignored files that git does not hold: the removal of the work copy deletes them. */
const NO_IGNORED: IgnoredList = { paths: [], reachedCap: false };

/** The count of a list: "more than" the names that it holds when it reached the cap. No count for a list that the run did not read. */
const countOf = (list: IgnoredList | null): string => {
  if (list === null) return dismissWords.noCount;
  return list.reachedCap ? `more than ${list.paths.length}` : `${list.paths.length}`;
};

/**
 * The count and the first names of the files of one kind that the removal of the work copy deletes: the dry run says that it
 * `deletes` them, and the free says that it `deleted` them. A list that reached the cap says "more than" the names it holds. No line
 * for none.
 */
const deletedLines = (list: IgnoredList, kind: string, verb: 'deletes' | 'deleted'): readonly OutLine[] => {
  const { paths, reachedCap } = list;
  if (paths.length === 0 && !reachedCap) return [];
  const noun = !reachedCap && paths.length === 1 ? 'file' : 'files';
  const names = [paths.map((path) => displayLine(path)).join(', '), ...(reachedCap ? ['and more'] : [])].filter((part) => part !== '').join(' ');
  return [text(`The removal ${verb} ${countOf(list)} ${kind} ${noun}: ${names}.`)];
};

/** The ignored files that the removal of the work copy deletes. */
const ignoredLines = (ignored: IgnoredList, verb: 'deletes' | 'deleted'): readonly OutLine[] =>
  deletedLines(ignored, dismissWords.fileKinds.ignored, verb);

/** The inbox and notes files that the removal of the record deletes. */
const workerFileLines = ({ inbox, hasNotes }: WorkerFileList, verb: 'deletes' | 'deleted'): readonly OutLine[] => [
  ...deletedLines(inbox, dismissWords.fileKinds.inbox, verb),
  ...(hasNotes ? [text(`The removal ${verb} 1 notes file: ${files.sessionNotes}.`)] : []),
];

/** What the pane of the worker is now, for the words "end" and "close": a live pane ends, and a pane that ended is closed. */
const paneStep = (entry: WorkerStatus): 'end' | 'close' | null => {
  if (entry.pane === null) return null;
  return entry.running ? 'end' : 'close';
};

/** Where the commits of the work copy are after the free. The delete command shows only for the own branch when the remote holds its commits. */
const keptBranchLine = ({ plan, check }: Inspected): OutLine => {
  const head = check.head ?? dismissWords.noCommit;
  if (check.branch === null) return text(`The commit ${head} stays on another branch. A dismiss deletes no branch.`);
  const stays = `The branch ${check.branch} stays at the commit ${head}.`;
  if (check.branch !== plan.branch || !isPushed(check)) return text(`${stays} A dismiss deletes no branch.`);
  return text(`${stays} To delete it too, run "git -C ${shellWord(plan.clone)} branch -D ${shellWord(plan.branch)}".`);
};

/** The line for a worker whose work the board does not say: it is never shown as a worker with no open work. */
const unknownWorkLines = (id: string, work: WorkItem): readonly OutLine[] =>
  work.state === 'known' ? [] : [text(`The board does not say if the ${roles.worker} ${id} has open work.`)];

/** What a dry run says about the pane of the worker. */
const paneStepLines = (entry: WorkerStatus): readonly OutLine[] => {
  const step = paneStep(entry);
  if (step === null) return [];
  const words = step === 'end' ? 'Would end the pane' : 'Would close the ended pane';
  return [text(`${words} ${entry.pane} of the ${roles.worker} ${entry.id}.`)];
};

/** What a free did to the pane of the worker. */
const stoppedLines = (stopped: StopOutcome, id: string): readonly OutLine[] => {
  if (stopped.kind === 'no-pane') return [];
  const [words, panes] = stopped.kind === 'stopped' ? ['Ended the pane', stopped.paneId] : ['Closed the ended pane', stopped.paneIds.join(', ')];
  return [text(`${words} ${panes} of the ${roles.worker} ${id}.`)];
};

/** A warning for each open item that still names the worker after the free. */
const unassignLines = (id: string, work: WorkItem): readonly OutLine[] =>
  openItemsOf(work).map((item) =>
    warn(`The item ${item} still names the ${roles.worker} ${id}. To change that, run "${commandText(commandLines.itemUnassign)} ${item}".`));

const dryRunLines = (entry: WorkerStatus, inspected: Inspected, ignored: IgnoredList, workerFiles: WorkerFileList): readonly OutLine[] => {
  const { plan } = inspected;
  const consents = consentsOf(inspected);
  return [
    ...paneStepLines(entry),
    text(`Would remove the work copy ${plan.workCopy}.`),
    text(`Would delete the record of the ${roles.worker} ${plan.id} and its last-seen line.`),
    keptBranchLine(inspected),
    ...ignoredLines(ignored, 'deletes'),
    ...workerFileLines(workerFiles, 'deletes'),
    ...unknownWorkLines(plan.id, inspected.work),
    ...consentLines(consents),
    text(`Nothing changed. Run "${commandText(consents.length > 0 ? forceLine(plan.id) : yesLine(plan.id))}" to do it.`),
  ];
};

const freedLines = (inspected: Inspected, freed: FreedWorker, ignored: IgnoredList, workerFiles: WorkerFileList): readonly OutLine[] => {
  const { plan, work } = inspected;
  return [
    ...stoppedLines(freed.stopped, plan.id),
    text(`Removed the work copy ${plan.workCopy}.`),
    ...ignoredLines(ignored, 'deleted'),
    ...workerFileLines(workerFiles, 'deleted'),
    text(`Deleted the record of the ${roles.worker} ${plan.id}.`),
    keptBranchLine(inspected),
    ...unknownWorkLines(plan.id, work),
    ...unassignLines(plan.id, work),
  ];
};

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

const folderDryRunLines = (
  entry: WorkerStatus, plan: FolderDismissPlan, workerFiles: WorkerFileList, consents: readonly string[],
): readonly OutLine[] => [
  ...paneStepLines(entry),
  ...folderLines(plan, null),
  text(`Would delete the record of the ${roles.worker} ${entry.id} and its last-seen line.`),
  ...workerFileLines(workerFiles, 'deletes'),
  ...unknownWorkLines(entry.id, entry.workItem),
  ...consentLines(consents),
  text(`Nothing changed. Run "${commandText(consents.length > 0 ? forceLine(entry.id) : yesLine(entry.id))}" to do it.`),
];

const folderFreedLines = (entry: WorkerStatus, freed: FreedFolderWorker, workerFiles: WorkerFileList): readonly OutLine[] => [
  ...stoppedLines(freed.stopped, entry.id),
  ...folderLines(freed.plan, freed),
  ...workerFileLines(workerFiles, 'deleted'),
  text(`Deleted the record of the ${roles.worker} ${entry.id}.`),
  ...unknownWorkLines(entry.id, entry.workItem),
  ...unassignLines(entry.id, entry.workItem),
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

/** The exact work copy and the file lists that the command saw before it ended the pane. */
interface Removal {
  readonly inspected: Inspected;
  readonly lineSession: string | null;
  readonly ignored: IgnoredList;
  readonly workerFiles: WorkerFileList;
}

/** The session of the worker is the one that the command saw. */
const requireSameSession = async (deps: Deps, home: string, id: string, shown: string | null): Promise<CliResult<void>> => {
  const session = await lineSessionOf(deps, home, id);
  if (!session.ok) return session;
  return session.value === shown ? ok(undefined) : failure(`the session of the ${roles.worker} changed`);
};

/** The files that the removal of the record deletes are those that the command saw. */
const requireSameFiles = async (deps: Deps, home: string, id: string, shown: WorkerFileList): Promise<CliResult<void>> => {
  const workerFiles = await workerFilesIn(deps, home, id);
  if (!workerFiles.ok) return workerFiles;
  if (!isDeepStrictEqual(workerFiles.value.inbox, shown.inbox)) return failure('the list of inbox files changed');
  return workerFiles.value.hasNotes === shown.hasNotes ? ok(undefined) : failure('the notes file changed');
};

/** Check the target again under the lock. The worker can resume or change projects while the command waits. */
const checkTarget = async (deps: Deps, { home, config }: Facts, removal: Removal): Promise<CliResult<void>> => {
  const { plan } = removal.inspected;
  const record = await requireRecord(deps, home, plan.id, commandText(commands.dismiss));
  if (!record.ok) return record;
  if (record.value.folder !== undefined || record.value.project !== plan.project) return failure(`the project of the ${roles.worker} changed`);
  const session = await requireSameSession(deps, home, plan.id, removal.lineSession);
  if (!session.ok) return session;
  const current = await planDismiss(deps, home, config, record.value);
  if (!current.ok) return current;
  if (current.value.workCopy !== plan.workCopy || current.value.gitDir !== plan.gitDir) return failure('the work copy changed');
  const ignored = await ignoredIn(deps, plan);
  if (!ignored.ok) return ignored;
  if (!isDeepStrictEqual(ignored.value, removal.ignored)) return failure('the list of ignored files changed');
  return requireSameFiles(deps, home, plan.id, removal.workerFiles);
};

/** The failure of a check that runs under the lock. The caller returns a stop for safety as it is. */
const notFreed = (id: string, reason: string): CliResult<never> =>
  failure(`${reason}, so the ${roles.worker} ${id} was not freed`, `Check the cause. Then run "${commandText(dismissLine(id))}" again.`);

/** The board again: a known work item stays known, and no open item is new. The value is what the board says now. */
const workAgain = async (deps: Deps, workItems: WorkItemPort, home: string, id: string, first: WorkItem): Promise<Result<WorkItem, string>> => {
  const read = await workItems.itemsOf(deps, home, [id]);
  const work = read.ok ? (read.value.get(id) ?? unknownItem) : unknownItem;
  if (first.state === 'known' && work.state !== 'known') {
    return err(read.ok ? `the board no longer says what work the ${roles.worker} ${id} has` : `cannot read the board: ${read.error.message}`);
  }
  const shown = openItemsOf(first);
  const added = openItemsOf(work).filter((item) => !shown.includes(item));
  return added.length > 0 ? err(`the ${roles.worker} ${id} has new open work: ${added.join(', ')}`) : ok(work);
};

/** Check the board and the work copy again under the lock. Use the remote branches of the first fetch. */
const recheck = async (deps: Deps, workItems: WorkItemPort, facts: Facts, removal: Removal): Promise<CliResult<void>> => {
  const { home } = facts;
  const first = removal.inspected;
  const { plan, remoteFault } = first;
  const stopped = (reason: string): CliResult<never> => notFreed(plan.id, reason);
  const board = await workAgain(deps, workItems, home, plan.id, first.work);
  if (!board.ok) return stopped(board.error);
  const work = board.value;
  const target = await checkTarget(deps, facts, removal);
  if (!target.ok) return target.error.kind === 'safety' ? target : stopped(target.error.message);
  const now = await checkPushed(deps, plan, { acceptedHeads: mergedHeadsOf(work), remoteFault });
  if (!now.ok) return stopped(now.error.message);
  const { head, stops, unpushed } = now.value;
  if (head !== first.check.head) {
    return stopped(`the head of the work copy moved from ${first.check.head ?? dismissWords.noCommit} to ${head ?? dismissWords.noCommit} after the first check`);
  }
  const reasons = [...stops.map(({ reason }) => reason), ...(unpushed === null || first.check.unpushed !== null ? [] : [unpushed])];
  if (reasons.length > 0) return stopped(reasons.join('; '));
  // Two branches can have the same head. Never give the delete command for a branch that the work copy left.
  return now.value.branch === first.check.branch ? ok(undefined) : stopped('the branch of the work copy changed');
};

/** The free of a worker that passed every check, with the check again right before the removal. */
const free = (deps: Deps, workItems: WorkItemPort, facts: Facts, removal: Removal): Promise<CliResult<FreedWorker>> =>
  freeWorker(deps, {
    home: facts.home, session: facts.session, panes: facts.panes, plan: removal.inspected.plan, lineSession: removal.lineSession,
    beforeRemoval: () => recheck(deps, workItems, facts, removal),
  });

/** The check of a free of a worker with a folder, right before its first change under the lock. */
const recheckFolder = async (
  deps: Deps, workItems: WorkItemPort, home: string, entry: WorkerStatus,
  shown: { readonly lineSession: string | null; readonly workerFiles: WorkerFileList },
): Promise<CliResult<void>> => {
  const board = await workAgain(deps, workItems, home, entry.id, entry.workItem);
  if (!board.ok) return notFreed(entry.id, board.error);
  const session = await requireSameSession(deps, home, entry.id, shown.lineSession);
  const same = session.ok ? await requireSameFiles(deps, home, entry.id, shown.workerFiles) : session;
  if (same.ok || same.error.kind === 'safety') return same;
  return notFreed(entry.id, same.error.message);
};

/** Asks one question for every reason that needs consent. The default answer is no. */
const askConsent = async (deps: Deps, id: string, consents: readonly string[], stays: string): Promise<CliResult<boolean>> => {
  const shown = consentLines(consents).map((line) => printable(line.text));
  const answer = await deps.prompt([...shown, '', printable(`Free the ${roles.worker} ${id} all the same? ${stays} [y/N] `)].join('\n'));
  return answer.ok ? ok(ACCEPT_ANSWER.test(answer.value.trim())) : answer;
};

/** The output of `dismiss ID`: the lines, and the JSON document with the facts of the one worker. */
const outputOfWorker = (
  options: DismissOptions, home: string, warnings: readonly string[], worker: Readonly<Record<string, unknown>>,
) => (lines: readonly OutLine[], freed: boolean, more: Readonly<Record<string, unknown>> = {}): CommandOutput => ({
  lines,
  json: { schema: schemaIds.dismiss, home, idle: false, yes: options.yes, force: options.force, freed, workers: [{ ...worker, ...more }] },
  warnings,
  failed: false,
});

/** A run that changes nothing and exits 1. */
const blockedOutput = (output: CommandOutput): CommandOutput => ({ ...output, failed: true, exitCode: 1 });

/**
 * The consent of a run with the yes flag: null when the run can go on, else the output of a run that changes nothing. A run that can
 * not ask, and a run for JSON, needs the force flag.
 */
const consentStop = async (
  deps: Deps, options: DismissOptions, id: string, consents: readonly string[], stays: string,
  outputOf: ReturnType<typeof outputOfWorker>,
): Promise<CliResult<CommandOutput | null>> => {
  if (consents.length === 0 || options.force) return ok(null);
  if (options.json || deps.promptTerminal() === null) return ok(blockedOutput(outputOf(forceNeededLines(id, consents, stays), false)));
  const agreed = await askConsent(deps, id, consents, stays);
  if (!agreed.ok) return agreed;
  return ok(agreed.value ? null : outputOf([text('Nothing changed.')], false));
};

/** The entry of one worker in the table that the run read. */
const entryIn = (facts: Facts, id: string): CliResult<WorkerStatus> => {
  const entry = facts.entries.find((candidate) => candidate.id === id);
  return entry === undefined
    ? failure(`cannot read the state of the ${roles.worker} ${id}`, `Run "${commandText(dismissLine(id))}" again.`)
    : ok(entry);
};

/** The inbox and notes files of the worker, as the JSON document names them. */
const workerFileFacts = ({ inbox, hasNotes }: WorkerFileList) => ({ inbox: inbox.paths, ...(hasNotes ? { notes: [files.sessionNotes] } : {}) });

/**
 * `dismiss ID` for a worker with a folder of the user: the check of the session and of the open work, then the dry run, or the free
 * with the yes flag. The folder and its files stay, so there is no check of files or commits there.
 */
const dismissFolder = async (
  deps: Deps, options: DismissOptions, workItems: WorkItemPort, home: string, config: FactoryConfig, record: FolderWorkerRecord,
): Promise<CliResult<CommandOutput>> => {
  const { id, folder } = record;
  const again = dismissLine(id);
  const facts = await factsOf(deps, workItems, home, config, again);
  if (!facts.ok) return facts;
  const found = entryIn(facts.value, id);
  if (!found.ok) return found;
  const entry = found.value;
  const endable = requireEndable(entry);
  const stops = endable.ok ? [] : [endable.error];
  const consents = openWorkConsents(id, entry.workItem);
  const outputOf = outputOfWorker(options, home, facts.value.warnings, {
    id,
    project: null,
    folder,
    openItems: entry.workItem.state === 'known' ? entry.workItem.open : null,
    stuck: stops.map(({ reason }) => reason),
    needsConsent: consents,
  });
  if (stops.length > 0) return ok(blockedOutput(outputOf(stopLines(id, stops, consents), false)));
  const workerFiles = await workerFilesIn(deps, home, id);
  if (!workerFiles.ok) return workerFiles;
  const deleted = workerFileFacts(workerFiles.value);
  if (!options.yes) {
    const plan = await planFolderDismiss(deps, home, record);
    if (!plan.ok) return plan;
    const lines = folderDryRunLines(entry, plan.value, workerFiles.value, consents);
    return ok(outputOf(lines, false, { ...folderFacts(plan.value, null), ...deleted }));
  }
  const stopped = await consentStop(deps, options, id, consents, STAYS.folder, outputOf);
  if (!stopped.ok) return stopped;
  if (stopped.value !== null) return ok(stopped.value);
  const lineSession = await lineSessionOf(deps, home, id);
  if (!lineSession.ok) return lineSession;
  // The panes are read again: the worker can have a new pane after the wait for the answer.
  const panes = await readPanes(deps, facts.value.session, home, commandText(again));
  if (!panes.ok) return panes;
  const shown = { lineSession: lineSession.value, workerFiles: workerFiles.value };
  const freed = await freeFolderWorker(deps, {
    home, session: facts.value.session, workerId: id, panes: panes.value, lineSession: lineSession.value,
    beforeRemoval: () => recheckFolder(deps, workItems, home, entry, shown),
  });
  if (!freed.ok) return freed;
  const { plan, copy, stopped: pane } = freed.value;
  return ok(outputOf(folderFreedLines(entry, freed.value, workerFiles.value), true, {
    ended: pane.kind !== 'no-pane', ...folderFacts(plan, copy), ...deleted,
  }));
};

/**
 * `dismiss ID`: every check, then the dry run, or the free with the yes flag. A stop ends the run with every flag (exit 1). A reason
 * that needs consent is a line in the dry run. With the yes flag, the run asks one question for all of them in a terminal, and the
 * force flag is the consent without the question. A run that can not ask, and a run for JSON, changes nothing (exit 1).
 */
const dismissOne = async (deps: Deps, options: DismissOptions, registry: RecipeRegistry, workItems: WorkItemPort): Promise<CliResult<CommandOutput>> => {
  const [id = ''] = options.words;
  const again = dismissLine(id);
  const located = await locateHomeFolder(deps, options.home, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry), commands.dismiss);
  if (!located.ok) return located;
  const { home } = located.value;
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
  const checked = await inspectorOf(deps, home, loaded.value)(entry);
  if (!checked.ok) return checked;
  const inspected = checked.value;
  const { plan, work, check } = inspected;
  const endable = requireEndable(entry);
  const stops = [...(endable.ok ? [] : [endable.error]), ...check.stops];
  const consents = consentsOf(inspected);
  const warnings = [...facts.warnings, ...(await stashWarningOf(deps, plan))];
  const worker = {
    id,
    project: plan.project,
    branch: check.branch,
    head: check.head,
    pushed: isPushed(check),
    openItems: work.state === 'known' ? work.open : null,
    stuck: stops.map(({ reason }) => reason),
    needsConsent: consents,
  };
  const outputOf = outputOfWorker(options, home, warnings, worker);
  if (stops.length > 0) return ok(blockedOutput(outputOf(stopLines(id, stops, consents), false)));
  const ignored = await ignoredIn(deps, plan);
  if (!ignored.ok) return ignored;
  const workerFiles = await workerFilesIn(deps, home, id);
  if (!workerFiles.ok) return workerFiles;
  const deleted = { ignored: ignored.value.paths, ...workerFileFacts(workerFiles.value) };
  if (!options.yes) return ok(outputOf(dryRunLines(entry, inspected, ignored.value, workerFiles.value), false, deleted));
  const stopped = await consentStop(deps, options, id, consents, STAYS.copy, outputOf);
  if (!stopped.ok) return stopped;
  if (stopped.value !== null) return ok(stopped.value);
  const lineSession = await lineSessionOf(deps, home, id);
  if (!lineSession.ok) return lineSession;
  // The panes are read again: the worker can have a new pane after the wait for the answer.
  const panes = await readPanes(deps, facts.session, home, commandText(again));
  if (!panes.ok) return panes;
  const removal = { inspected, lineSession: lineSession.value, ignored: ignored.value, workerFiles: workerFiles.value };
  const freed = await free(deps, workItems, { ...facts, panes: panes.value }, removal);
  if (!freed.ok) return freed;
  return ok(outputOf(freedLines(inspected, freed.value, ignored.value, workerFiles.value), true, { ended: freed.value.stopped.kind !== 'no-pane', ...deleted }));
};

/** True when the checks passed and the work is pushed. A check that failed counts as not pushed. */
const pushedOf = (inspected: CliResult<Inspected> | undefined): boolean => inspected !== undefined && inspected.ok && isPushed(inspected.value.check);

/**
 * The ignored files that the free of each listed worker deletes, for the table. A worker whose work is not pushed is not freed, and
 * a read that fails leaves the count blank. A read fault for a picked worker stops the free.
 */
const ignoredOf = async (
  deps: Deps,
  listed: readonly WorkerStatus[],
  checked: ReadonlyMap<string, CliResult<Inspected>>,
): Promise<ReadonlyMap<string, IgnoredList>> => {
  const lists = new Map<string, IgnoredList>();
  for (const entry of listed) {
    const inspected = checked.get(entry.id);
    if (inspected === undefined || !inspected.ok || !isPushed(inspected.value.check)) continue;
    const ignored = await ignoredIn(deps, inspected.value.plan);
    if (ignored.ok) lists.set(entry.id, ignored.value);
  }
  return lists;
};

const stateText = (entry: WorkerStatus): string => (entry.running ? entry.state : statusWords.stopped);

/**
 * The workers that `dismiss --idle` lists and lets the user pick: idle (a live pane at its prompt with an old event) and with a
 * work item that the board knows and that has no open item. The idle state alone never lists a worker, and a work item that is
 * unknown never does.
 */
const listableOf = (entries: readonly WorkerStatus[]): readonly CopyWorkerStatus[] =>
  entries.filter((entry): entry is CopyWorkerStatus => !('folder' in entry) && entry.idle && entry.noOpenWork);

/** The picked worker as a refusal, or its checks: it must be listed, ready to end, and not be this pane. */
const requirePick = (deps: Deps, id: string, listed: readonly CopyWorkerStatus[], panes: readonly PaneRow[]): CliResult<CopyWorkerStatus> => {
  const entry = listed.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    return failure(
      `the ${roles.worker} ${id} is not in the list of idle ${roles.worker}s`,
      `Run "${commandText(commands.status)}" to see the state of each ${roles.worker}, or run "${commandText(IDLE_LINE)}" again.`,
    );
  }
  const endable = requireEndable(entry);
  if (!endable.ok) return failure(endable.error.reason, `${endable.error.remedy} Run "${commandText(IDLE_LINE)}" again.`);
  const pane = panes.find((row) => row.worker === id && !row.dead);
  if (pane !== undefined) {
    const other = requireOtherPane(deps, id, pane, IDLE_LINE);
    if (!other.ok) return other;
  }
  return ok(entry);
};

/** The ids of an answer: words parted by spaces or commas, each once, in order. */
const idsOf = (answer: string): readonly string[] => [...new Set(answer.split(/[\s,]+/).filter((word) => word !== ''))];

/** A worker that the user picked, with what it needs for the free: all of it read before the first change. */
interface PickedWorker extends Removal {
  readonly entry: WorkerStatus;
}

const prepare = async (
  deps: Deps, home: string, entry: WorkerStatus, inspected: CliResult<Inspected>, shown: IgnoredList | undefined,
): Promise<CliResult<PickedWorker>> => {
  if (!inspected.ok) return inspected;
  const lineSession = await lineSessionOf(deps, home, entry.id);
  if (!lineSession.ok) return lineSession;
  const worker = { entry, inspected: inspected.value, lineSession: lineSession.value };
  if (!isPushed(inspected.value.check)) return ok({ ...worker, ignored: NO_IGNORED, workerFiles: { inbox: NO_IGNORED, hasNotes: false } });
  const ignored = await ignoredIn(deps, inspected.value.plan);
  if (!ignored.ok) return ignored;
  // A table with no count showed no file that the free deletes.
  if (!isDeepStrictEqual(shown ?? NO_IGNORED, ignored.value)) {
    return failure(`the list of ignored files of the ${roles.worker} ${entry.id} changed`, `Run "${commandText(IDLE_LINE)}" again.`);
  }
  const workerFiles = await workerFilesIn(deps, home, entry.id);
  return workerFiles.ok ? ok({ ...worker, ignored: ignored.value, workerFiles: workerFiles.value }) : workerFiles;
};

/** What the free of the picked workers did: the lines, the ids freed and stuck, and the ignored files that each free deleted. */
interface PicksDone {
  readonly lines: readonly OutLine[];
  readonly freed: readonly string[];
  readonly stuck: readonly string[];
  readonly ignored: ReadonlyMap<string, readonly string[]>;
}

/** The picked workers: a worker with a stop or a reason that needs consent gets STUCK lines, and the others are freed. A fault names the workers that were freed. */
const freePicks = async (deps: Deps, workItems: WorkItemPort, facts: Facts, picks: readonly PickedWorker[]): Promise<CliResult<PicksDone>> => {
  const lines: OutLine[] = [];
  const freed: string[] = [];
  const stuck: string[] = [];
  const ignoredBy = new Map<string, readonly string[]>();
  for (const pick of picks) {
    const { entry, inspected, ignored, workerFiles } = pick;
    const { stops } = inspected.check;
    const consents = consentsOf(inspected);
    if (stops.length > 0 || consents.length > 0) {
      lines.push(...(stops.length > 0 ? stopLines(entry.id, stops, consents) : forceNeededLines(entry.id, consents, STAYS.copy)));
      stuck.push(entry.id);
      continue;
    }
    const done = await free(deps, workItems, facts, pick);
    if (!done.ok) {
      const before = freed.length === 0 ? '' : `. Freed before this fault: ${freed.join(', ')}`;
      return err({ ...done.error, message: `${done.error.message}${before}` });
    }
    lines.push(...freedLines(inspected, done.value, ignored, workerFiles));
    freed.push(entry.id);
    ignoredBy.set(entry.id, ignored.paths);
  }
  return ok({ lines, freed, stuck, ignored: ignoredBy });
};

/** The stash warnings of the picked workers, one for each clone. */
const stashWarningsOf = async (deps: Deps, picks: readonly PickedWorker[]): Promise<readonly string[]> => {
  const plans = new Map(picks.map(({ inspected: { plan } }) => [plan.clone, plan]));
  const warnings: string[] = [];
  for (const plan of plans.values()) warnings.push(...(await stashWarningOf(deps, plan)));
  return warnings;
};

/** A worker of the list step: the row of the table, and the entry of the JSON. */
interface ListedWorker {
  readonly id: string;
  readonly project: string | null;
  readonly state: string;
  readonly pushed: boolean;
  /** The count of the ignored files that the free deletes, or null when they are not read. At the cap it is the cap, and `ignoredMore` is true. */
  readonly ignoredCount: number | null;
  readonly ignoredMore: boolean;
}

/** What the list step of `dismiss --idle` gives the pick step: the table, the idle workers and the JSON of the list. */
interface Listed {
  readonly ignored: ReadonlyMap<string, IgnoredList>;
  readonly table: readonly OutLine[];
  readonly workers: readonly ListedWorker[];
  readonly json: JsonDoc;
}

/** One line of ids from the terminal, or the first line of the standard input. A closed input with no text is an empty answer. */
const readIdleAnswer = async (deps: Deps, shown: string): Promise<CliResult<string>> => {
  if (deps.stdinIsTTY) {
    return deps.prompt(printable(`${shown}Dismiss which ${roles.worker}s? Type their ids with spaces, or press Enter to end nothing: `));
  }
  const answer = await deps.readStdin(MAX_IDLE_ANSWER_BYTES);
  return answer.ok ? ok(answer.value.split(/[\r\n]/, 1)[0] ?? '') : answer;
};

/** The lines of a run with no pick. A run with no terminal says how to pick. */
const nothingPicked = (deps: Deps): readonly OutLine[] => [
  text('Nothing picked. Nothing changed.'),
  ...(deps.stdinIsTTY ? [] : [text(`To pick, run "${commandText(IDLE_LINE)}" in a terminal window, or give the ids on its standard input.`)]),
];

/**
 * The pick step of `dismiss --idle` reads one line from a terminal or from bounded standard input.
 * After the answer, the state of the workers is read again, and every picked id is checked again (it must be listed as
 * idle with no open work, and its work must be pushed) before the first change. Then each picked worker is freed as `dismiss ID --yes`
 * frees it. The table goes to stdout before the question, so the user sees the state, the pushed test and the ignored files that
 * each free deletes when the user picks; the output of the run does not repeat it. A run for JSON keeps stdout for the document, so
 * there the table is a part of the question.
 */
const pickAndFree = async (deps: Deps, workItems: WorkItemPort, facts: Facts, listed: Listed, asJson: boolean): Promise<CliResult<CommandOutput>> => {
  const { table, workers, json } = listed;
  const tableText = `${table.map((line) => printable(line.text)).join('\n')}\n`;
  const shown = asJson ? ok(undefined) : await deps.writeStdout(tableText);
  if (!shown.ok) return shown;
  const answer = await readIdleAnswer(deps, asJson ? tableText : '');
  if (!answer.ok) return answer;
  const ids = idsOf(answer.value);
  if (ids.length === 0) return ok({ lines: nothingPicked(deps), json, warnings: facts.warnings, failed: false });
  const now = await factsOf(deps, workItems, facts.home, facts.config, IDLE_LINE);
  if (!now.ok) return now;
  const shownProjects = new Map(workers.map((entry) => [entry.id, entry.project]));
  const idleNow = listableOf(now.value.entries).filter((entry) => shownProjects.get(entry.id) === entry.project);
  const inspect = inspectorOf(deps, now.value.home, now.value.config);
  const picks: PickedWorker[] = [];
  for (const id of ids) {
    const entry = requirePick(deps, id, idleNow, now.value.panes ?? []);
    if (!entry.ok) return entry;
    const pick = await prepare(deps, now.value.home, entry.value, await inspect(entry.value), listed.ignored.get(id));
    if (!pick.ok) return pick;
    picks.push(pick.value);
  }
  const warnings = [...facts.warnings, ...(await stashWarningsOf(deps, picks))];
  const done = await freePicks(deps, workItems, now.value, picks);
  if (!done.ok) return done;
  const { lines, freed, stuck, ignored } = done.value;
  const withIgnored = workers.map((worker) => {
    const paths = ignored.get(worker.id);
    return paths === undefined ? worker : { ...worker, ignored: paths };
  });
  return ok({
    lines,
    json: { ...json, freed: freed.length > 0, workers: withIgnored, picked: ids, stuck },
    warnings,
    failed: stuck.length > 0,
    ...(stuck.length > 0 ? { exitCode: 1 } : {}),
  });
};

/**
 * `dismiss --idle`: lists the idle workers that have no open work, with their state, whether their work is pushed and the count of the
 * ignored files that their free deletes. Then the pick step reads the ids to dismiss: every id is checked before the first change, and
 * each picked worker is freed as `dismiss ID --yes` frees it. With no pick, nothing changes.
 */
const dismissIdle = async (deps: Deps, options: DismissOptions, registry: RecipeRegistry, workItems: WorkItemPort): Promise<CliResult<CommandOutput>> => {
  const located = await locateHomeFolder(deps, options.home, (readDeps, folder) => readNodeIdentity(readDeps, folder, registry), commands.dismiss);
  if (!located.ok) return located;
  const home = located.value.home;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const facts = await factsOf(deps, workItems, home, loaded.value, IDLE_LINE);
  if (!facts.ok) return facts;
  const idle = listableOf(facts.value.entries);
  const inspect = inspectorOf(deps, home, loaded.value);
  const checked = new Map<string, CliResult<Inspected>>();
  for (const entry of idle) checked.set(entry.id, await inspect(entry));
  const ignored = await ignoredOf(deps, idle, checked);
  const workers = idle.map((entry): ListedWorker => ({
    id: entry.id,
    project: entry.project,
    state: stateText(entry),
    pushed: pushedOf(checked.get(entry.id)),
    ignoredCount: ignored.get(entry.id)?.paths.length ?? null,
    ignoredMore: ignored.get(entry.id)?.reachedCap ?? false,
  }));
  const json = { schema: schemaIds.dismiss, home, idle: true, yes: false, force: false, freed: false, workers, picked: [], stuck: [] };
  if (idle.length === 0) return ok({ lines: [text(`No idle ${roles.worker}s.`)], json, warnings: facts.value.warnings, failed: false });
  const table = tableLines(
    Object.values(dismissWords.columns),
    workers.map(({ id, project, state, pushed }) =>
      [id, project ?? '-', state, pushed ? dismissWords.pushed.yes : dismissWords.pushed.no, countOf(ignored.get(id) ?? null)].map((cell) => displayLine(cell)),
    ),
  );
  return pickAndFree(deps, workItems, facts.value, { table, workers, json, ignored }, options.json);
};

/**
 * `dismiss ID`: ends a worker and frees its work copy. It is a dry run, and `--yes` does the free. `dismiss --idle` lists the idle
 * workers and lets the user pick. In both, nothing changes until every check passed: the path of the work copy (exit 4), then the
 * stops, which no flag passes (exit 1): a session that is busy, shows a dialog or is not known, changed or untracked files, and
 * commits on no branch. Commits that are not on the remote, a remote that can not be read, and an open item need the consent of the
 * user. Freeing ends the pane, checks the work again under the state lock, removes the work copy with the plain git command (no
 * force) and deletes the record with its last-seen line. The removal also deletes the ignored files of the work copy and the inbox
 * files of the worker, so the dry run and the free name them (read before the removal). The branch stays.
 *
 * A worker with a folder of the user has its own path (`dismissFolder`): the folder and its files stay, so there is no check of
 * files or commits. It gives back the values of the user in the settings file and deletes the record.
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
