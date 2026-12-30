import { join, resolve } from 'node:path';
import { asSentence, failure, hasCode, stopCaseRefused, stopNotConfirmed, stopPaneNotClosed, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, visibleLine } from '../cli/output.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import {
  commitNamedOf,
  commitsOnlyNamedBy,
  GIT_ENTRY,
  headBranchOf,
  headOf,
  ignoredFilesOf,
  ignoredReposOf,
  isObjectId,
  isOnBranch,
  isWorkTreeRoot,
  keepCommits,
  keptCommitsOf,
  nestedReposOf,
  openPatchesOf,
  removeWorkTree,
  stashCountOf,
  statusOf,
  unlockWorkTreeLine,
  workCopyGitDirOf,
  type GitReadOptions,
  type IgnoredList,
  type IgnoredRepos,
  type KeptCommit,
  type MarkedChange,
  type OpenPatches,
  type StatusEntry,
} from '../core/git.js';
import { err, ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import type { PaneRow } from '../launch/tmux.js';
import { capitalize, commands, commandText, dismissWords, flags, flagText, lastSeen, program, roles, type StopCase } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { removeBackground } from './background.js';
import { readOwnLastSeen, removeLastSeen } from './last-seen.js';
import { removeWorkerRecord, workCopyOf, type WorkerRemainder } from './registry.js';
import { deletedDraftLine, requireOtherPane, stopDrafts, stopStateText, stopWorker, type StopOutcome } from './stop.js';
import { moveWorkerFiles, moveWorkerFilesBack, stayText, type KeptFiles } from './worker-files.js';

/**
 * The steps of `dismiss` (design 4.11, "Dismiss"). A worker is freed in one order: one look at the work copy reads and changes
 * nothing; then the pane ends. Under the state lock, Git checks the files and commits again, each commit that only the work copy
 * names gets a name in the clone, the files of the worker move to the reviews folder, the work copy is removed with the plain git
 * command (never with force), and the last-seen line and the record are deleted. The branch stays.
 */

/** What names a worker for the checks: the id and the project of its record. */
interface DismissTarget {
  readonly id: string;
  readonly project: string;
}

/** The work copy of a worker and the clone that it belongs to. */
interface CopyPlace {
  /** The primary clone of the project. It is never changed. */
  readonly clone: string;
  readonly workCopy: string;
}

/** The dry run of one worker, without the program name. */
export const dismissLine = (id: string): string => `${commands.dismiss} ${id}`;

/** The command that frees a worker, without the program name. */
export const dismissYesLine = (id: string): string => `${dismissLine(id)} ${flagText(flags.yes)}`;

const runAgain = (again: string): string => `Run "${commandText(again)}" again.`;

/** A reason that stops a free, as a clause, and the step that clears it, as whole sentences. */
export interface DismissStop {
  readonly reason: string;
  readonly remedy: string;
}

const namedFiles = (paths: readonly string[]): string => {
  const shown = paths.slice(0, dismissWords.maxFilesNamed).join(', ');
  return paths.length > dismissWords.maxFilesNamed ? `${shown} and ${paths.length - dismissWords.maxFilesNamed} more` : shown;
};

/** Keep shell words with control characters on one line. */
const pathWord = (word: string): string => {
  if (!/[\x00-\x1f\x7f-\x9f]/.test(word)) return shellWord(word);
  return `$'${word.replace(/[\x00-\x1f\x7f-\x9f\\']/g, (char) =>
    char === "'" || char === '\\' ? `\\${char}` : Array.from(Buffer.from(char), (byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join(''))}'`;
};

const clearMarks = (workCopy: string, { path, skipWorktree, assumeUnchanged }: MarkedChange): readonly string[] =>
  [...(skipWorktree ? ['skip-worktree'] : []), ...(assumeUnchanged ? ['assume-unchanged'] : [])].map(
    (mark) => `Run "git -C ${pathWord(workCopy)} update-index --no-${mark} -- ${pathWord(path)}".`,
  );

/** The step for the separate git repos below tracked files. A commit of the work copy can not save one. */
const repoSteps = (workCopy: string, repos: readonly string[]): string => {
  const one = repos.length === 1;
  return [
    one ? `${namedFiles(repos)} is a separate git repo.` : `These are separate git repos: ${namedFiles(repos)}.`,
    `No commit of the work copy holds ${one ? 'its' : 'their'} commits.`,
    `To keep them, move ${one ? 'it' : 'each one'} out of the folder ${workCopy}.`,
    `Or delete ${one ? 'it' : 'them'} yourself.`,
  ].join(' ');
};

/**
 * The reason and the step for what is not saved in git: the changed and untracked files, and the separate git repos that `git status`
 * does not show (`repoFolders`). An empty list for a clean work copy.
 */
const changedFiles = (
  workCopy: string, entries: readonly (StatusEntry & { readonly mark?: MarkedChange })[], repoFolders: readonly string[],
): readonly DismissStop[] => {
  const repos = repoFolders.map((folder) => visibleLine(`${folder}/${GIT_ENTRY}`));
  const count = entries.length + repos.length;
  if (count === 0) return [];
  const paths = [...entries.map(({ path, mark }) => mark === undefined ? path : visibleLine(path)), ...repos];
  const marked = entries.flatMap(({ mark }) => mark === undefined ? [] : [mark]);
  const clear: string[] = [];
  let shown = 0;
  for (const mark of marked.slice(0, dismissWords.maxFilesNamed)) {
    const commands = clearMarks(workCopy, mark);
    if (clear.length + commands.length > dismissWords.maxFilesNamed) break;
    clear.push(...commands);
    shown += 1;
  }
  const more = marked.length - shown;
  if (more > 0) clear.push(more === 1 ? 'There is 1 more marked file.' : `There are ${more} more marked files.`);
  const stagedDeletion = entries.some(({ index }) => index === 'D');
  if (stagedDeletion || entries.some(({ tree }) => tree === 'D')) {
    const git = `git -C ${pathWord(workCopy)}`;
    const restore = `${git} --literal-pathspecs restore`;
    clear.push(`Check the deleted files with "${git} status --short".`);
    if (stagedDeletion) clear.push(`If you want to undo a staged deletion, run "${restore} --staged -- PATH".`);
    clear.push(`If a file that you want to keep is missing, run "${restore} -- PATH".`);
    clear.push('Replace PATH with the file path. Restore these files before you commit.');
  } else if (entries.length > 0) {
    clear.push(entries.length === 1 ? 'Commit it, or delete it yourself.' : 'Commit them, or delete them yourself.');
  }
  if (repos.length > 0) clear.push(repoSteps(workCopy, repos));
  return [
    {
      reason: `${count} ${count === 1 ? 'file is' : 'files are'} changed and not saved in Git: ${namedFiles(paths)}`,
      remedy: clear.join(' '),
    },
  ];
};

/** The count and the names of the kept commits, as a step that is done. */
export const keptCommitText = (kept: readonly KeptCommit[], verb: 'keep' | 'kept' = 'kept'): string => {
  const { shown, more } = { shown: kept.slice(0, dismissWords.maxIgnoredShown), more: kept.length - dismissWords.maxIgnoredShown };
  const names = `${shown.map(({ ref }) => ref).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  return `${verb} ${kept.length} older ${kept.length === 1 ? 'commit' : 'commits'} that no branch holds, as ${names}`;
};

/** The most signs of a commit id that a reason names. */
const SHORT_ID_CHARS = 12;

/**
 * The commits that no branch holds: HEAD names a commit and no branch, and no local or remote branch of the clone holds that commit.
 * The removal of the work copy would lose them.
 */
const commitsOnNoBranch = async (deps: Deps, { clone, workCopy }: CopyPlace, head: string): Promise<CliResult<readonly DismissStop[]>> => {
  const held = await isOnBranch(deps, clone, head);
  if (!held.ok) return held;
  return ok(
    held.value
      ? []
      : [
          {
            reason: `the commit ${head.slice(0, SHORT_ID_CHARS)} is on no branch`,
            // This form also works while a rebase is open, when git refuses a switch of the branch.
            remedy: `Put it on a branch with "git -C ${shellWord(workCopy)} branch NAME ${head}".`,
          },
        ],
  );
};

/** What one read of HEAD found. */
interface HeadRead {
  /** The commit of HEAD, or null when the work copy has no commit. */
  readonly head: string | null;
  /** The branch that HEAD names, or null when it names none. */
  readonly branch: string | null;
  /** The stop for commits on no branch, or an empty list. */
  readonly loose: readonly DismissStop[];
}

/** Read HEAD of the work copy, and ask for commits on no branch. A git command that fails is a failure, never an empty list. */
const readHead = async (deps: Deps, place: CopyPlace, options: GitReadOptions): Promise<CliResult<HeadRead>> => {
  const head = await headOf(deps, place.workCopy, options);
  if (!head.ok) return head;
  const branch = await headBranchOf(deps, place.workCopy, options);
  if (!branch.ok) return branch;
  const loose = head.value === null || branch.value !== null ? ok([]) : await commitsOnNoBranch(deps, place, head.value);
  return loose.ok ? ok({ head: head.value, branch: branch.value, loose: loose.value }) : loose;
};

/** What the stash of the repo holds, or null for an empty stash. Every work copy of the project shares it, and a free never changes it. */
export const stashNoteOf = async (deps: Deps, clone: string): Promise<CliResult<string | null>> => {
  const stash = await stashCountOf(deps, clone);
  if (!stash.ok) return stash;
  if (stash.value === 0) return ok(null);
  return ok(`the stash of the repo holds ${stash.value} ${stash.value === 1 ? 'entry' : 'entries'}, and every work copy of the project shares it`);
};

const COPY_READ = { fileMonitorOff: true } as const;

/**
 * The names of a work copy that can be the last name of a commit: a merge names the changes that it put aside with the first one, and
 * a reset, a merge or a rebase names the commit that it started from with the other. No ref and no log has to name these commits.
 */
const ASIDE_NAMES = ['MERGE_AUTOSTASH', 'ORIG_HEAD'] as const;
/** The files of a git folder in which a rebase with `--autostash` names the commit of the changes that it put aside. */
const AUTOSTASH_FILES = ['rebase-merge/autostash', 'rebase-apply/autostash'] as const;
/** The most bytes of such a file: one commit id and a line end. */
const AUTOSTASH_MAX_BYTES = 128;

/** The commits that the work copy names outside its refs and its logs. A read that fails is a failure, never an empty list. */
const asideCommitsOf = async (deps: Deps, workCopy: string): Promise<CliResult<readonly string[]>> => {
  const gitDir = await workCopyGitDirOf(deps, workCopy, COPY_READ);
  if (!gitDir.ok) return gitDir;
  const found: string[] = [];
  for (const file of AUTOSTASH_FILES) {
    const path = join(gitDir.value, file);
    const read = await deps.fs.openChecked(path, { maxBytes: AUTOSTASH_MAX_BYTES, decode: 'fatal' });
    if (!read.ok) return read;
    if (read.value.state === 'absent') continue;
    const id = read.value.state === 'opened' ? (read.value.text?.trim() ?? '') : '';
    if (!isObjectId(id)) return failure(`cannot read the commit id in ${path}`);
    found.push(id);
  }
  for (const name of ASIDE_NAMES) {
    const id = await commitNamedOf(deps, workCopy, name, COPY_READ);
    if (!id.ok) return id;
    if (id.value !== null) found.push(id.value);
  }
  return ok(found);
};

/** The ignored files of a work copy, and the separate git repos in its ignored folders. The removal deletes both. */
export interface IgnoredFiles extends IgnoredList {
  readonly repos: IgnoredRepos;
}

/** At most `cap` files, but the search for the repos looks in each ignored folder. */
const readIgnored = async (deps: Deps, workCopy: string, cap: number = dismissWords.maxIgnoredShown): Promise<CliResult<IgnoredFiles>> => {
  const all = await ignoredFilesOf(deps, workCopy, Number.MAX_SAFE_INTEGER, COPY_READ);
  if (!all.ok) return all;
  const { paths, reachedCap } = all.value;
  const repos = await ignoredReposOf(deps, workCopy, all.value);
  return ok({ paths: paths.slice(0, cap), reachedCap: reachedCap || paths.length > cap, repos });
};

/** What the look can not tell from a list of files. */
export interface Unlisted {
  /** The patches of an open `git am`, which the removal deletes, or null when no `git am` is open. */
  readonly patches: OpenPatches | null;
  /** True when the look could not search each folder of the tracked files for a separate git repo. */
  readonly reposUnsearched: boolean;
}

/** The lines for `Unlisted`. No line for nothing to say. */
export const unlistedText = ({ patches, reposUnsearched }: Unlisted, verb: 'deletes' | 'deleted'): readonly string[] => {
  const lines: string[] = [];
  if (patches !== null) {
    const shown = patches.names.slice(0, dismissWords.maxIgnoredShown);
    const more = patches.reachedCap || patches.names.length > shown.length ? ' and more' : '';
    lines.push(`The removal ${verb} the patches of the open "git am" in ${patches.folder}: ${shown.join(', ')}${more}.`);
  }
  if (reposUnsearched) {
    lines.push(`${capitalize(program)} did not look for a separate git repo in the folders of the tracked files: the list is too large.`);
  }
  return lines;
};

/** What the one look of `dismiss` found in a work copy. */
export interface WorkCopyLook extends CopyPlace {
  /** The commit of HEAD, or null when the work copy has no commit. */
  readonly head: string | null;
  /** The branch that HEAD names, or null when it names none. */
  readonly branch: string | null;
  /** The reasons for which the removal of the work copy would lose work. */
  readonly stops: readonly DismissStop[];
  /** The commits that only the work copy names. The free gives each one a name in the clone. */
  readonly older: readonly KeptCommit[];
  /** The capped list of the ignored files that the removal deletes and that no commit holds. */
  readonly ignored: IgnoredFiles;
  readonly unlisted: Unlisted;
}

/** Use the same checks before and after the pane ends. Git removal alone can miss changes to marked files. */
const readWork = async (deps: Deps, place: CopyPlace, id: string): Promise<CliResult<Omit<WorkCopyLook, 'ignored'>>> => {
  const read = await readHead(deps, place, COPY_READ);
  if (!read.ok) return read;
  const status = await statusOf(deps, place.workCopy, COPY_READ);
  if (!status.ok) return status;
  const nested = await nestedReposOf(deps, place.workCopy, COPY_READ);
  if (!nested.ok) return nested;
  const aside = await asideCommitsOf(deps, place.workCopy);
  if (!aside.ok) return aside;
  const older = await commitsOnlyNamedBy(deps, place.clone, place.workCopy, aside.value, COPY_READ);
  if (!older.ok) return older;
  const patches = await openPatchesOf(deps, place.workCopy, COPY_READ);
  if (!patches.ok) return patches;
  const { head, branch, loose } = read.value;
  return ok({
    ...place,
    head,
    branch,
    older: keptCommitsOf(id, older.value),
    stops: [...changedFiles(place.workCopy, status.value, nested.value.folders), ...loose],
    unlisted: { patches: patches.value, reposUnsearched: nested.value.reachedCap },
  });
};

/**
 * The first look at the work copy of a worker: the changed files, the commits on no branch and the ignored files. It changes nothing.
 * The path comes from the project and the id only. The value is null when no folder is there: an earlier run removed it, or the
 * user moved it away, and the rest of the free needs no work copy. A folder that is not the top of a git work tree is a failure,
 * because git would then read the repo of a folder above it.
 */
export const lookAtWorkCopy = async (
  deps: Deps, home: string, config: FactoryConfig, { id, project: projectId }: DismissTarget,
): Promise<CliResult<WorkCopyLook | null>> => {
  const workCopy = workCopyOf(home, projectId, id);
  const again = runAgain(dismissLine(id));
  const kind = await deps.fs.stat(workCopy);
  if (!kind.ok) return kind;
  if (kind.value === null) return ok(null);
  const project = config.recipe.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) {
    return failure(`the project ${projectId} of the ${roles.worker} ${id} is not in the config of this ${roles.node}`, `Add the project to the config. ${again}`);
  }
  const clone = resolve(home, project.path);
  if (!(await isWorkTreeRoot(deps, clone))) {
    return failure(`the clone of the project ${projectId} (${clone}) is not a git work tree`, `Clone the repo of the project into that folder. ${again}`);
  }
  if (kind.value !== 'dir' || !(await isWorkTreeRoot(deps, workCopy, COPY_READ))) {
    return failure(`the work copy ${workCopy} of the ${roles.worker} ${id} is not a git work tree`, `Move it to another folder to keep its files. ${again}`);
  }
  const read = await readWork(deps, { clone, workCopy }, id);
  if (!read.ok) return read;
  const ignored = await readIgnored(deps, workCopy);
  return ignored.ok ? ok({ ...read.value, ignored: ignored.value }) : ignored;
};

/** What a free did, and what it did not do yet. The steps change it, and a fault names both. */
export interface Progress {
  readonly done: string[];
  left: readonly string[];
}

/** The steps that each free ends with. */
export const recordStep = (id: string): string => `delete the last-seen line and the record of the ${roles.worker} ${id}`;
export const moveStep = `move the files of the ${roles.worker}`;

/** The result of the move, or no step if there was no move. */
export const movedStep = (kept: KeptFiles | null): readonly string[] => (kept === null ? [] : [`moved files to ${kept.folder}`]);

/** The remedy of an error, which always names the command that does the steps that are left. */
const hintWithCommand = (hint: string | undefined, id: string): string => {
  const again = runAgain(dismissYesLine(id));
  if (hint === undefined) return again;
  return hint.includes(commandText(dismissLine(id))) ? hint : `${asSentence(hint)} ${again}`;
};

/** The same error with what is done and what is left. */
const withStepsLeft = (error: CliError, id: string, { done, left }: Progress): CliError => ({
  ...error,
  message: `${asSentence(error.message)} ${done.length === 0 ? 'Nothing was done' : `Done before this fault: ${done.join(', ')}`}. Left: ${left.join(', and ')}.`,
  hint: hintWithCommand(error.hint, id),
});

const stoppedStep = (stopped: StopOutcome): readonly string[] => {
  switch (stopped.kind) {
    case 'no-pane':
      return [];
    case 'closed-dead':
      return [`closed the ended pane ${stopped.paneIds.join(', ')}`];
    case 'stopped':
      return [`ended the pane ${stopped.paneId}${stopStateText(stopped)}`];
    default: {
      const unreachable: never = stopped;
      return unreachable;
    }
  }
};

export interface FreeRequest {
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  readonly workerId: string;
  /** The list of the panes of the session that the command read once, or null when no session runs. */
  readonly panes: readonly PaneRow[] | null;
  /** The cases of the session in which the free may end it, as in `StopRequest`. No list: the free ends the session in each state. */
  readonly allowed?: readonly StopCase[];
}

/**
 * End the pane of a worker, and then run the steps under the state lock, so that no board write and no launch comes between them.
 * `left` names the steps. The stop sends TERM and never KILL. When the request has a list of allowed cases, `stopWorker` reads the
 * state right before the signal, and it sends nothing to a session in another case. A fault names what was done and what is left, also
 * when another process holds the lock. `dismiss ID` with the yes flag does the steps that are left.
 */
export const endAndFree = async <T>(
  deps: Deps, { home, session, workerId: id, panes, allowed }: FreeRequest, left: readonly string[],
  steps: (progress: Progress) => Promise<CliResult<T>>,
): Promise<CliResult<{ readonly stopped: StopOutcome; readonly value: T }>> => {
  const other = requireOtherPane(deps, panes ?? [], [id], dismissYesLine(id));
  if (!other.ok) return other;
  const progress: Progress = { done: [], left: ['end the pane', ...left] };
  const stopped: CliResult<StopOutcome> =
    panes === null
      ? ok({ kind: 'no-pane' })
      : await stopWorker(deps, { home, session, workerId: id, panes, ...(allowed === undefined ? {} : { allowed }), again: dismissYesLine(id) });
  if (!stopped.ok) {
    const { error } = stopped;
    const hint =
      `Wait until it waits at its prompt, and run "${commandText(commands.dismiss)} ${flagText(flags.idle)}" again. ` +
      `Or run "${commandText(dismissYesLine(id))}": it ends the session in each state.`;
    if (hasCode(error, stopNotConfirmed)) progress.done.push('sent the signal TERM to the program of the pane');
    if (hasCode(error, stopPaneNotClosed)) progress.done.push('ended the program of the pane');
    return err(withStepsLeft(hasCode(error, stopCaseRefused) ? { ...error, hint } : error, id, progress));
  }
  progress.done.push(...stoppedStep(stopped.value));
  progress.left = left;
  const result = await withStateLock(deps, layoutOf(home), () => steps(progress));
  if (result.ok) return ok({ stopped: stopped.value, value: result.value });
  // No result holds the drafts, so they are named here.
  for (const draft of stopDrafts(stopped.value)) deps.warn(deletedDraftLine(draft));
  return err(withStepsLeft(result.error, id, progress));
};

/**
 * Delete the last-seen line that the worker owns, its background counts, and then its record. They go last: each run needs them
 * to find the worker.
 */
export const removeLineAndRecord = async (deps: Deps, home: string, id: string, progress: Progress): Promise<CliResult<WorkerRemainder | null>> => {
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return seen;
  if (seen.value.state === 'valid') {
    const line = await removeLastSeen(deps, home, seen.value.line[lastSeen.keys.sessionId]);
    if (!line.ok) return line;
    progress.done.push('deleted the last-seen line');
  }
  const counts = await removeBackground(deps, home, id);
  if (!counts.ok) return counts;
  return removeWorkerRecord(deps, home, id);
};

/** The remedy for a removal that git refuses. Git also refuses a work copy that is locked, and one that holds submodules. */
const removalHint = ({ clone, workCopy }: CopyPlace, id: string): string =>
  `Git also refuses a work copy that is locked or that holds submodules. ` +
  `If it is locked, run "${unlockWorkTreeLine(clone, workCopy)}". ` +
  `If it holds submodules, move the folder ${shellWord(workCopy)} to another place. ` +
  `Then run "${commandText(dismissYesLine(id))}" again.`;

/** The count to show. The list can be cut or not available. */
export const countOf = (list: IgnoredList | null): string => {
  if (list === null) return dismissWords.noCount;
  return list.reachedCap ? `more than ${list.paths.length}` : `${list.paths.length}`;
};

/** The count and names of a file list. No summary for an empty list. */
export const fileListText = (
  list: IgnoredList, kind: string, [one, many] = ['file', 'files'],
): { readonly count: string; readonly names: string } | null => {
  const { paths, reachedCap } = list;
  if (paths.length === 0 && !reachedCap) return null;
  return {
    count: `${countOf(list)} ${kind} ${!reachedCap && paths.length === 1 ? one : many}`,
    names: [paths.map((path) => displayLine(path)).join(', '), ...(reachedCap ? ['and more'] : [])].filter((part) => part !== '').join(' '),
  };
};

const ignoredRepoText = ({ folders, unsearched }: IgnoredRepos, verb: 'deletes' | 'deleted'): readonly string[] => {
  const one = folders.length === 1;
  const more = folders.length - dismissWords.maxIgnoredShown;
  const names = folders.slice(0, dismissWords.maxIgnoredShown).map((folder) => displayLine(folder)).join(', ');
  return [
    ...(folders.length === 0
      ? []
      : [
          `The removal ${verb} ${folders.length} ${one ? 'separate git repo' : 'separate git repos'} in the ignored folders: ${names}${more > 0 ? ` and ${more} more` : ''}.`,
          ...(verb === 'deletes' ? [`To keep ${one ? 'it' : 'one'}, move it out of the work copy.`] : []),
        ]),
    ...(unsearched ? [`${capitalize(program)} could not look for a separate git repo in each ignored folder.`] : []),
  ];
};

/** The ignored files that the removal deletes, and the separate git repos in the ignored folders. No text for nothing to say. */
export const ignoredRemovalText = (ignored: IgnoredFiles | null, verb: 'deletes' | 'deleted'): string | null => {
  if (ignored === null) return null;
  const list = fileListText(ignored, 'ignored');
  const facts = [...(list === null ? [] : [`The removal ${verb} ${list.count}: ${list.names}.`]), ...ignoredRepoText(ignored.repos, verb)];
  return facts.length === 0 ? null : facts.join(' ');
};

const capIgnored = ({ paths, reachedCap, repos }: IgnoredFiles): IgnoredFiles => ({
  repos,
  paths: paths.slice(0, dismissWords.maxIgnoredShown),
  reachedCap: reachedCap || paths.length > dismissWords.maxIgnoredShown,
});

/** The remedy for a removal that ended in the middle. Git does not know the folder then, so its files have no other copy. */
const partRemovalHint = ({ workCopy }: CopyPlace, id: string): string =>
  `Copy each file that you want to keep out of ${shellWord(workCopy)}. Then move or delete that folder. ` +
  `Then run "${commandText(dismissYesLine(id))}" again.`;

/** What a failed removal left, as whole sentences, and the step that finishes the free. */
interface FailedRemoval {
  readonly facts: readonly string[];
  readonly hint: string;
}

/**
 * Look at the work copy after a failed removal. Report only absences that the disk confirms: an unreadable path gives no result.
 * Git deletes its own record of the work copy also when it cannot delete each file, so a folder that is no work tree now, a missing
 * tracked file or a missing ignored file shows that the removal began. An ignored folder that is still there can lack some files.
 */
const lookAfterRemoval = async (
  deps: Deps, place: CopyPlace, id: string, { paths, reachedCap, repos }: IgnoredFiles, { patches, reposUnsearched }: Unlisted,
): Promise<FailedRemoval> => {
  const { workCopy } = place;
  const gone: string[] = [];
  const folders: string[] = [];
  for (const path of paths) {
    const found = await deps.fs.lstat(resolve(workCopy, path));
    if (!found.ok) continue;
    if (found.value === null) gone.push(path);
    else if (found.value === 'dir') folders.push(displayLine(path));
  }
  const goneRepos: string[] = [];
  for (const folder of repos.folders) {
    const found = await deps.fs.lstat(resolve(workCopy, folder, GIT_ENTRY));
    if (found.ok && found.value === null) goneRepos.push(folder);
  }
  const copy = await deps.fs.lstat(workCopy);
  const isThere = !copy.ok || copy.value !== null;
  const known = isThere && (await isWorkTreeRoot(deps, workCopy, COPY_READ));
  const status = known ? await statusOf(deps, workCopy, COPY_READ) : null;
  const lostTracked = status?.ok === true && status.value.some(({ tree }) => tree === 'D');
  if (known && gone.length === 0 && goneRepos.length === 0 && !lostTracked) return { facts: [], hint: removalHint(place, id) };
  const deleted = ignoredRemovalText(capIgnored({ paths: gone, reachedCap: false, repos: { folders: goneRepos, unsearched: repos.unsearched } }), 'deleted');
  const shown = folders.slice(0, dismissWords.maxIgnoredShown);
  // Git can delete its own folder of the work copy, with the patches in it, and then fail on the files.
  const left = patches === null ? null : await deps.fs.lstat(patches.folder);
  const lostPatches = left?.ok === true && left.value === null ? patches : null;
  const hintFor = (): string => {
    if (!isThere) return runAgain(dismissYesLine(id));
    return known ? removalHint(place, id) : partRemovalHint(place, id);
  };
  return {
    facts: [
      ...(deleted === null ? [] : [deleted]),
      ...unlistedText({ patches: lostPatches, reposUnsearched }, 'deleted'),
      ...(shown.length === 0 ? [] : [`Files in these ignored folders can be gone too: ${shown.join(', ')}.`]),
      ...(reachedCap ? [`${capitalize(program)} did not check the other ignored files.`] : []),
      ...(isThere ? [`The files that are left are in ${workCopy}.`] : []),
    ],
    hint: hintFor(),
  };
};

/** Read the files before removal. If either step fails, put the worker files back. */
const removeCopy = async (
  deps: Deps, place: CopyPlace, id: string, unlisted: Unlisted, kept: KeptFiles | null, progress: Progress,
): Promise<CliResult<IgnoredFiles>> => {
  // Read one extra path so the failure report can prove that the cap was exceeded.
  const ignored = await readIgnored(deps, place.workCopy, dismissWords.maxIgnoredShown + 1);
  const removed = ignored.ok ? await removeWorkTree(deps, place.clone, place.workCopy) : ignored;
  if (removed.ok) return ignored.ok ? ok(capIgnored(ignored.value)) : ignored;
  const after = ignored.ok ? await lookAfterRemoval(deps, place, id, ignored.value, unlisted) : null;
  const stay = kept === null ? [] : await moveWorkerFilesBack(deps, kept);
  if (stay.length > 0 && stay.length === kept?.moves.length) progress.left = progress.left.filter((step) => step !== moveStep);
  return err({
    ...removed.error,
    message: [asSentence(removed.error.message), ...(after?.facts ?? []), ...(stay.length === 0 ? [] : [stayText(stay)])].join(' '),
    ...(after === null ? {} : { hint: after.hint }),
  });
};

export interface FreedWorker {
  readonly stopped: StopOutcome;
  /** HEAD can change until the pane ends. Report the commit that the last read found. */
  readonly head: string | null;
  readonly branch: string | null;
  readonly kept: KeptFiles | null;
  readonly remaining: WorkerRemainder | null;
  /** The commits that only the work copy named, with their new names in the clone. */
  readonly older: readonly KeptCommit[];
  /** The ignored files at removal, or null if there was no work copy. */
  readonly ignored: IgnoredFiles | null;
  /** As the last look found it, or null if there was no work copy. */
  readonly unlisted: Unlisted | null;
}

/**
 * Free a worker after the look found no stop. The pane ends first. Under the state lock, check the files and commits again and
 * move the files. Read the ignored files just before Git removes the work copy. If either step fails, put the files
 * back. After removal, delete the last-seen line and the record. If no work copy is there, skip its reads and removal.
 */
export const freeWorker = async (deps: Deps, request: FreeRequest, look: WorkCopyLook | null): Promise<CliResult<FreedWorker>> => {
  const { home, workerId: id } = request;
  const last = recordStep(id);
  const left = [...(look === null ? [] : [`remove the work copy ${look.workCopy}`]), moveStep, last];
  const freed = await endAndFree(deps, request, left, async (progress) => {
    const now = look === null ? ok(null) : await readWork(deps, look, id);
    if (!now.ok) return now;
    const stop = now.value?.stops[0];
    if (stop !== undefined) return failure(stop.reason, stop.remedy);
    const older = now.value?.older ?? [];
    if (look !== null) {
      const saved = await keepCommits(deps, look.clone, older);
      if (!saved.ok) return saved;
      if (older.length > 0) progress.done.push(keptCommitText(older));
    }
    const moved = await moveWorkerFiles(deps, home, id);
    if (!moved.ok) return moved;
    const kept = moved.value;
    const unlisted = now.value?.unlisted ?? null;
    const removed = look === null || unlisted === null ? ok(null) : await removeCopy(deps, look, id, unlisted, kept, progress);
    if (!removed.ok) return removed;
    progress.done.push(...movedStep(kept), ...(look === null ? [] : [`removed the work copy ${look.workCopy}`]));
    progress.left = [last];
    const gone = await removeLineAndRecord(deps, home, id, progress);
    if (!gone.ok) {
      const deleted = ignoredRemovalText(removed.value, 'deleted');
      const facts = [...(deleted === null ? [] : [deleted]), ...(unlisted === null ? [] : unlistedText(unlisted, 'deleted'))];
      return facts.length === 0 ? gone : err({ ...gone.error, message: [asSentence(gone.error.message), ...facts].join(' ') });
    }
    return ok({
      kept, remaining: gone.value, head: now.value?.head ?? null, branch: now.value?.branch ?? null, older, ignored: removed.value, unlisted,
    });
  });
  return freed.ok ? ok({ stopped: freed.value.stopped, ...freed.value.value }) : freed;
};
