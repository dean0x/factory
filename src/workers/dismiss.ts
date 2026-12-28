import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { asSentence, failure, hasCode, stopCaseRefused, type CliError, type CliResult } from '../cli/errors.js';
import { displayLine, visibleLine } from '../cli/output.js';
import type { FactoryConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import {
  commonDirOf,
  defaultBranchOf,
  fetchBranches,
  GIT_ENTRY,
  headBranchOf,
  headOf,
  ignoredFilesOf,
  isAncestor,
  isOnBranch,
  isWorkTreeRoot,
  remoteBranchHeadOf,
  removeWorkTree,
  stashCountOf,
  statusOf,
  unlockWorkTreeLine,
  type GitReadOptions,
  type IgnoredList,
  type MarkedChange,
} from '../core/git.js';
import { err, ok } from '../core/result.js';
import { shellWord } from '../core/shell-word.js';
import type { PaneRow } from '../launch/tmux.js';
import { commands, commandText, dirs, dismissWords, flags, flagText, lastSeen, roles, workCopyGit, type StopCase } from '../names.js';
import { layoutOf } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { readOwnLastSeen, removeLastSeen } from './last-seen.js';
import { branchOf, removeWorkerRecord, workCopyOf, type WorkerRemainder } from './registry.js';
import { requireOtherPane, stopStateText, stopWorker, type StopOutcome } from './stop.js';
import { moveWorkerFiles, moveWorkerFilesBack, stayText, type KeptFiles } from './worker-files.js';

/**
 * The steps of `dismiss` (design 4.11, "Dismiss"). A worker is freed in one order: one look at the work copy reads and changes
 * nothing; then the pane ends. Under the state lock, the commits on no branch are read again, the files of the worker move to the
 * reviews folder, the work copy is removed with the plain git command (never with force), and the last-seen line and the record are
 * deleted. The branch stays. The path checks and the push check at the end of `worker reset` are here too.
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

/** A worker that passed the checks of the path: its work copy is a folder below `work-copies/`, and its clone is another folder. */
export interface DismissPlan extends DismissTarget, CopyPlace {
  /** The git folder that the clone keeps for the work copy. Every git read of the work copy takes the repo from this folder. */
  readonly gitDir: string;
  readonly branch: string;
  /** The default branch of the clone (`defaultBranchOf`), or null when the clone names none. */
  readonly defaultBranch: string | null;
}

/** The dry run of one worker, without the program name. */
export const dismissLine = (id: string): string => `${commands.dismiss} ${id}`;

/** The command that frees a worker, without the program name. */
export const dismissYesLine = (id: string): string => `${dismissLine(id)} ${flagText(flags.yes)}`;

/**
 * How a command names itself in the refusals of `planDismiss`: the command to run again (without the program name), the command as a
 * message names it, and the verb for what the command does not do with a folder that failed a check.
 */
interface PlanWords {
  readonly again: string;
  readonly command: string;
  readonly verb: string;
}

const runAgain = (again: string): string => `Run "${commandText(again)}" again.`;

/** True when `path` is `root` or lies below it. Both are real paths. */
const isInside = (root: string, path: string): boolean => {
  const rest = relative(root, path);
  return rest === '' || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`));
};

/**
 * The work copy must be a folder below the real folder `work-copies/`, at the depth `<project>/<id>`. The real paths are compared
 * with `path.relative`, so a link anywhere in the path that leads outside is a stop (exit 1).
 */
const requireBelowWorkCopies = async (
  deps: Deps,
  home: string,
  target: DismissTarget,
  workCopy: string,
  words: PlanWords,
): Promise<CliResult<string>> => {
  const copies = await deps.fs.realpath(layoutOf(home).workCopiesDir);
  if (!copies.ok) return copies;
  const real = await deps.fs.realpath(workCopy);
  if (!real.ok) return real;
  const rest = relative(copies.value, real.value);
  const parts = rest.split(sep);
  if (isAbsolute(rest) || parts.length !== 2 || parts[0] === '..' || parts[0] === '' || parts[1] !== target.id) {
    return failure(
      `the work copy ${workCopy} of the ${roles.worker} ${target.id} is not a folder of ${dirs.workCopies}/<project>/${target.id}, so ${words.command} does not ${words.verb} it`,
      `Check the folder and the links in its path. ${runAgain(words.again)}`,
    );
  }
  return ok(real.value);
};

/** The folder that the `gitdir:` line of the file `.git` names, as it is written, or null when the text has no such line. */
const linkedFolderOf = (text: string): string | null => {
  const [line = ''] = text.split('\n');
  if (!line.startsWith(workCopyGit.linkPrefix)) return null;
  const folder = line.slice(workCopyGit.linkPrefix.length).trim();
  return folder === '' ? null : folder;
};

/**
 * The git folder that the clone keeps for the work copy: a folder directly below `<git folder of the clone>/worktrees/`. The file
 * `.git` of the work copy must be a plain file, and its `gitdir:` line must name such a folder, and that folder must name the file
 * `.git` of this work copy back. Git takes the repo of a work copy from the folder that the file names, and a worker can write the
 * file, so every other link is a stop (exit 1), and no git command runs in the work copy. `workCopy` is the real path.
 */
const requireOwnGitDir = async (
  deps: Deps,
  target: DismissTarget,
  clone: string,
  workCopy: string,
  words: PlanWords,
): Promise<CliResult<string>> => {
  const refused = (): CliResult<never> =>
    failure(
      `the file ${GIT_ENTRY} of the work copy ${workCopy} of the ${roles.worker} ${target.id} does not name the folder that the clone ${clone} keeps for it, so ${words.command} runs no git command there`,
      `Check the file ${GIT_ENTRY} in the work copy. ${runAgain(words.again)}`,
    );
  const entry = join(workCopy, GIT_ENTRY);
  const kind = await deps.fs.lstat(entry);
  if (!kind.ok) return kind;
  if (kind.value !== 'file') return refused();
  const text = await deps.fs.readTextLimited(entry, workCopyGit.maxBytes);
  const named = text.ok ? linkedFolderOf(text.value) : null;
  if (named === null) return refused();
  const common = await commonDirOf(deps, clone);
  if (common === null) {
    return failure(`cannot find the git folder of the clone ${clone} of the project ${target.project}`, `Check the clone. ${runAgain(words.again)}`);
  }
  const realCommon = await deps.fs.realpath(common);
  if (!realCommon.ok) return realCommon;
  const admin = await deps.fs.realpath(resolve(workCopy, named));
  if (!admin.ok || dirname(admin.value) !== join(realCommon.value, workCopyGit.adminFolder)) return refused();
  const back = await deps.fs.readTextLimited(join(admin.value, workCopyGit.backPointer), workCopyGit.maxBytes);
  if (!back.ok) return refused();
  const pointed = await deps.fs.realpath(resolve(admin.value, back.value.trim()));
  return pointed.ok && pointed.value === entry ? ok(admin.value) : refused();
};

/**
 * The checks of the path, before anything is read from git or changed. The work copy must be the folder that the record rule gives,
 * a folder, and below the real folder of the work copies (exit 1). The project must be in the
 * config, and its clone must be a git work tree that is not inside the work copy (exit 1): the clone is never freed. The file `.git`
 * of the work copy must name the git folder that the clone keeps for it (exit 1). The refusals speak the words of the caller (`words`).
 */
export const planDismiss = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  target: DismissTarget,
  words: PlanWords,
): Promise<CliResult<DismissPlan>> => {
  const { id, project: projectId } = target;
  const again = runAgain(words.again);
  const workCopy = workCopyOf(home, projectId, id);
  const kind = await deps.fs.stat(workCopy);
  if (!kind.ok) return kind;
  if (kind.value !== 'dir') {
    return failure(`the work copy ${workCopy} of the ${roles.worker} ${id} is not a folder`, `Restore the folder. ${again}`);
  }
  const real = await requireBelowWorkCopies(deps, home, target, workCopy, words);
  if (!real.ok) return real;
  const project = config.recipe.projects.find((candidate) => candidate.id === projectId);
  if (project === undefined) {
    return failure(`the project ${projectId} of the ${roles.worker} ${id} is not in the config of this ${roles.node}`, `Add the project to the config. ${again}`);
  }
  const clone = resolve(home, project.path);
  const realClone = await deps.fs.realpath(clone);
  if (!realClone.ok || !(await isWorkTreeRoot(deps, clone))) {
    return failure(`the clone of the project ${projectId} (${clone}) is not a git work tree`, `Clone the repo of the project into that folder. ${again}`);
  }
  if (isInside(real.value, realClone.value)) {
    return failure(
      `the clone ${clone} of the project ${projectId} lies inside the work copy of the ${roles.worker} ${id}, so ${words.command} does not ${words.verb} it`,
      `Check the path of the project in the config. ${again}`,
    );
  }
  const gitDir = await requireOwnGitDir(deps, target, clone, real.value, words);
  if (!gitDir.ok) return gitDir;
  return ok({
    id,
    project: projectId,
    clone,
    workCopy: real.value,
    gitDir: gitDir.value,
    branch: branchOf(id),
    defaultBranch: await defaultBranchOf(deps, clone),
  });
};

/** A reason that stops a free, as a clause, and the step that clears it, as whole sentences. */
export interface DismissStop {
  readonly reason: string;
  readonly remedy: string;
}

/**
 * One fetch of a clone, for the worker branches and for the default branch of the clone: after it, the copies of these remote
 * branches are the state of the remote now.
 */
export const fetchClone = (deps: Deps, plan: DismissPlan): Promise<CliResult<void>> =>
  fetchBranches(deps, plan.clone, dismissWords.remote, roles.worker, plan.defaultBranch === null ? [] : [plan.defaultBranch]);

const namedFiles = (paths: readonly string[]): string => {
  const shown = paths.slice(0, dismissWords.maxFilesNamed).join(', ');
  return paths.length > dismissWords.maxFilesNamed ? `${shown} and ${paths.length - dismissWords.maxFilesNamed} more` : shown;
};

/**
 * True when the commit `head` is the commit of the remote copy `copy` or lies below it. A missing copy holds no commit. The clone
 * answers, because every work copy of a repo shares its commits.
 */
const isBelowCopy = async (deps: Deps, clone: string, head: string, copy: string | null): Promise<CliResult<boolean>> =>
  copy === null ? ok(false) : isAncestor(deps, clone, head, copy);

/**
 * The reason that the commits of the branch are not on the remote, or null when they are. The head must be on the remote copy of
 * the branch of the worker, or on the remote copy of the default branch of the clone: a new worker with no commit of its own has a
 * head on the default branch, so it holds nothing that the remote lacks. The default branch is read only when the own branch fails.
 */
const missingCommits = async (deps: Deps, plan: DismissPlan, head: string): Promise<CliResult<string | null>> => {
  const { clone, branch, defaultBranch } = plan;
  const remote = dismissWords.remote;
  const own = await remoteBranchHeadOf(deps, clone, remote, branch);
  if (!own.ok) return own;
  const onOwn = await isBelowCopy(deps, clone, head, own.value);
  if (!onOwn.ok) return onOwn;
  if (onOwn.value) return ok(null);
  const main = defaultBranch === null ? ok(null) : await remoteBranchHeadOf(deps, clone, remote, defaultBranch);
  if (!main.ok) return main;
  const onMain = await isBelowCopy(deps, clone, head, main.value);
  if (!onMain.ok) return onMain;
  if (onMain.value) return ok(null);
  if (own.value === null) {
    const also = defaultBranch === null ? '' : `, and its head is not on ${remote}/${defaultBranch}`;
    return ok(`the branch ${branch} is not on the remote ${remote}${also}`);
  }
  const also = defaultBranch === null ? '' : `, and ${remote}/${defaultBranch} does not hold them either`;
  return ok(`the branch ${branch} has commits that ${remote}/${branch} does not hold${also}`);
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

/** The reason and the step for the changed and untracked files of a work copy, or an empty list for a clean work copy. */
const changedFiles = (
  workCopy: string, entries: readonly { readonly path: string; readonly mark?: MarkedChange }[],
): readonly DismissStop[] => {
  if (entries.length === 0) return [];
  const one = entries.length === 1;
  const paths = entries.map(({ path, mark }) => mark === undefined ? path : visibleLine(path));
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
  return [
    {
      reason: `${paths.length} ${one ? 'file is' : 'files are'} changed and not saved in Git: ${namedFiles(paths)}`,
      remedy: [...clear, one ? 'Commit it, or delete it yourself.' : 'Commit them, or delete them yourself.'].join(' '),
    },
  ];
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
            remedy: `Put it on a branch with "git -C ${shellWord(workCopy)} switch -c NAME".`,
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

/**
 * The reasons that the work of a worker is not saved on the remote, or an empty list when it is. The caller fetched the clone first
 * (`fetchClone`). The work is saved when the work copy is clean, the head is on the remote branch of the worker or on the default
 * branch of the clone (the head is that commit or below it), and the stash is empty.
 */
export const unpushedReasons = async (deps: Deps, plan: DismissPlan): Promise<CliResult<readonly string[]>> => {
  const options = { gitDir: plan.gitDir };
  const read = await readHead(deps, plan, options);
  if (!read.ok) return read;
  const { head, loose } = read.value;
  const status = await statusOf(deps, plan.workCopy, options);
  if (!status.ok) return status;
  const files = changedFiles(plan.workCopy, status.value).map(({ reason }) => reason);
  const unpushed = head === null ? ok(null) : await missingCommits(deps, plan, head);
  if (!unpushed.ok) return unpushed;
  const stash = await stashNoteOf(deps, plan.clone);
  if (!stash.ok) return stash;
  const commits = head === null ? ['the work copy has no commit', ...files] : [...files, ...loose.map(({ reason }) => reason)];
  return ok([...commits, ...[unpushed.value, stash.value].filter((reason) => reason !== null)]);
};

const COPY_READ = { fileMonitorOff: true } as const;

const readIgnored = (deps: Deps, workCopy: string, cap: number = dismissWords.maxIgnoredShown): Promise<CliResult<IgnoredList>> =>
  ignoredFilesOf(deps, workCopy, cap, COPY_READ);

/** What the one look of `dismiss` found in a work copy. */
export interface WorkCopyLook extends CopyPlace {
  /** The commit of HEAD, or null when the work copy has no commit. */
  readonly head: string | null;
  /** The branch that HEAD names, or null when it names none. */
  readonly branch: string | null;
  /** The reasons for which the removal of the work copy would lose work. */
  readonly stops: readonly DismissStop[];
  /** The capped list of the ignored files that the removal deletes and that no commit holds. */
  readonly ignored: IgnoredList;
}

/**
 * The one look at the work copy of a worker: the changed files, the commits on no branch and the ignored files. It changes nothing.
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
  const place = { clone, workCopy };
  const read = await readHead(deps, place, COPY_READ);
  if (!read.ok) return read;
  const status = await statusOf(deps, workCopy, COPY_READ);
  if (!status.ok) return status;
  const ignored = await readIgnored(deps, workCopy);
  if (!ignored.ok) return ignored;
  const { head, branch, loose } = read.value;
  return ok({ ...place, head, branch, stops: [...changedFiles(workCopy, status.value), ...loose], ignored: ignored.value });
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
    return err(withStepsLeft(hasCode(error, stopCaseRefused) ? { ...error, hint } : error, id, progress));
  }
  progress.done.push(...stoppedStep(stopped.value));
  progress.left = left;
  const result = await withStateLock(deps, layoutOf(home), () => steps(progress));
  return result.ok ? ok({ stopped: stopped.value, value: result.value }) : err(withStepsLeft(result.error, id, progress));
};

/** Delete the last-seen line that the worker owns, and then its record. They go last: each run needs them to find the worker. */
export const removeLineAndRecord = async (deps: Deps, home: string, id: string, progress: Progress): Promise<CliResult<WorkerRemainder | null>> => {
  const seen = await readOwnLastSeen(deps, home, id);
  if (!seen.ok) return seen;
  if (seen.value.state === 'valid') {
    const line = await removeLastSeen(deps, home, seen.value.line[lastSeen.keys.sessionId]);
    if (!line.ok) return line;
    progress.done.push('deleted the last-seen line');
  }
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

export const ignoredRemovalText = (ignored: IgnoredList | null, verb: 'deletes' | 'deleted'): string | null => {
  const list = ignored === null ? null : fileListText(ignored, 'ignored');
  return list === null ? null : `The removal ${verb} ${list.count}: ${list.names}.`;
};

const capIgnored = ({ paths, reachedCap }: IgnoredList): IgnoredList => ({
  paths: paths.slice(0, dismissWords.maxIgnoredShown),
  reachedCap: reachedCap || paths.length > dismissWords.maxIgnoredShown,
});

/** Report only absences that the disk confirms. An unreadable path gives no result. */
const deletedIgnored = async (deps: Deps, workCopy: string, { paths }: IgnoredList): Promise<string | null> => {
  const gone: string[] = [];
  for (const path of paths) {
    const found = await deps.fs.lstat(resolve(workCopy, path));
    if (found.ok && found.value === null) gone.push(path);
  }
  return ignoredRemovalText(capIgnored({ paths: gone, reachedCap: false }), 'deleted');
};

/** Read the files before removal. If either step fails, put the worker files back. */
const removeCopy = async (
  deps: Deps, place: CopyPlace, id: string, kept: KeptFiles | null, progress: Progress,
): Promise<CliResult<IgnoredList>> => {
  // Read one extra path so the failure report can prove that the cap was exceeded.
  const ignored = await readIgnored(deps, place.workCopy, dismissWords.maxIgnoredShown + 1);
  const removed = ignored.ok ? await removeWorkTree(deps, place.clone, place.workCopy) : ignored;
  if (removed.ok) return ignored.ok ? ok(capIgnored(ignored.value)) : ignored;
  const deleted = ignored.ok ? await deletedIgnored(deps, place.workCopy, ignored.value) : null;
  const stay = kept === null ? [] : await moveWorkerFilesBack(deps, kept);
  const where = stay.length === 0 ? '' : ` ${stayText(stay)}`;
  if (stay.length > 0 && stay.length === kept?.moves.length) progress.left = progress.left.filter((step) => step !== moveStep);
  return err({
    ...removed.error,
    message: `${asSentence(removed.error.message)}${deleted === null ? '' : ` ${deleted}`}${where}`,
    ...(ignored.ok ? { hint: removalHint(place, id) } : {}),
  });
};

export interface FreedWorker {
  readonly stopped: StopOutcome;
  /** HEAD can change until the pane ends. Report the commit that the last read found. */
  readonly head: string | null;
  readonly branch: string | null;
  readonly kept: KeptFiles | null;
  readonly remaining: WorkerRemainder | null;
  /** The ignored files at removal, or null if there was no work copy. */
  readonly ignored: IgnoredList | null;
}

/**
 * Free a worker after the look found no stop. The pane ends first. Under the state lock, read the commits on no branch again and
 * move the files. Read the ignored files just before Git removes the work copy. If either step fails, put the files
 * back. After removal, delete the last-seen line and the record. If no work copy is there, skip its reads and removal.
 */
export const freeWorker = async (deps: Deps, request: FreeRequest, look: WorkCopyLook | null): Promise<CliResult<FreedWorker>> => {
  const { home, workerId: id } = request;
  const last = recordStep(id);
  const left = [...(look === null ? [] : [`remove the work copy ${look.workCopy}`]), moveStep, last];
  const freed = await endAndFree(deps, request, left, async (progress) => {
    const now = look === null ? ok(null) : await readHead(deps, look, COPY_READ);
    if (!now.ok) return now;
    const loose = now.value?.loose[0];
    if (loose !== undefined) return failure(loose.reason, `${loose.remedy} ${runAgain(dismissYesLine(id))}`);
    const moved = await moveWorkerFiles(deps, home, id);
    if (!moved.ok) return moved;
    const kept = moved.value;
    const removed = look === null ? ok(null) : await removeCopy(deps, look, id, kept, progress);
    if (!removed.ok) return removed;
    progress.done.push(...movedStep(kept), ...(look === null ? [] : [`removed the work copy ${look.workCopy}`]));
    progress.left = [last];
    const gone = await removeLineAndRecord(deps, home, id, progress);
    if (!gone.ok) {
      const deleted = ignoredRemovalText(removed.value, 'deleted');
      return deleted === null ? gone : err({ ...gone.error, message: `${asSentence(gone.error.message)} ${deleted}` });
    }
    return ok({ kept, remaining: gone.value, head: now.value?.head ?? null, branch: now.value?.branch ?? null, ignored: removed.value });
  });
  return freed.ok ? ok({ stopped: freed.value.stopped, ...freed.value.value }) : freed;
};
