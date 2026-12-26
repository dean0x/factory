import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { failure, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import { isSlug } from '../config/primitives.js';
import type { FactoryConfig } from '../config/schema.js';
import { accessFaultOf } from '../core/access.js';
import type { Deps } from '../core/deps.js';
import {
  commonDirOf,
  defaultBranchOf,
  fetchBranches,
  forceRemoveWorkTreeLine,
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
  type IgnoredList,
} from '../core/git.js';
import { err, ok, type Result } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { LINK_REMEDY } from '../core/safe-write.js';
import { shellWord } from '../core/shell-word.js';
import type { PaneRow } from '../launch/tmux.js';
import { commands, commandText, dirs, dismissStopCases, dismissWords, roles, workCopyGit, workerListWords } from '../names.js';
import { layoutOf, workerPathsOf } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { removeLastSeen } from './last-seen.js';
import { branchOf, removeWorkerRecord, workCopyOf } from './registry.js';
import type { WorkerStatus } from './status.js';
import { hooksOffReason } from './session-checks.js';
import { stopWorker, type StopOutcome } from './stop.js';

/**
 * The checks and the steps of `dismiss` (design 4.11, "Dismiss"). A worker is freed in one order: the checks of the path, the state
 * of the session and the check of the work read and change nothing; then the pane ends. Under the state lock the work is checked
 * again, the work copy is removed with the plain git command (never with force), and the last-seen line and the record are deleted
 * together. The branch stays.
 */

/** What names a worker for the checks: the id and the project of its record. */
interface DismissTarget {
  readonly id: string;
  readonly project: string;
}

/** A worker that passed the checks of the path: its work copy is a folder below `work-copies/`, and its clone is another folder. */
export interface DismissPlan extends DismissTarget {
  /** The primary clone of the project. It is never changed. */
  readonly clone: string;
  /** The real path of the work copy, as the checks of the path proved it. Every read and the removal use this path. */
  readonly workCopy: string;
  /** The git folder that the clone keeps for the work copy. Every git read of the work copy takes the repo from this folder. */
  readonly gitDir: string;
  readonly branch: string;
  /** The default branch of the clone (`defaultBranchOf`), or null when the clone names none. */
  readonly defaultBranch: string | null;
}

/** The command that a person runs again, without the program name: `dismiss ID`, or the words that the caller gives. */
export const dismissLine = (id: string): string => `${commands.dismiss} ${id}`;

/**
 * How a command names itself in the refusals of `planDismiss`: the command to run again (without the program name), the command as a
 * message names it, and the verb for what the command does not do with a folder that failed a check.
 */
interface PlanWords {
  readonly again: string;
  readonly command: string;
  readonly verb: string;
}

/** The words of `dismiss` for the worker with this id. */
const dismissPlanWords = (id: string): PlanWords => ({ again: dismissLine(id), command: commands.dismiss, verb: 'free' });

const runAgain = (again: string): string => `Run "${commandText(again)}" again.`;

/** True when `path` is `root` or lies below it. Both are real paths. */
const isInside = (root: string, path: string): boolean => {
  const rest = relative(root, path);
  return rest === '' || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`));
};

/**
 * The work copy must be a folder below the real folder `work-copies/`, at the depth `<project>/<id>`. The real paths are compared
 * with `path.relative`, so a link anywhere in the path that leads outside is a security stop (exit 4), whatever the link rule said
 * before.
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
    return safetyRefusal(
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
 * file, so every other link is a stop (exit 4), and no git command runs in the work copy. `workCopy` is the real path.
 */
const requireOwnGitDir = async (
  deps: Deps,
  target: DismissTarget,
  clone: string,
  workCopy: string,
  words: PlanWords,
): Promise<CliResult<string>> => {
  const refused = (): CliResult<never> =>
    safetyRefusal(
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
 * with no link in its path (exit 4), a folder, and below the real folder of the work copies (exit 4). The project must be in the
 * config, and its clone must be a git work tree that is not inside the work copy (exit 4): the clone is never freed. The file `.git`
 * of the work copy must name the git folder that the clone keeps for it (exit 4). The refusals speak the words of the caller (`words`);
 * the default is `dismiss`.
 */
export const planDismiss = async (
  deps: Deps,
  home: string,
  config: FactoryConfig,
  target: DismissTarget,
  words: PlanWords = dismissPlanWords(target.id),
): Promise<CliResult<DismissPlan>> => {
  const { id, project: projectId } = target;
  const again = runAgain(words.again);
  const workCopy = workCopyOf(home, projectId, id);
  const linked = await requireNoLinks(deps, home, [workCopy]);
  if (!linked.ok) return linked;
  const kind = await deps.fs.lstat(workCopy);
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
    return safetyRefusal(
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

/** A reason that stops a free with every flag, as a clause, and the step that clears it, as whole sentences. */
export interface DismissStop {
  readonly reason: string;
  readonly remedy: string;
}

/** The reason that the session of a worker may not end now, or ok. A worker with no live pane has no session to end. */
export const requireEndable = ({ id, running, state, pane, hooksOffFile }: WorkerStatus): Result<void, DismissStop> => {
  if (!running) return ok(undefined);
  if (state === workerListWords.states.busy) {
    return err({ reason: `the ${roles.worker} ${id} is busy: its session works now`, remedy: 'Wait until it waits at its prompt.' });
  }
  if (state === workerListWords.states.waits) {
    return err({
      reason: `the ${roles.worker} ${id} waits for an answer: a dialog is open in its session`,
      remedy: `Look at the pane ${pane ?? ''} and answer the dialog. Wait until the session waits at its prompt.`,
    });
  }
  if (state === workerListWords.states.unknown && hooksOffFile !== null) {
    return err({
      reason: `cannot tell if the ${roles.worker} ${id} waits at its prompt or works: ${hooksOffReason(hooksOffFile)}`,
      remedy: `Look at the pane ${pane ?? ''}. When it waits at its prompt, end that pane.`,
    });
  }
  if (state === workerListWords.states.unknown) {
    return err({
      reason: `cannot tell if the ${roles.worker} ${id} waits at its prompt or works`,
      remedy: `Look at the pane ${pane ?? ''}. When it waits at its prompt, wait for its next hook event or end that pane.`,
    });
  }
  return ok(undefined);
};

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

/** What the check of the work saw in one read of the work copy. */
export interface PushedCheck {
  /** The one read of HEAD that the check judged, or null when the work copy has no commit. */
  readonly head: string | null;
  /** The branch that HEAD names, or null when it names none. */
  readonly branch: string | null;
  /** The reasons for which the removal of the work copy would lose work: no flag passes them. */
  readonly stops: readonly DismissStop[];
  /** The reason that the commits are not known to be on the remote, or null when they are on it. The branch keeps them. */
  readonly unpushed: string | null;
}

/** What a caller knows of the work before the check reads it. */
interface KnownWork {
  /** The commits that the caller has proof for, for example the head that the board recorded for a closed item. They count as pushed. */
  readonly acceptedHeads?: readonly string[];
  /** The cause of a fetch that failed. The local copies of the remote branches are then an old answer, and the check reads none. */
  readonly remoteFault?: string | null;
}

/** The reason and the step for the changed and untracked files of a work copy, or an empty list for a clean work copy. */
const changedFiles = (paths: readonly string[]): readonly DismissStop[] => {
  if (paths.length === 0) return [];
  const one = paths.length === 1;
  return [
    {
      reason: `${paths.length} ${one ? 'file is' : 'files are'} changed and not saved in Git: ${namedFiles(paths)}`,
      remedy: one ? 'Commit it, or delete it yourself.' : 'Commit them, or delete them yourself.',
    },
  ];
};

/** The most signs of a commit id that a reason names. */
const SHORT_ID_CHARS = 12;

/**
 * The commits that no branch holds: HEAD names a commit and no branch, and no local or remote branch of the clone holds that commit.
 * The removal of the work copy would lose them.
 */
const commitsOnNoBranch = async (deps: Deps, plan: DismissPlan, head: string): Promise<CliResult<readonly DismissStop[]>> => {
  const held = await isOnBranch(deps, plan.clone, head);
  if (!held.ok) return held;
  return ok(
    held.value
      ? []
      : [
          {
            reason: `the commit ${head.slice(0, SHORT_ID_CHARS)} is on no branch`,
            remedy: `Put it on a branch with "git -C ${shellWord(plan.workCopy)} switch -c NAME".`,
          },
        ],
  );
};

/** The reason that the head is not known to be on the remote, or null. An accepted head needs no read of the remote. */
const unpushedReason = async (deps: Deps, plan: DismissPlan, head: string, known: KnownWork): Promise<CliResult<string | null>> => {
  const { acceptedHeads = [], remoteFault = null } = known;
  if (acceptedHeads.includes(head)) return ok(null);
  return remoteFault === null ? missingCommits(deps, plan, head) : ok(`cannot check the remote: ${remoteFault}`);
};

/**
 * The check of the work, with the head that it judged. The caller fetched the clone first (`fetchClone`) and gives the cause of a
 * fetch that failed. The work is pushed when the head is on the remote branch of the worker or on the default branch of the clone
 * (the head is that commit or below it), or when it is an accepted head. An accepted head never clears a stop: a changed or untracked
 * file, a commit on no branch, or a work copy with no commit. A git command that fails is a failure, never a reason. HEAD is read
 * once, and the check judges that read: a caller that names the head names the head of this value, never a second read that could
 * see another commit.
 */
export const checkPushed = async (deps: Deps, plan: DismissPlan, known: KnownWork = {}): Promise<CliResult<PushedCheck>> => {
  const { workCopy, gitDir } = plan;
  const head = await headOf(deps, workCopy, gitDir);
  if (!head.ok) return head;
  const branch = await headBranchOf(deps, workCopy, gitDir);
  if (!branch.ok) return branch;
  const status = await statusOf(deps, workCopy, gitDir);
  if (!status.ok) return status;
  const files = changedFiles(status.value.map((entry) => entry.path));
  if (head.value === null) {
    const noCommit: DismissStop = { reason: 'the work copy has no commit', remedy: `Check it with "git -C ${shellWord(workCopy)} status".` };
    return ok({ head: null, branch: branch.value, stops: [noCommit, ...files], unpushed: null });
  }
  const loose = branch.value === null ? await commitsOnNoBranch(deps, plan, head.value) : ok([]);
  if (!loose.ok) return loose;
  const unpushed = await unpushedReason(deps, plan, head.value, known);
  if (!unpushed.ok) return unpushed;
  return ok({ head: head.value, branch: branch.value, stops: [...files, ...loose.value], unpushed: unpushed.value });
};

/** What the stash of the repo holds, or null for an empty stash. Every work copy of the project shares it, and a free never changes it. */
export const stashNoteOf = async (deps: Deps, plan: DismissPlan): Promise<CliResult<string | null>> => {
  const stash = await stashCountOf(deps, plan.clone);
  if (!stash.ok) return stash;
  if (stash.value === 0) return ok(null);
  return ok(`the stash of the repo holds ${stash.value} ${stash.value === 1 ? 'entry' : 'entries'}, and every work copy of the project shares it`);
};

/** The reasons that the work of a worker is not saved on the remote, or an empty list when it is: `checkPushed`, and an entry of the stash. */
export const unpushedReasons = async (deps: Deps, plan: DismissPlan): Promise<CliResult<readonly string[]>> => {
  const checked = await checkPushed(deps, plan);
  if (!checked.ok) return checked;
  const stash = await stashNoteOf(deps, plan);
  if (!stash.ok) return stash;
  const { stops, unpushed } = checked.value;
  return ok([...stops.map(({ reason }) => reason), ...[unpushed, stash.value].filter((reason) => reason !== null)]);
};

/** The capped list of ignored files that the removal deletes and that no commit holds. */
export const ignoredIn = (deps: Deps, plan: DismissPlan): Promise<CliResult<IgnoredList>> =>
  ignoredFilesOf(deps, plan.workCopy, dismissWords.maxIgnoredShown, plan.gitDir);

/** The names of the files of the inbox of a worker, cut at the cap: the shape of the ignored list. */
export type InboxList = IgnoredList;

const NO_INBOX_FILES: InboxList = { paths: [], reachedCap: false };

/**
 * The files in the inbox of the worker: the free deletes them with the record of the worker, and no commit holds them. At most
 * `dismissWords.maxInboxShown` names are listed, and the list says when there are more (the read takes one name more than the cap).
 * A worker with no inbox folder has no file. The folder must be a real folder that this user owns and that no group or other users
 * can write: a link, or a folder of another user, is a security stop (exit 4). A read that fails is a failure. It changes nothing.
 */
export const inboxFilesIn = async (deps: Deps, home: string, id: string): Promise<CliResult<InboxList>> => {
  if (!isSlug(id)) return failure(`cannot read the inbox of the ${roles.worker}: the id is not a slug`);
  const { dir, inboxDir: folder } = workerPathsOf(home, id);
  const plain = await requireNoLinks(deps, home, [dir]);
  if (!plain.ok) return plain;
  const found = await deps.fs.lstat(folder);
  if (!found.ok) return found;
  if (found.value === null) return ok(NO_INBOX_FILES);
  if (found.value === 'link') return safetyRefusal(`cannot read ${folder}: it is a link`, LINK_REMEDY);
  if (found.value !== 'dir') return failure(`cannot read ${folder}: it is not a folder`);
  const info = await deps.fs.statInfo(folder);
  if (!info.ok) return info;
  const fault = info.value === null ? null : accessFaultOf(deps, info.value);
  if (fault !== null) {
    return safetyRefusal(
      `cannot read ${folder}: ${fault === 'otherOwner' ? 'it belongs to another user' : 'a group or other users can write it'}`,
      `Check who holds the folder and its mode. ${runAgain(dismissLine(id))}`,
    );
  }
  const names = await deps.fs.listLimited(folder, dismissWords.maxInboxShown + 1);
  if (!names.ok) return names;
  return ok({ paths: names.value.slice(0, dismissWords.maxInboxShown), reachedCap: names.value.length > dismissWords.maxInboxShown });
};

export interface WorkerFileList {
  readonly inbox: InboxList;
  readonly hasNotes: boolean;
}

/** The files that the removal of the worker record deletes. Read only the kind of the notes path, not its text. */
export const workerFilesIn = async (deps: Deps, home: string, id: string): Promise<CliResult<WorkerFileList>> => {
  const inbox = await inboxFilesIn(deps, home, id);
  if (!inbox.ok) return inbox;
  const notes = await deps.fs.lstat(workerPathsOf(home, id).notesFile);
  return notes.ok ? ok({ inbox: inbox.value, hasNotes: notes.value !== null }) : notes;
};

export interface FreeRequest {
  readonly home: string;
  /** The tmux session of the node: the id of the node. */
  readonly session: string;
  readonly plan: DismissPlan;
  /** The list of the panes of the session that the command read once, or null when no session runs. */
  readonly panes: readonly PaneRow[] | null;
  /** The session whose last-seen line this worker owns, or null when no line is known to be its own. */
  readonly lineSession: string | null;
  /**
   * The check that runs under the state lock, after the pane ended and before the work copy is removed. An error stops the free with
   * the work copy and the record kept, and the error says what ended before it. The lock is not re-entrant: the check takes no lock.
   */
  readonly beforeRemoval: () => Promise<CliResult<void>>;
}

export interface FreedWorker {
  readonly stopped: StopOutcome;
}

/**
 * The same error with what was done before it. Before the removal of the work copy, `dismiss` run again does the steps that are
 * left, so that is the remedy when the error has none. After the removal, `dismiss` can not run for the worker again, because its
 * checks need the work copy: the remedy names the paths that are left, to delete by hand, after the remedy of the error.
 */
const afterSteps = (error: CliError, id: string, done: readonly string[], leftByHand: readonly string[] = []): CliError => {
  const message = `${error.message}. ${done.length === 0 ? 'Nothing was freed' : `Done before this fault: ${done.join(', ')}`}`;
  if (leftByHand.length === 0) return { ...error, message, hint: error.hint ?? runAgain(dismissLine(id)) };
  const byHand =
    `The work copy is gone, so "${commandText(dismissLine(id))}" does not run again for this ${roles.worker}. ` +
    `Delete ${leftByHand.map(shellWord).join(' and ')} by hand.`;
  return { ...error, message, hint: error.hint === undefined ? byHand : `${error.hint} ${byHand}` };
};

/**
 * The remedy for a removal that git refuses. Git also refuses a work copy that is locked, and one that holds submodules, and
 * `dismiss` run again gets the same answer for both. A locked work copy is unlocked first. For submodules, git removes the work copy
 * only with force, and the checks of `dismiss` do not read the commits of a submodule, so the user checks them first. After that
 * removal, `dismiss` can not run for the worker again, so the remedy names the paths to delete by hand.
 */
const removalHint = (home: string, plan: DismissPlan, lineSession: string | null): string => {
  const leftByHand = [...(lineSession === null ? [] : [join(layoutOf(home).heartbeatDir, lineSession)]), workerPathsOf(home, plan.id).dir];
  return (
    `Git also refuses a work copy that is locked or that holds submodules. ` +
    `If it is locked, run "${unlockWorkTreeLine(plan.clone, plan.workCopy)}". Then run "${commandText(dismissLine(plan.id))}" again. ` +
    `If it holds submodules, check each submodule for changed files and for commits that are not pushed: the removal deletes them. ` +
    `Then run "${forceRemoveWorkTreeLine(plan.clone, plan.workCopy)}". ` +
    `Then delete ${leftByHand.map(shellWord).join(' and ')} by hand.`
  );
};

export const stoppedStep = (stopped: StopOutcome): readonly string[] => {
  switch (stopped.kind) {
    case 'no-pane':
      return [];
    case 'closed-dead':
      return [`closed the ended pane ${stopped.paneIds.join(', ')}`];
    case 'stopped':
      return [`ended the pane ${stopped.paneId}`];
    default: {
      const unreachable: never = stopped;
      return unreachable;
    }
  }
};

/**
 * Frees a worker after every check passed. In order: the pane ends (`stopWorker`, which sends TERM and never KILL, and refuses a
 * session that works now, also when it turned busy after the checks read its state). Then, under the state lock, so that no board
 * write comes between the check and the delete: the check of the request (`beforeRemoval`); the work copy is removed with the plain
 * git command, which refuses a changed or untracked file and has no force; the last-seen line and the record folder are deleted
 * together. The branch stays. A fault names what was done before it, also when another process holds the lock. Up to the removal of
 * the work copy, `dismiss` run again does the steps that are left. A fault after it names the paths to delete by hand (`afterSteps`).
 */
export const freeWorker = async (deps: Deps, request: FreeRequest): Promise<CliResult<FreedWorker>> => {
  const { home, session, plan, panes, lineSession, beforeRemoval } = request;
  const done: string[] = [];
  const stopped: CliResult<StopOutcome> =
    panes === null
      ? ok({ kind: 'no-pane' })
      : await stopWorker(deps, { home, session, workerId: plan.id, panes, allowed: dismissStopCases, again: dismissLine(plan.id) });
  if (!stopped.ok) return err(afterSteps(stopped.error, plan.id, done));
  done.push(...stoppedStep(stopped.value));
  const removeSteps = async (): Promise<CliResult<void>> => {
    const checked = await beforeRemoval();
    if (!checked.ok) return err(afterSteps(checked.error, plan.id, done));
    const removed = await removeWorkTree(deps, plan.clone, plan.workCopy);
    if (!removed.ok) {
      return err(afterSteps({ ...removed.error, hint: removed.error.hint ?? removalHint(home, plan, lineSession) }, plan.id, done));
    }
    done.push(`removed the work copy ${plan.workCopy}`);
    const recordDir = workerPathsOf(home, plan.id).dir;
    if (lineSession !== null) {
      const line = await removeLastSeen(deps, home, lineSession);
      if (!line.ok) return err(afterSteps(line.error, plan.id, done, [join(layoutOf(home).heartbeatDir, lineSession), recordDir]));
      done.push('deleted the last-seen line');
    }
    const record = await removeWorkerRecord(deps, home, plan.id);
    return record.ok ? ok(undefined) : err(afterSteps(record.error, plan.id, done, [recordDir]));
  };
  // The value of the lock call holds the result of the steps, so a fault of the lock and a fault of the steps stay apart.
  const steps = await withStateLock(deps, layoutOf(home), async () => ok(await removeSteps()));
  if (!steps.ok) return err(afterSteps(steps.error, plan.id, done));
  return steps.value.ok ? ok({ stopped: stopped.value }) : steps.value;
};
