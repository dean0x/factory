import { isDeepStrictEqual } from 'node:util';
import { failure, usageError, type CliResult } from '../cli/errors.js';
import { displayLine, printable, tableLines, type CommandOutput, type JsonDoc, type OutLine } from '../cli/output.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import type { FactoryConfig } from '../config/schema.js';
import { ACCEPT_ANSWER, type Deps } from '../core/deps.js';
import type { IgnoredList } from '../core/git.js';
import { locateHomeFolder } from '../core/home.js';
import { err, ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import type { PaneRow } from '../launch/tmux.js';
import { commandLines, commands, commandText, dismissWords, files, flags, flagText, lastSeen, roles, schemaIds, statusWords } from '../names.js';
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
import { readOwnLastSeen } from '../workers/last-seen.js';
import { requireOtherPane } from '../workers/lifecycle.js';
import { readPanes } from '../workers/panes.js';
import { requireRecord } from '../workers/registry.js';
import { readStatus } from '../workers/status-read.js';
import type { CopyWorkerStatus, WorkerStatus } from '../workers/status.js';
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
  ...openItemsOf(work).map((item) => `the ${roles.worker} ${plan.id} has open work: ${item}`),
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

/** The lines of a worker that waits for consent in a run that can not ask: the remedy names the command that gives it. */
const forceNeededLines = (id: string, consents: readonly string[]): readonly OutLine[] => [
  ...consents.map((reason) => fail(`${dismissWords.stuck} ${reason}.`)),
  text(`Nothing changed for the ${roles.worker} ${id}. To free it all the same, run "${commandText(forceLine(id))}". Its commits stay in the clone.`),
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
const unknownWorkLines = ({ plan, work }: Inspected): readonly OutLine[] =>
  work.state === 'known' ? [] : [text(`The board does not say if the ${roles.worker} ${plan.id} has open work.`)];

const dryRunLines = (entry: WorkerStatus, inspected: Inspected, ignored: IgnoredList, workerFiles: WorkerFileList): readonly OutLine[] => {
  const { plan } = inspected;
  const step = paneStep(entry);
  const consents = consentsOf(inspected);
  return [
    ...(step === 'end' ? [text(`Would end the pane ${entry.pane} of the ${roles.worker} ${plan.id}.`)] : []),
    ...(step === 'close' ? [text(`Would close the ended pane ${entry.pane} of the ${roles.worker} ${plan.id}.`)] : []),
    text(`Would remove the work copy ${plan.workCopy}.`),
    text(`Would delete the record of the ${roles.worker} ${plan.id} and its last-seen line.`),
    keptBranchLine(inspected),
    ...ignoredLines(ignored, 'deletes'),
    ...workerFileLines(workerFiles, 'deletes'),
    ...unknownWorkLines(inspected),
    ...consentLines(consents),
    text(`Nothing changed. Run "${commandText(consents.length > 0 ? forceLine(plan.id) : yesLine(plan.id))}" to do it.`),
  ];
};

const freedLines = (inspected: Inspected, freed: FreedWorker, ignored: IgnoredList, workerFiles: WorkerFileList): readonly OutLine[] => {
  const { plan, work } = inspected;
  const { stopped } = freed;
  return [
    ...(stopped.kind === 'stopped' ? [text(`Ended the pane ${stopped.paneId} of the ${roles.worker} ${plan.id}.`)] : []),
    ...(stopped.kind === 'closed-dead' ? [text(`Closed the ended pane ${stopped.paneIds.join(', ')} of the ${roles.worker} ${plan.id}.`)] : []),
    text(`Removed the work copy ${plan.workCopy}.`),
    ...ignoredLines(ignored, 'deleted'),
    ...workerFileLines(workerFiles, 'deleted'),
    text(`Deleted the record of the ${roles.worker} ${plan.id}.`),
    keptBranchLine(inspected),
    ...unknownWorkLines(inspected),
    ...openItemsOf(work).map((item) =>
      warn(`The item ${item} still names the ${roles.worker} ${plan.id}. To change that, run "${commandText(commandLines.itemUnassign)} ${item}".`)),
  ];
};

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

/** Check the target again under the lock. The worker can resume or change projects while the command waits. */
const checkTarget = async (deps: Deps, { home, config }: Facts, removal: Removal): Promise<CliResult<void>> => {
  const { plan } = removal.inspected;
  const record = await requireRecord(deps, home, plan.id, commandText(commands.dismiss));
  if (!record.ok) return record;
  if (record.value.folder !== undefined || record.value.project !== plan.project) return failure(`the project of the ${roles.worker} changed`);
  const session = await lineSessionOf(deps, home, plan.id);
  if (!session.ok) return session;
  if (session.value !== removal.lineSession) return failure(`the session of the ${roles.worker} changed`);
  const current = await planDismiss(deps, home, config, record.value);
  if (!current.ok) return current;
  if (current.value.workCopy !== plan.workCopy || current.value.gitDir !== plan.gitDir) return failure('the work copy changed');
  const ignored = await ignoredIn(deps, plan);
  if (!ignored.ok) return ignored;
  if (!isDeepStrictEqual(ignored.value, removal.ignored)) return failure('the list of ignored files changed');
  const workerFiles = await workerFilesIn(deps, home, plan.id);
  if (!workerFiles.ok) return workerFiles;
  if (!isDeepStrictEqual(workerFiles.value.inbox, removal.workerFiles.inbox)) return failure('the list of inbox files changed');
  return workerFiles.value.hasNotes === removal.workerFiles.hasNotes ? ok(undefined) : failure('the notes file changed');
};

/** Check the board and the work copy again under the lock. Use the remote branches of the first fetch. */
const recheck = async (deps: Deps, workItems: WorkItemPort, facts: Facts, removal: Removal): Promise<CliResult<void>> => {
  const { home } = facts;
  const first = removal.inspected;
  const { plan, remoteFault } = first;
  const stopped = (reason: string): CliResult<never> =>
    failure(`${reason}, so the ${roles.worker} ${plan.id} was not freed`, `Check the cause. Then run "${commandText(dismissLine(plan.id))}" again.`);
  const read = await workItems.itemsOf(deps, home, [plan.id]);
  const work = read.ok ? (read.value.get(plan.id) ?? unknownItem) : unknownItem;
  if (first.work.state === 'known' && work.state !== 'known') {
    return stopped(read.ok ? `the board no longer says what work the ${roles.worker} ${plan.id} has` : `cannot read the board: ${read.error.message}`);
  }
  const shown = openItemsOf(first.work);
  const added = openItemsOf(work).filter((item) => !shown.includes(item));
  if (added.length > 0) return stopped(`the ${roles.worker} ${plan.id} has new open work: ${added.join(', ')}`);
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

/** Asks one question for every reason that needs consent. The default answer is no. */
const askConsent = async (deps: Deps, id: string, consents: readonly string[]): Promise<CliResult<boolean>> => {
  const shown = consentLines(consents).map((line) => printable(line.text));
  const answer = await deps.prompt([...shown, '', printable(`Free the ${roles.worker} ${id} all the same? Its commits stay in the clone. [y/N] `)].join('\n'));
  return answer.ok ? ok(ACCEPT_ANSWER.test(answer.value.trim())) : answer;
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
  const folderRefusal = () => usageError(`cannot ${commands.dismiss} the ${roles.worker} ${id}: it uses a folder`);
  if (record.value.folder !== undefined) return folderRefusal();
  const read = await factsOf(deps, workItems, home, loaded.value, again);
  if (!read.ok) return read;
  const facts = read.value;
  const entry = facts.entries.find((candidate) => candidate.id === id);
  if (entry === undefined) return failure(`cannot read the state of the ${roles.worker} ${id}`, `Run "${commandText(again)}" again.`);
  if ('folder' in entry) return folderRefusal();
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
  const outputOf = (lines: readonly OutLine[], freed: boolean, more: Readonly<Record<string, unknown>> = {}): CommandOutput => ({
    lines,
    json: { schema: schemaIds.dismiss, home, idle: false, yes: options.yes, force: options.force, freed, workers: [{ ...worker, ...more }] },
    warnings,
    failed: false,
  });
  const blocked = (lines: readonly OutLine[]): CliResult<CommandOutput> => ok({ ...outputOf(lines, false), failed: true, exitCode: 1 });
  if (stops.length > 0) return blocked(stopLines(id, stops, consents));
  const ignored = await ignoredIn(deps, plan);
  if (!ignored.ok) return ignored;
  const workerFiles = await workerFilesIn(deps, home, id);
  if (!workerFiles.ok) return workerFiles;
  const { inbox, hasNotes } = workerFiles.value;
  const deleted = { ignored: ignored.value.paths, inbox: inbox.paths, ...(hasNotes ? { notes: [files.sessionNotes] } : {}) };
  if (!options.yes) return ok(outputOf(dryRunLines(entry, inspected, ignored.value, workerFiles.value), false, deleted));
  if (consents.length > 0 && !options.force) {
    if (options.json || deps.promptTerminal() === null) return blocked(forceNeededLines(id, consents));
    const agreed = await askConsent(deps, id, consents);
    if (!agreed.ok) return agreed;
    if (!agreed.value) return ok(outputOf([text('Nothing changed.')], false));
  }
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
      lines.push(...(stops.length > 0 ? stopLines(entry.id, stops, consents) : forceNeededLines(entry.id, consents)));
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
