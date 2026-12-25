import { basename, isAbsolute, join, normalize, resolve } from 'node:path';
import { codedFailure, failure, gitConfigUnreadable, hasCode, safetyRefusal, type CliError, type CliResult } from '../cli/errors.js';
import { isBranchName } from '../config/primitives.js';
import { guardOn } from '../guards/effective.js';
import { commands, commandText, dirs, guardIds, minGitVersion, program, stateSaveWords, trackedFiles, type CommandText } from '../names.js';
import type { Deps, RunOptions, RunOutput } from './deps.js';
import { isInUserClaudeFolder, isWrittenInside, userClaudeFolderOf } from './paths.js';
import { ok } from './result.js';
import { shellWord } from './shell-word.js';

const GIT_TIMEOUT_MS = 15_000;
const STATE_SAVE_TIMEOUT_MS = 3_000;
const CLONE_TIMEOUT_MS = 300_000;
const WORKTREE_TIMEOUT_MS = 120_000;
/** The entry that every work tree has in its top folder: a folder, or a file for a linked work tree. */
export const GIT_ENTRY = '.git';
const MAX_STDERR_CHARS = 200;

const GITHUB_URL =
  /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99}?)(?:\.git)?\/?$/;

/** The start of a URL with a scheme, up to and including the `@` that ends its userinfo. */
const URL_USERINFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/]*@/g;

/**
 * The text with the userinfo of every `scheme://` URL in it removed: the scheme, the host and the path stay.
 * Every text that holds a URL of a person goes through this function before it is shown or written.
 * The form `user@host:path` has no scheme and holds no secret, so it stays as it is.
 */
export const withoutUserinfo = (text: string): string => text.replace(URL_USERINFO, '$1');

/** `owner/name` of a GitHub remote URL, or null. Only the owner and the name are kept. */
export const parseGithubRepo = (url: string): string | null => {
  const match = GITHUB_URL.exec(url.trim());
  return match === null ? null : `${match[1]}/${match[2]}`;
};

/**
 * The setting that turns off the program that git runs to find the changed files. The value is empty on purpose. Before git 2.36,
 * `core.fsmonitor` is the path of a program, so the value `false` would make git run a program with that name; an empty value
 * names no program there. From git 2.36 an empty value reads as "off". So the file monitor is off on every git that factory accepts.
 */
const FILE_MONITOR_OFF = 'core.fsmonitor=';

/**
 * The first words of a git command in the folder `dir`. With `gitDir`, git takes the repo from that folder and the files from
 * `dir`, so the `.git` entry of `dir` is not read, and the file monitor is off. Use `gitDir` for a folder whose content a worker
 * can change.
 */
const gitIn = (dir: string, gitDir?: string): readonly string[] =>
  gitDir === undefined ? ['-C', dir] : ['-C', dir, '-c', FILE_MONITOR_OFF, '--git-dir', gitDir, '--work-tree', dir];

type GitRun = (args: readonly string[]) => Promise<CliResult<RunOutput>>;

const gitAt = (
  deps: Deps, dir: string, { timeoutMs = GIT_TIMEOUT_MS, gitDir }: { timeoutMs?: number; gitDir?: string | undefined } = {},
): GitRun => (args) => deps.run('git', [...gitIn(dir, gitDir), ...args], { timeoutMs, stateRepo: {} });

const gitForCurrentFolder = (deps: Deps): GitRun =>
  (args) => deps.run('git', ['-C', deps.cwd, ...args], { timeoutMs: GIT_TIMEOUT_MS });

/** Trimmed stdout of a git command, or null when it fails or git is absent. */
const gitOutputWith = async (run: GitRun, args: readonly string[]): Promise<string | null> => {
  const result = await run(args);
  return result.ok && result.value.exitCode === 0 ? result.value.stdout.trim() : null;
};

const gitOutput = (deps: Deps, dir: string, args: readonly string[]): Promise<string | null> =>
  gitOutputWith(gitAt(deps, dir), args);

export const currentConfigValue = (deps: Deps, key: string): Promise<string | null> =>
  gitOutputWith(gitForCurrentFolder(deps), ['config', key]);

/**
 * The first line of the message of git for a folder that no work tree holds: the plain form, the form that names the parent
 * folders, and the form at a mount point. The last form has a second line. Any other first line, also the line for a git file
 * that names no repo, is a failed read.
 */
const NO_REPO_LINE = /^fatal: not a git repository(?: \(or any (?:of the )?parent directories\): \.git| \(or any parent up to mount point .+\))?$/;

/** Keep a failed read distinct from a folder that git identifies as outside a work tree or below its top. */
const workTreeRootWith = async (run: GitRun, dir: string): Promise<CliResult<boolean>> => {
  const result = await run(['rev-parse', '--is-inside-work-tree', '--show-prefix']);
  if (!result.ok) return result;
  const { exitCode, stdout, stderr } = result.value;
  if (exitCode === 128 && NO_REPO_LINE.test(stderr.trim().split('\n')[0] ?? '')) return ok(false);
  const [inside, prefix] = stdout.split('\n');
  if (exitCode !== 0 || (inside !== 'true' && inside !== 'false')) return failure(`cannot check the git work tree of ${dir}`);
  return ok(inside === 'true' && (prefix ?? '') === '');
};

export const workTreeRootOf = (deps: Deps, dir: string): Promise<CliResult<boolean>> =>
  workTreeRootWith(gitAt(deps, dir), dir);

/** True when git identifies `dir` as the top folder of a work tree. */
export const isWorkTreeRoot = async (deps: Deps, dir: string): Promise<boolean> => {
  const root = await workTreeRootOf(deps, dir);
  return root.ok && root.value;
};

/** The shared Git folder as an absolute path, or null when there is no repo. */
const commonDirWith = async (run: GitRun, dir: string): Promise<string | null> => {
  const common = await gitOutputWith(run, ['rev-parse', '--git-common-dir']);
  return common === null || common === '' ? null : resolve(dir, common);
};

export const commonDirOf = (deps: Deps, dir: string): Promise<string | null> =>
  commonDirWith(gitAt(deps, dir), dir);

export const currentCommonDir = (deps: Deps): Promise<string | null> =>
  commonDirWith(gitForCurrentFolder(deps), deps.cwd);

/** The most entries of a folder that a scan reads. */
export const MAX_SCAN_ENTRIES = 200;

export interface SkippedFolder {
  readonly path: string;
  readonly reason: string;
}

export interface RepoScan {
  /** The main checkout of each repo that the folder holds one level down, sorted by path. */
  readonly repos: readonly string[];
  /** The folders that are one more checkout of a repo in `repos`. */
  readonly skipped: readonly SkippedFolder[];
  /** True when the folder holds more entries than the scan reads. */
  readonly truncated: boolean;
}

/**
 * The folders just below `dir` that are the top folder of a git work tree. It reads at most `MAX_SCAN_ENTRIES`
 * entries and follows no symbolic link. A folder that is the settings folder of Claude Code, or is inside it, is left
 * out by its written path, before any call on it. Only a folder with a `.git` entry can be a work tree, so git runs for those.
 * Two folders that share a git folder are one repo (a linked work tree): the checkout that holds the git folder is
 * listed, and the others are skipped. With no such checkout, the first folder by name is listed.
 */
export const listRepoChildren = async (deps: Deps, dir: string): Promise<CliResult<RepoScan>> => {
  const names = await deps.fs.list(dir);
  if (!names.ok) return names;
  const realDir = await deps.fs.realpath(dir);
  if (!realDir.ok) return realDir;

  interface Member {
    readonly path: string;
    /** The git folder of this checkout. A checkout that holds the shared git folder is the main one. */
    readonly ownGit: string;
  }
  const groups = new Map<string, Member[]>();
  for (const name of names.value.slice(0, MAX_SCAN_ENTRIES)) {
    const path = join(dir, name);
    if (isInUserClaudeFolder(deps, path)) continue;
    const real = join(realDir.value, name);
    const resolved = await deps.fs.realpath(path);
    if (!resolved.ok || resolved.value !== real) continue;
    const marker = await deps.fs.stat(join(path, GIT_ENTRY));
    if (!marker.ok || marker.value === null) continue;
    if (!(await isWorkTreeRoot(deps, path))) continue;
    const ownGit = join(real, GIT_ENTRY);
    // Git gives real paths, so the common folder is asked from the real path of the checkout.
    const common = (await commonDirOf(deps, real)) ?? ownGit;
    groups.set(common, [...(groups.get(common) ?? []), { path, ownGit }]);
  }

  const repos: string[] = [];
  const skipped: SkippedFolder[] = [];
  for (const [common, members] of groups) {
    const main = members.find((member) => member.ownGit === common) ?? members[0];
    if (main === undefined) continue;
    repos.push(main.path);
    for (const member of members.filter((candidate) => candidate !== main)) {
      skipped.push({ path: member.path, reason: `it is one more work tree of the repo ${basename(main.path)}` });
    }
  }
  return ok({
    repos: repos.sort(),
    skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
    truncated: names.value.length > MAX_SCAN_ENTRIES,
  });
};

/** The top folder of the current Git work tree, or null when there is no work tree. Git resolves links. */
export const currentWorkTreeTop = async (deps: Deps): Promise<string | null> => {
  const top = await gitOutputWith(gitForCurrentFolder(deps), ['rev-parse', '--show-toplevel']);
  return top === null || top === '' ? null : top;
};

/** The URL of the remote origin, or null when the repo has none. */
export const originUrlOf = (deps: Deps, dir: string): Promise<string | null> =>
  gitOutput(deps, dir, ['config', 'remote.origin.url']);

const hasIdentityWith = async (run: GitRun): Promise<boolean> => {
  const [name, email] = await Promise.all([
    gitOutputWith(run, ['config', 'user.name']), gitOutputWith(run, ['config', 'user.email']),
  ]);
  return name !== null && name !== '' && email !== null && email !== '';
};

const hasIdentity = (deps: Deps, dir: string): Promise<boolean> => hasIdentityWith(gitAt(deps, dir));

export const hasStateIdentity = (deps: Deps, dir: string): Promise<boolean> => hasIdentityWith(stateGit(deps, dir));

export const hasCommit = async (deps: Deps, dir: string): Promise<boolean> =>
  (await gitOutputWith(stateGit(deps, dir), ['rev-parse', '--verify', HEAD_REV])) !== null;

/** The default branch that the remote names (origin/HEAD), or null when the clone has no origin/HEAD. */
export const remoteDefaultBranchOf = async (deps: Deps, dir: string): Promise<string | null> => {
  const remote = await gitOutput(deps, dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const fromRemote = remote?.replace(/^origin\//, '') ?? '';
  return isBranchName(fromRemote) ? fromRemote : null;
};

/** The default branch: origin/HEAD, else the current branch, else null. */
export const defaultBranchOf = async (deps: Deps, dir: string): Promise<string | null> => {
  const fromRemote = await remoteDefaultBranchOf(deps, dir);
  if (fromRemote !== null) return fromRemote;
  const current = (await gitOutput(deps, dir, ['branch', '--show-current'])) ?? '';
  return isBranchName(current) ? current : null;
};

/** `cannot <what>: git exited with <code>` and the last line that git printed, with no userinfo and cut short. */
const exitFailure = (what: string, exitCode: number, stderr: string): CliResult<never> => {
  const detail = withoutUserinfo(stderr.trim().split('\n').at(-1) ?? '').slice(0, MAX_STDERR_CHARS);
  return failure(`cannot ${what}: git exited with ${exitCode}${detail === '' ? '' : ` (${detail})`}`);
};

/** One git step that has to work. */
const gitStepWith = async (run: GitRun, args: readonly string[], what: string): Promise<CliResult<void>> => {
  const result = await run(args);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  return result.value.exitCode === 0 ? ok(undefined) : failure(`cannot ${what}: git exited with ${result.value.exitCode}`);
};

const gitStep = (deps: Deps, dir: string, args: readonly string[], what: string): Promise<CliResult<void>> =>
  gitStepWith(gitAt(deps, dir), args, what);

/** The message of `run` ends with this signal name when the time limit stops the program. */
const TIME_LIMIT_SIGNAL = 'SIGTERM';

/** Clone the repo at `url` into the folder `target`. The `--` keeps a URL from acting as an option. */
export const gitClone = async (deps: Deps, url: string, target: string): Promise<CliResult<void>> => {
  const result = await deps.run('git', ['clone', '--', url, target], { timeoutMs: CLONE_TIMEOUT_MS, stateRepo: {} });
  const shown = withoutUserinfo(url);
  if (!result.ok && result.error.message.endsWith(`: ${TIME_LIMIT_SIGNAL}`)) {
    return failure(
      `cannot clone ${shown}: the clone took longer than ${CLONE_TIMEOUT_MS / 1000} seconds`,
      `An ssh clone can wait for a prompt that nobody sees. Load the key into an ssh agent, or sign in with "gh auth login", then run "${commandText(commands.init)}" again.`,
    );
  }
  if (!result.ok) return failure(`cannot clone ${shown}: ${withoutUserinfo(result.error.message)}`);
  return result.value.exitCode === 0 ? ok(undefined) : exitFailure(`clone ${shown}`, result.value.exitCode, result.value.stderr);
};

/**
 * True when the repo of `dir` has a local branch of this name. Git answers with exit code 1 for a branch that is not there.
 * Any other answer is a failure, because the repo may not be one.
 */
export const branchExists = async (deps: Deps, dir: string, branch: string): Promise<CliResult<boolean>> => {
  if (!isBranchName(branch)) return failure('cannot look for a branch: the name is not a branch name');
  const result = await gitAt(deps, dir)(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!result.ok) return failure(`cannot look for the branch ${branch}: ${result.error.message}`);
  if (result.value.exitCode === 0) return ok(true);
  if (result.value.exitCode === 1) return ok(false);
  return failure(`cannot look for the branch ${branch}: git exited with ${result.value.exitCode}`);
};

/**
 * Make the work copy of a worker: a new work tree of the repo of `clone` in `folder`, on the new branch `branch`. The branch
 * starts at the head of the clone. Git makes the folders above `folder`, and it fails when the branch or the folder exists.
 * The time limit is longer than for the other calls, because git writes every file of the project.
 */
export const addWorkTree = async (deps: Deps, clone: string, branch: string, folder: string): Promise<CliResult<void>> => {
  if (!isBranchName(branch)) return failure('cannot make the work copy: the branch is not a branch name');
  if (!isAbsolute(folder)) return failure('cannot make the work copy: the folder is not an absolute path');
  const what = `make the work copy ${folder}`;
  const result = await gitAt(deps, clone, { timeoutMs: WORKTREE_TIMEOUT_MS })(['worktree', 'add', '-b', branch, folder]);
  if (!result.ok && result.error.message.endsWith(`: ${TIME_LIMIT_SIGNAL}`)) {
    return failure(`cannot ${what}: git took longer than ${WORKTREE_TIMEOUT_MS / 1000} seconds`);
  }
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  return result.value.exitCode === 0 ? ok(undefined) : exitFailure(what, result.value.exitCode, result.value.stderr);
};

export const gitInit = (deps: Deps, dir: string): Promise<CliResult<void>> =>
  gitStepWith(stateGit(deps, dir, { mode: 'init' }), ['init', '-q'], 'create the state repository');

/**
 * The hooks of a repo do not run for a step of this tool. `/dev/null` is a file, so git finds no hook below it.
 * That turns off every hook, where the option of a commit turns off only two. An empty value is not documented as "no hooks".
 */
const NO_HOOKS = 'core.hooksPath=/dev/null';

/** The setting that turns off the signing of a commit. */
const NO_SIGNING = ['-c', 'commit.gpgsign=false'] as const;

const commitWords = (message: string): readonly string[] => ['commit', '-q', '-m', message];

const STATE_REPO_WORDS = ['-c', FILE_MONITOR_OFF, '-c', 'core.bare=false', `--git-dir=${GIT_ENTRY}`, '--work-tree=.'] as const;

type StateGitOptions = NonNullable<RunOptions['stateRepo']> & Pick<RunOptions, 'input' | 'timeoutMs'> & {
  readonly mode?: 'init' | 'read-config';
};

/** Run Git without parent repo variables. Init has no repo to pin. Only a config read sees the hook path. */
const stateGit = (deps: Deps, dir: string, { indexFile, mode, timeoutMs = GIT_TIMEOUT_MS, input }: StateGitOptions = {}): GitRun => {
  const lead = ['-C', dir];
  if (mode === undefined) lead.push('-c', NO_HOOKS);
  if (mode !== 'init') lead.push(...STATE_REPO_WORDS);
  const stateRepo = indexFile === undefined ? {} : { indexFile };
  return (args) => deps.run('git', [...lead, ...args], { timeoutMs, stateRepo, ...(input === undefined ? {} : { input }) });
};

/** Ask Git for the folder of its repo, with no repo named in the call. */
const askGitDir = async (
  deps: Deps, dir: string, option: '--git-dir' | '--absolute-git-dir', timeoutMs = GIT_TIMEOUT_MS,
): Promise<CliResult<string>> => {
  const result = await gitAt(deps, dir, { timeoutMs })(['rev-parse', option]);
  if (result.ok && result.value.exitCode === 0) return ok(result.value.stdout.replace(/\n$/, ''));
  const fatal = result.ok ? result.value.stderr.split('\n').find((line) => line.startsWith('fatal:')) : undefined;
  const detail = result.ok ? fatal ?? `git exited with ${result.value.exitCode}` : result.error.message;
  return failure(`cannot read the git folder of ${dir}: ${withoutUserinfo(detail).slice(0, MAX_STDERR_CHARS)}`);
};

/**
 * Git accepts the state folder. Ask this before the first step that names the `.git` entry of a folder that exists. `command` is the
 * command that the person runs again; a caller with its own remedy gives none.
 */
export const requireGitAccepts = async (deps: Deps, dir: string, command?: CommandText): Promise<CliResult<void>> => {
  const asked = await askGitDir(deps, dir, '--git-dir', STATE_SAVE_TIMEOUT_MS);
  if (asked.ok) return ok(undefined);
  if (command === undefined) return asked;
  return failure(asked.error.message, `Check the folder with "git -C ${dirs.state} status", then run "${commandText(command)}" again.`);
};

const stateStep = (deps: Deps, dir: string, args: readonly string[], what: string): Promise<CliResult<void>> =>
  gitStepWith(stateGit(deps, dir), args, what);

export interface RootRepoInput {
  /** The paths, relative to the root, that the first commit holds. No other path is staged. */
  readonly paths: readonly string[];
  readonly message: string;
  /** The name of the first branch. */
  readonly branch: string;
}

export interface RootRepo {
  /** False when git has no identity: the repo exists, and it holds no commit. */
  readonly committed: boolean;
}

/**
 * Make the root a git repo and commit the allowed paths. The root must hold no git folder yet. The paths are staged by
 * name, so a path that the share list ignores can not enter the commit. The hooks of git do not run for the commit.
 */
export const initRootRepo = async (deps: Deps, root: string, input: RootRepoInput): Promise<CliResult<RootRepo>> => {
  const entry = await deps.fs.stat(join(root, GIT_ENTRY));
  if (!entry.ok) return entry;
  if (entry.value !== null) return failure(`cannot create the config repository: ${root} holds a git repository already`);
  const made = await gitStep(deps, root, ['init', '-q', '-b', input.branch], 'create the config repository');
  if (!made.ok) return made;
  if (!(await hasIdentity(deps, root))) return ok({ committed: false });
  const staged = await gitStep(deps, root, ['add', '--', ...input.paths], 'stage the config files');
  if (!staged.ok) return staged;
  const committed = await gitStep(
    deps,
    root,
    [...NO_SIGNING, '-c', NO_HOOKS, ...commitWords(input.message)],
    'commit the config files',
  );
  return committed.ok ? ok({ committed: true }) : committed;
};

/** The paths that a repo tracks, in the order of git, and whether git named more paths than the list can hold. */
export interface TrackedList {
  /**
   * At most `maxCount` paths, relative to the top folder of the repo, exactly as git prints them. A path in the user
   * settings folder of Claude Code is not in the list, so that no reader of the list asks about that folder.
   */
  readonly paths: readonly string[];
  /** True when the repo tracks more paths than the list holds. A list that reached its cap is never complete. */
  readonly reachedCap: boolean;
}

/** The message of the error of `run` when the output of the program is larger than the program reads. */
const OUTPUT_TOO_LARGE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/**
 * The paths that the repo at `dir` tracks (`git ls-files -z`). The NUL separator keeps a path with a space or a line break
 * whole. The list holds at most `maxCount` paths. A repo that tracks more gives a list that reached its cap, and output
 * that is larger than the program reads counts the same way. The caller never uses a list that reached its cap. A path that
 * is, or is inside, the user settings folder of Claude Code is left out before the count, by its written path: no reader
 * of tracked files may ask the file system about that folder.
 */
export const trackedFilesOf = async (
  deps: Deps,
  dir: string,
  maxCount: number = trackedFiles.maxCount,
): Promise<CliResult<TrackedList>> => {
  const result = await gitAt(deps, dir)(['ls-files', '-z']);
  if (!result.ok) {
    return result.error.message.endsWith(OUTPUT_TOO_LARGE)
      ? ok({ paths: [], reachedCap: true })
      : failure(`cannot list the tracked files of ${dir}: ${result.error.message}`);
  }
  if (result.value.exitCode !== 0) {
    return failure(`cannot list the tracked files of ${dir}: git exited with ${result.value.exitCode}`);
  }
  const userFolder = userClaudeFolderOf(deps);
  const paths = result.value.stdout
    .split('\0')
    .filter((path) => path !== '' && (userFolder === null || !isWrittenInside(deps, userFolder, join(dir, path))));
  return ok({ paths: paths.slice(0, maxCount), reachedCap: paths.length > maxCount });
};

/** The most time that git gets to look for one tracked name. The status line waits for the answer. */
const TRACKED_NAME_TIMEOUT_MS = 1_000;

/**
 * The tracked paths that are `path` when the letter case does not count, as git writes them. `path` starts at `dir`, the top folder
 * of the repo. The words of `path` are plain text for git, with no pattern.
 */
export const trackedNamesOf = async (deps: Deps, dir: string, path: string): Promise<CliResult<readonly string[]>> => {
  const result = await gitAt(deps, dir, { timeoutMs: TRACKED_NAME_TIMEOUT_MS })(['ls-files', '-z', '--', `:(top,icase,literal)${path}`]);
  if (!result.ok) return result;
  if (result.value.exitCode !== 0) return failure(`git exited with ${result.value.exitCode}`);
  return ok([...new Set(result.value.stdout.split('\0').filter((name) => name !== ''))]);
};

/** The git mode of a link. */
export const LINK_MODE = '120000';

const FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/** True for the git mode of a plain file. */
export const isFileMode = (mode: string): boolean => FILE_MODES.has(mode);

/** One entry of a git tree. */
export interface TreeEntry {
  readonly mode: string;
  /** `blob` for a file or a link, `tree` for a folder, `commit` for a submodule. */
  readonly kind: string;
  readonly id: string;
  /** The size in bytes of a file or a link, or null for any other entry. */
  readonly size: number | null;
  /** The path from the top folder of the repo. */
  readonly path: string;
}

/** `<mode> <kind> <id> <size>TAB<path>`: the line of `git ls-tree -l -z`. The size is padded with spaces, and a folder has `-`. */
const TREE_ENTRY = /^(\d{6}) ([a-z]+) ([0-9a-f]{40,64}) +(-|\d+)\t([\s\S]+)$/;

const treeEntryOf = (record: string): TreeEntry | null => {
  const [, mode, kind, id, size, path] = TREE_ENTRY.exec(record) ?? [];
  if (mode === undefined || kind === undefined || id === undefined || size === undefined || path === undefined) return null;
  return { mode, kind, id, size: size === '-' ? null : Number(size), path };
};

/**
 * The entries that the last commit (HEAD) of the repo at `dir` has at `path` (`git ls-tree -z -l`), one level deep. A path with no
 * trailing slash gives the entry of the path itself: a folder, a file or a link. A path with a trailing slash gives the entries
 * of that folder. A repo with no commit, or a path that git can not read, is a failure. The commit is the one that a new work
 * tree of the repo starts from.
 */
export const headEntriesAt = (deps: Deps, dir: string, path: string): Promise<CliResult<readonly TreeEntry[]>> =>
  entriesWith(gitAt(deps, dir), dir, HEAD_REV, path);

/** The name of the last commit, as git takes it. */
export const HEAD_REV = 'HEAD';

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/** True when the text is a full commit id as git prints it: 40 to 64 lowercase hex digits. */
export const isObjectId = (text: string): boolean => OBJECT_ID.test(text);

const entriesWith = async (
  run: GitRun,
  dir: string,
  rev: string,
  path: string,
): Promise<CliResult<readonly TreeEntry[]>> => {
  if (rev !== HEAD_REV && !OBJECT_ID.test(rev)) return failure('cannot read a file of a commit: the commit id is not valid');
  const what = `cannot read ${path} of ${rev === HEAD_REV ? 'the last commit' : `the commit ${rev.slice(0, 12)}`} of ${dir}`;
  const result = await run(['ls-tree', '-z', '-l', rev, '--', path]);
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return failure(`${what}: git exited with ${result.value.exitCode}`);
  const entries: TreeEntry[] = [];
  for (const record of result.value.stdout.split('\0')) {
    if (record === '') continue;
    const entry = treeEntryOf(record);
    if (entry === null) return failure(`${what}: git printed an entry that ${program} can not read`);
    entries.push(entry);
  }
  return ok(entries);
};

/**
 * As `headEntriesAt`, for the state repo at `dir`, with the hooks off. `rev` is `HEAD` or a commit id (40 to 64 hex digits), so no
 * word acts as an option.
 */
export const stateEntriesAt = (deps: Deps, dir: string, rev: string, path: string): Promise<CliResult<readonly TreeEntry[]>> =>
  entriesWith(stateGit(deps, dir), dir, rev, path);

const blobTextWith = async (run: GitRun, dir: string, id: string): Promise<CliResult<string>> => {
  if (!OBJECT_ID.test(id)) return failure('cannot read a file of git: the object id is not valid');
  const what = `cannot read the file ${id} of ${dir}`;
  const result = await run(['cat-file', 'blob', id]);
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return failure(`${what}: git exited with ${result.value.exitCode}`);
  return ok(result.value.stdout);
};

/** The text of the file of git with this object id. The caller checks the size first, from the entry of the file. */
export const blobTextOf = (deps: Deps, dir: string, id: string): Promise<CliResult<string>> =>
  blobTextWith(gitAt(deps, dir), dir, id);

/** As `blobTextOf`, for the state repo at `dir`, with the hooks off. */
export const stateBlobTextOf = (deps: Deps, dir: string, id: string): Promise<CliResult<string>> =>
  blobTextWith(stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS }), dir, id);

/**
 * The ids of the commits that changed `path`, on the line of first parents from the last commit of the state repo at `dir`, newest
 * first, at most `limit` of them (`git log --first-parent`). The first id is the commit that made the file as the last commit has it.
 * An id that git prints and that is no object id is a failure, so a line of other text (for example a signature report) never counts.
 */
export const stateCommitsOf = async (deps: Deps, dir: string, path: string, limit: number): Promise<CliResult<readonly string[]>> => {
  if (!Number.isInteger(limit) || limit < 1) return failure('cannot read the history of a file: the limit is not a whole number above 0');
  const what = `cannot read the history of ${path} in ${dir}`;
  const words = ['log', '--first-parent', '--no-show-signature', '--format=%H', '-n', String(limit), HEAD_REV, '--', path];
  const result = await stateGit(deps, dir)(words);
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return failure(`${what}: git exited with ${result.value.exitCode}`);
  const ids = result.value.stdout.split('\n').filter((line) => line !== '');
  if (ids.length > limit || !ids.every((id) => OBJECT_ID.test(id))) {
    return failure(`${what}: git printed a line that ${program} can not read`);
  }
  return ok(ids);
};

/** The most paths that one ignore check takes. */
export const MAX_IGNORE_PATHS = 256;

/**
 * The paths of `paths` that the ignore rules of the repo at `dir` match (`git check-ignore`). A path that the repo tracks
 * is never ignored in the view of git. Git is asked for one path at a time, and only its exit code counts: 0 means ignored,
 * 1 means not ignored. The answer of git is never parsed, so a path with an odd name gets a true answer. Any other exit
 * code is an error, so a failure is never read as "not ignored". At most `MAX_IGNORE_PATHS` paths are asked.
 */
export const ignoredPathsOf = async (
  deps: Deps,
  dir: string,
  paths: readonly string[],
): Promise<CliResult<ReadonlySet<string>>> => {
  if (paths.length > MAX_IGNORE_PATHS) {
    return failure(`cannot check ${paths.length} paths against the ignore rules: the most is ${MAX_IGNORE_PATHS}`);
  }
  const what = `cannot check the ignore rules of ${dir}`;
  const ignored = new Set<string>();
  for (const path of paths) {
    const result = await gitAt(deps, dir)(['check-ignore', '-q', '--', path]);
    if (!result.ok) return failure(`${what}: ${result.error.message}`);
    if (result.value.exitCode === 0) ignored.add(path);
    else if (result.value.exitCode !== 1) return failure(`${what}: git exited with ${result.value.exitCode}`);
  }
  return ok(ignored);
};

const isStateWorkTreeRoot = async (deps: Deps, dir: string): Promise<boolean> => {
  const root = await workTreeRootWith(stateGit(deps, dir), dir);
  return root.ok && root.value;
};

/**
 * `dir` is the top folder of a work tree of its own. A git write in a folder that is inside the work tree of another repo
 * would change that repo, so the write waits for this check. `what` names the folder for the message.
 */
export const requireWorkTreeTop = async (deps: Deps, dir: string, what: string): Promise<CliResult<void>> =>
  (await isStateWorkTreeRoot(deps, dir))
    ? ok(undefined)
    : safetyRefusal(
        `${what} ${dir} is not the top folder of a git work tree of its own, so ${program} makes no git change there`,
        `Move ${dir} away, then run "${commandText(commands.init)}" again.`,
      );

/**
 * The id of the commit that HEAD names, or null when the repo has no commit. It is an error when git cannot run. `gitDir` is the git
 * folder that the repo of `dir` has; see `gitIn`.
 */
export const headOf = async (deps: Deps, dir: string, gitDir?: string): Promise<CliResult<string | null>> => {
  const result = await gitAt(deps, dir, { gitDir })(['rev-parse', '--verify', HEAD_REV]);
  if (!result.ok) return failure(`cannot read the last commit of ${dir}: ${result.error.message}`);
  return ok(result.value.exitCode === 0 ? result.value.stdout.trim() : null);
};

/** The prefix of the full name of a local branch. */
const BRANCH_REFS = 'refs/heads/';

/** The exit code of `git symbolic-ref --quiet` for a HEAD that names a commit and no branch. */
const DETACHED_EXIT = 1;

/**
 * The branch that HEAD names, or null when HEAD names a commit and no branch. A HEAD that git can not read is a failure, never a
 * null. `gitDir` is the git folder that the repo of `dir` has; see `gitIn`.
 */
export const headBranchOf = async (deps: Deps, dir: string, gitDir: string): Promise<CliResult<string | null>> => {
  const what = `read the branch of ${dir}`;
  const result = await gitAt(deps, dir, { gitDir })(['symbolic-ref', '--quiet', HEAD_REV]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode === DETACHED_EXIT) return ok(null);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const ref = result.value.stdout.trim();
  return ref.startsWith(BRANCH_REFS) ? ok(ref.slice(BRANCH_REFS.length)) : failure(`cannot ${what}: HEAD does not name a branch`);
};

/** True when a local branch, or the local copy of a remote branch, holds the commit in the repo of `dir`. */
export const isOnBranch = async (deps: Deps, dir: string, commit: string): Promise<CliResult<boolean>> => {
  if (!isObjectId(commit)) return failure('cannot look for the branches of a commit: the commit id is not valid');
  const what = `look for the branches that hold the commit ${commit}`;
  const result = await gitAt(deps, dir)(['for-each-ref', '--count=1', '--format=%(refname)', '--contains', commit, BRANCH_REFS, 'refs/remotes/']);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  return ok(result.value.stdout.trim() !== '');
};

/** The exit code of `git rev-parse -q --verify` for a name that git does not find: the repo has no commit. */
const GIT_NOT_FOUND_EXIT = 1;

/**
 * As `headOf`, for the state repo at `dir`, with the hooks off and the file monitor off. Only the exit code that means "not found" (1,
 * with the quiet form of `rev-parse`) is a repo with no commit. Any other exit code is an error, so a HEAD that git cannot read is never
 * taken for a repo with no commit.
 */
export const stateHeadOf = async (deps: Deps, dir: string): Promise<CliResult<string | null>> => {
  const what = `cannot read the last commit of ${dir}`;
  const result = await stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS })(['rev-parse', '-q', '--verify', HEAD_REV]);
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode === 0) {
    const id = result.value.stdout.trim();
    return isObjectId(id) ? ok(id) : failure(`${what}: git did not print a full commit id`);
  }
  if (result.value.exitCode === GIT_NOT_FOUND_EXIT) return ok(null);
  return failure(`${what}: git exited with ${result.value.exitCode}`);
};

/** One path of `git status`: its state in the index, its state in the work tree, and the path in the repo. */
export interface StatusEntry {
  /** A space for no change; `?` for a file that git does not track. */
  readonly index: string;
  readonly tree: string;
  readonly path: string;
}

/** The characters before the path in an entry of the porcelain form: two states and a space. */
const STATUS_PREFIX_LENGTH = 3;
/** A rename or a copy puts a second path, the old one, after its entry. */
const WITH_OLD_PATH = ['R', 'C'];

const parseStatus = (stdout: string): readonly StatusEntry[] => {
  const parts = stdout.split('\0');
  const entries: StatusEntry[] = [];
  for (let at = 0; at < parts.length; at += 1) {
    const part = parts[at] ?? '';
    if (part.length <= STATUS_PREFIX_LENGTH) continue;
    const entry = { index: part.charAt(0), tree: part.charAt(1), path: part.slice(STATUS_PREFIX_LENGTH) };
    entries.push(entry);
    if (WITH_OLD_PATH.includes(entry.index) || WITH_OLD_PATH.includes(entry.tree)) at += 1;
  }
  return entries;
};

const MAX_SHOWN_PATHS = 5;

const shownPaths = (paths: readonly string[]): string => {
  const shown = paths.slice(0, MAX_SHOWN_PATHS).join(', ');
  return paths.length > MAX_SHOWN_PATHS ? `${shown} and ${paths.length - MAX_SHOWN_PATHS} more` : shown;
};

/** The keys of the local git config that name a program and have no switch to turn them off for one call: a filter driver and a config hook. */
const PROGRAM_KEY_PREFIXES: readonly string[] = ['filter.', 'hook.'];

/** The scopes of `git config --show-scope` that belong to the folder itself. */
const FOLDER_SCOPES: ReadonlySet<string> = new Set(['local', 'worktree']);

/** The exit code of git for an option that it does not know. */
const GIT_UNKNOWN_OPTION_EXIT = 129;

export interface GitVersion {
  readonly major: number;
  readonly minor: number;
}

/** The most characters of the output of `git --version` that are read. A longer output is not a version. */
const MAX_VERSION_OUTPUT_CHARS = 200;

/** The start of the output of `git --version`: `git version 2.45.1`, `git version 2.39.5 (Apple Git-154)`, `git version 2.45.1.windows.1`. */
const GIT_VERSION = /^git version (\d{1,4})\.(\d{1,4})(?!\d)/;

/** The version in the output of `git --version`. Null when the output is longer than `MAX_VERSION_OUTPUT_CHARS` or has no version. */
export const parseGitVersion = (text: string): GitVersion | null => {
  if (text.length > MAX_VERSION_OUTPUT_CHARS) return null;
  const match = GIT_VERSION.exec(text.trim());
  return match === null ? null : { major: Number(match[1]), minor: Number(match[2]) };
};

const [MIN_GIT_MAJOR = 0, MIN_GIT_MINOR = 0] = minGitVersion.split('.').map(Number);

/** True when the version is `minGitVersion` or newer: the oldest git that the steps in the state folder need. */
export const isGitNewEnough = (version: GitVersion): boolean =>
  version.major > MIN_GIT_MAJOR || (version.major === MIN_GIT_MAJOR && version.minor >= MIN_GIT_MINOR);

/**
 * The problem with the git on PATH, or null when it is new enough. A version that cannot be read is a problem too, so the check fails
 * closed. The text ends with the fix in parentheses, and it has no end mark, so a caller can join it with others.
 */
export const gitVersionProblem = async (deps: Deps): Promise<string | null> => {
  const needs = `${program} needs git ${minGitVersion} or later`;
  const result = await deps.run('git', ['--version'], { timeoutMs: GIT_TIMEOUT_MS });
  const version = result.ok && result.value.exitCode === 0 ? parseGitVersion(result.value.stdout) : null;
  if (version === null) return `cannot read the version of git (${needs})`;
  if (isGitNewEnough(version)) return null;
  return `git ${version.major}.${version.minor} is older than ${minGitVersion} (${needs}; update git)`;
};

/** The scope word that git prints: lower case letters only. Any other text means that the list is not read right. */
const SCOPE_WORD = /^[a-z]+$/;

interface ProgramKey {
  readonly scope: string;
  readonly key: string;
  /** Git prints these driver names like attribute states. */
  readonly reserved: boolean;
}

/**
 * Read the program keys of the folder and command scopes, and reserved driver keys of every scope. With `-z`, git prints
 * the scope, a NUL, the key, a line break, the value and a NUL. The line break is absent when a key has no value.
 * The value can hold line breaks, so the key ends at the first one. Null when the list is not in this form.
 */
const programKeysOf = (stdout: string): readonly ProgramKey[] | null => {
  const parts = stdout.split('\0');
  if (parts.pop() !== '' || parts.length % 2 !== 0) return null;
  const keys: ProgramKey[] = [];
  for (let at = 0; at < parts.length; at += 2) {
    const scope = parts[at] ?? '';
    const entry = parts[at + 1] ?? '';
    if (!SCOPE_WORD.test(scope)) return null;
    const lineBreak = entry.indexOf('\n');
    const key = lineBreak < 0 ? entry : entry.slice(0, lineBreak);
    const lower = key.toLowerCase();
    const reserved = lower.startsWith('filter.unset.') || lower.startsWith('filter.unspecified.');
    if (reserved || ((FOLDER_SCOPES.has(scope) || scope === 'command') && PROGRAM_KEY_PREFIXES.some((prefix) => lower.startsWith(prefix)))) {
      keys.push({ scope, key, reserved });
    }
  }
  return keys;
};

/**
 * Refuse (exit 4) for a program key in the folder or command config. Refuse reserved filter driver keys in every scope,
 * even when the guard is off. The refusal names the keys. The check reads only.
 * The read needs git 2.26 (`--show-scope`). A git that does not know the option exits with 129: that error (exit 1) names the
 * version and carries the code `gitConfigUnreadable`, so a caller can tell it from the other failures. Any other fault (git does
 * not run, the time limit, another exit code, a list that does not parse) is a plain failure (exit 1) with no code and no
 * version text. Every fault is an error, never an accept. `command` is the command that the person runs again. While the git
 * safety guard of the node above the state folder is off, a key that names a program is no stop; a list that git can not give
 * still is.
 */
export const requireStateConfigSafe = async (
  deps: Deps, stateDir: string, command: CommandText, alwaysCheck = false, localHint?: string,
): Promise<CliResult<void>> => {
  const again = `then run "${commandText(command)}" again.`;
  const cannotRead = `cannot read the git config of ${dirs.state}`;
  const unreadable = (detail: string): CliResult<never> =>
    failure(`${cannotRead}: ${detail}`, `Find the cause with "git -C ${dirs.state} config --list", ${again}`);
  const result = await stateGit(deps, stateDir)(['config', '--list', '--show-scope', '--includes', '-z']);
  if (!result.ok) return unreadable(result.error.message);
  if (result.value.exitCode === GIT_UNKNOWN_OPTION_EXIT) {
    return codedFailure(
      gitConfigUnreadable,
      `${cannotRead}: git does not know the option --show-scope. ${program} needs git ${minGitVersion} or later`,
      `Update git, ${again}`,
    );
  }
  if (result.value.exitCode !== 0) return unreadable(`git exited with ${result.value.exitCode}`);
  const keys = programKeysOf(result.value.stdout);
  if (keys === null) return unreadable('git printed a list that is not in the form that was expected');
  if (keys.length === 0) return ok(undefined);
  const checkAll = alwaysCheck || await guardOn(deps, guardIds.gitSafety);
  const refused = checkAll ? keys : keys.filter(({ reserved }) => reserved);
  const local = refused.filter(({ scope }) => FOLDER_SCOPES.has(scope)).map(({ key }) => key);
  const fromCommand = refused.filter(({ scope }) => scope === 'command').map(({ key }) => key);
  const [first] = local;
  if (first !== undefined) {
    const unset = `git -C ${dirs.state} config --unset ${shellWord(first)}`;
    const other = fromCommand.length === 0 ? '' : ` Command config also sets ${shownPaths(fromCommand)}.`;
    return safetyRefusal(
      `the local git config of ${dirs.state} sets ${shownPaths(local)}, which ${local.length === 1 ? 'names' : 'name'} a program, so ${program} makes no git change there.${other}`,
      localHint ?? (local.length === 1
        ? `Remove the key with "${unset}", ${again}`
        : `Remove each key, for example the first with "${unset}", ${again}`),
    );
  }
  if (fromCommand.length > 0) {
    return safetyRefusal(
      `GIT_CONFIG_COUNT or GIT_CONFIG_PARAMETERS sets ${shownPaths(fromCommand)} in ${dirs.state}. ${program} makes no git change there.`,
      `Remove these settings from GIT_CONFIG_COUNT or GIT_CONFIG_PARAMETERS, ${again}`,
    );
  }
  return refused.length === 0 ? ok(undefined) : safetyRefusal(
    `the git config sets reserved filter keys: ${shownPaths(refused.map(({ key }) => key))}`,
    `Rename the filter drivers or remove their settings, ${again}`,
  );
};

/**
 * The check of a command that only warns about a state repo that is not ready, and still stops (exit 1) when git is too old to list
 * the config scopes: the one failure of `requireStateConfigSafe` that carries the code `gitConfigUnreadable`. A state folder with no
 * `.git` entry has no config to list, and every other result is ok here: the first step that commits reports it, as a warning.
 */
export const requireStateConfigListable = async (deps: Deps, stateDir: string, command: CommandText): Promise<CliResult<void>> => {
  const repo = await deps.fs.stat(join(stateDir, GIT_ENTRY));
  if (!repo.ok || repo.value === null) return ok(undefined);
  const safe = await requireStateConfigSafe(deps, stateDir, command);
  return !safe.ok && hasCode(safe.error, gitConfigUnreadable) ? safe : ok(undefined);
};

/** The commit and paths that the ready check read. The old entries come only from that commit. */
export interface StateRepoReady {
  readonly head: string | null;
  readonly paths: readonly string[];
  readonly oldEntries: ReadonlyMap<string, TreeEntry>;
}

interface StateFolderMove {
  readonly from: string;
  readonly to: string;
}

export interface StateReadyOptions {
  /** Paths from the top of the state repository. */
  readonly folderMoves?: readonly StateFolderMove[];
  /** Paths that can have work tree changes. Staged changes and conflicts still have their own checks. */
  readonly allowDirty?: readonly string[];
  /** Repair handles these exact staged paths itself or leaves them alone. A conflict still stops the repair. */
  readonly allowStaged?: readonly string[];
  /** A hint for a dirty-path stop. Undefined keeps the general hint. */
  readonly dirtyHint?: (entries: readonly StatusEntry[], message: string) => string | undefined;
}

const pathWithin = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

/**
 * A path in the change is a plain path below the state folder: no folder above it, no empty or dotted part, and no part that is
 * a git folder. The git folder is compared in lower case, because a disk that ignores case gives `.GIT` the same folder as `.git`.
 */
export const isPlainPath = (path: string): boolean => {
  const parts = path.split('/');
  return (
    path !== '' && !path.includes('\0') &&
    !isAbsolute(path) &&
    normalize(path) === path &&
    parts.every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== GIT_ENTRY)
  );
};

const readyHint = (command: CommandText, action = ''): string =>
  `${action}${stateSaveWords.checkFiles} before you commit. ` +
  `Then run "${commandText(command)}" again.`;

const readyReadFailure = (error: CliError, paths: readonly string[], command: CommandText): CliResult<never> =>
  failure(error.message, readyHint(command, paths.length === 0 ? '' : `Check these paths: ${shownPaths(paths)}. `));

/** A read of NUL-terminated Git output. Empty output means that the read found no entries. */
const readyRecords = (result: CliResult<RunOutput>, what: string): CliResult<readonly string[]> => {
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  const { exitCode, stdout } = result.value;
  if (exitCode !== 0) return failure(`${what}: git exited with ${exitCode}`);
  if (stdout === '') return ok([]);
  const records = stdout.split('\0');
  return records.pop() === '' ? ok(records) : failure(`${what}: git did not end its answer with NUL`);
};

const treeForReady = async (run: GitRun, head: string | null, paths: readonly string[]): Promise<CliResult<ReadonlyMap<string, TreeEntry>>> => {
  const entries = new Map<string, TreeEntry>();
  if (head === null || paths.length === 0) return ok(entries);
  const records = readyRecords(await run(['--literal-pathspecs', 'ls-tree', '-r', '-z', '-l', head, '--', ...paths]), 'cannot read the state tree');
  if (!records.ok) return records;
  for (const record of records.value) {
    const entry = treeEntryOf(record);
    if (entry === null || !isPlainPath(entry.path) || entries.has(entry.path) || !paths.some((path) => pathWithin(entry.path, path))) {
      return failure('cannot read the state tree: git printed an unexpected entry');
    }
    entries.set(entry.path, entry);
  }
  return ok(entries);
};

/** One path of `git ls-files -v`. */
interface TrackedPath {
  readonly tag: string;
  readonly path: string;
}

/** The tag of a path that only the last commit has, or of a path in conflict. */
const NOT_IN_INDEX = 'M';

/** Each path of the index and of the last commit that is one of `roots` or below one, when letter case is ignored. */
const trackedInAnyCase = async (run: GitRun, head: string | null, roots: readonly string[]): Promise<CliResult<readonly TrackedPath[]>> => {
  if (roots.length === 0) return ok([]);
  const words = ['--no-literal-pathspecs', 'ls-files', '-v', '-z', ...(head === null ? [] : [`--with-tree=${head}`]), '--'];
  const what = 'cannot read the names of the state files';
  const records = readyRecords(await run([...words, ...roots.map((root) => `:(icase,literal)${root}`)]), what);
  if (!records.ok) return records;
  const found: TrackedPath[] = [];
  for (const record of records.value) {
    const [, tag, path] = /^([A-Za-z]) ([\s\S]+)$/.exec(record) ?? [];
    if (tag === undefined || path === undefined) return failure(`${what}: git printed an unexpected entry`);
    found.push({ tag, path });
  }
  return ok(found);
};

/** Refuse a path that Git tracks under another letter case. The remedy is for the first path; the next run names the next one. */
const requireExactNames = (tracked: readonly TrackedPath[], roots: readonly string[], command: CommandText): CliResult<void> => {
  const others = tracked.filter(({ path }) => !roots.some((root) => pathWithin(path, root)));
  const [first] = others;
  if (first === undefined) return ok(undefined);
  const expectedOf = (path: string): string => {
    const root = roots.find((name) => pathWithin(path.toLowerCase(), name.toLowerCase())) ?? '';
    return `${root}${path.slice(root.length)}`;
  };
  const expected = expectedOf(first.path);
  const inIndex = (name: string): boolean => tracked.some(({ tag, path }) => path === name && tag !== NOT_IN_INDEX);
  const [from, to] = [shellWord(first.path), shellWord(expected)];
  const step = !inIndex(first.path) ? '' : ` with "git -C ${dirs.state} ${inIndex(expected) ? `rm -q --cached -- ${from}` : `mv -- ${from} ${to}`}"`;
  const unfinished = inIndex(first.path) || inIndex(expected) ? '' : `Finish the open change of ${first.path} first. `;
  const names = [...new Set(others.map(({ path }) => `${path} (expected: ${expectedOf(path)})`))];
  return failure(`Git tracks files of ${dirs.state} under another letter case: ${shownPaths(names)}`,
    readyHint(command, `${unfinished}Use the name ${expected} in Git${step}, and commit it. `));
};

/** Refuse a path with an index mark that hides its edits. A lower-case tag is `assume-unchanged`; the letter S is `skip-worktree`. */
const requireNoIndexMarks = (tracked: readonly TrackedPath[], command: CommandText): CliResult<void> => {
  const assumed = tracked.filter(({ tag }) => tag !== tag.toUpperCase());
  const skipped = tracked.filter(({ tag }) => tag.toUpperCase() === 'S');
  const marked = [...new Set([...assumed, ...skipped].map(({ path }) => path))];
  if (marked.length === 0) return ok(undefined);
  const steps = ([['--no-assume-unchanged', assumed], ['--no-skip-worktree', skipped]] as const).flatMap(([option, entries]) => {
    const paths = entries.slice(0, MAX_SHOWN_PATHS).map(({ path }) => shellWord(path));
    return paths.length === 0 ? [] : [`"git -C ${dirs.state} update-index ${option} ${paths.join(' ')}"`];
  });
  return failure(`an index mark in ${dirs.state} hides the edits of these files: ${shownPaths(marked)}`,
    readyHint(command, `Remove the mark with ${steps.join(', then ')}. `));
};

export type StateEntries = ReadonlyMap<string, IndexEntry | null>;

export const sameEntry = (a?: IndexEntry | null, b?: IndexEntry | null): boolean =>
  a?.mode === b?.mode && a?.id === b?.id;

const saveGit = (deps: Deps, dir: string, options: Pick<StateGitOptions, 'indexFile' | 'input'> = {}): GitRun =>
  stateGit(deps, dir, { ...options, timeoutMs: STATE_SAVE_TIMEOUT_MS });

const objectFrom = async (run: GitRun, words: readonly string[], what: string): Promise<CliResult<string>> => {
  const result = await run(words);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const id = result.value.stdout.trim();
  return isObjectId(id) ? ok(id) : failure(`cannot ${what}: git printed an invalid object id`);
};

export const stateBlobId = (deps: Deps, dir: string, input: string, store: boolean): Promise<CliResult<string>> =>
  objectFrom(saveGit(deps, dir, { input }), ['hash-object', ...(store ? ['-w'] : []), '--stdin'],
    store ? 'store the state text' : 'get the id of the state text');

/** Hash a plain work tree file without decoding it or applying a Git filter. */
export const stateFileBlobId = (deps: Deps, dir: string, path: string): Promise<CliResult<string>> =>
  objectFrom(saveGit(deps, dir), ['hash-object', '--no-filters', '--', path], 'get the id of the state file');

/** Hash plain work tree files without decoding them or applying Git filters. */
export const stateFileBlobIds = async (deps: Deps, dir: string, paths: readonly string[]): Promise<CliResult<ReadonlyMap<string, string>>> => {
  if (paths.length === 0) return ok(new Map());
  if (paths.some((path) => path.includes('\n'))) return failure('A state path contains a line feed.');
  const what = 'get the ids of the state files';
  const result = await saveGit(deps, dir, { input: `${paths.join('\n')}\n` })(['hash-object', '--no-filters', '--stdin-paths']);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const ids = result.value.stdout.replace(/\n$/, '').split('\n');
  if (ids.length !== paths.length) return failure(`cannot ${what}: Git printed an unexpected number of object ids`);
  const entries = new Map<string, string>();
  for (const [index, path] of paths.entries()) {
    const id = ids[index];
    if (id === undefined || !isObjectId(id)) return failure(`cannot ${what}: Git printed an invalid object id`);
    entries.set(path, id);
  }
  return ok(entries);
};

/** A row that removes a path has zeros as long as the ids of the repo. `knownId` gives that length; with no commit there is no path to remove. */
export const changeStateIndex = async (
  deps: Deps, dir: string, entries: StateEntries, knownId: string | null, indexFile?: string,
): Promise<CliResult<'changed' | 'locked'>> => {
  if (entries.size === 0) return ok('changed');
  const row = (path: string, entry: IndexEntry | null) => `${entry?.mode ?? '0'} ${entry?.id ?? '0'.repeat(knownId?.length ?? 0)}\t${path}\0`;
  const rows = [...entries];
  const input = [...rows.filter(([, entry]) => entry === null), ...rows.filter(([, entry]) => entry !== null)]
    .map(([path, entry]) => row(path, entry)).join('');
  const result = await saveGit(deps, dir, { input, ...(indexFile === undefined ? {} : { indexFile }) })(['update-index', '-z', '--index-info']);
  if (!result.ok) return failure(`cannot change the state index: ${result.error.message}`);
  if (result.value.exitCode === 0) return ok('changed');
  if (lockFileIn(result.value.stderr)?.endsWith('index.lock')) return ok('locked');
  return exitFailure('change the state index', result.value.exitCode, result.value.stderr);
};

export const stateEntriesForCommit = (deps: Deps, dir: string, head: string | null, paths: readonly string[]) =>
  treeForReady(saveGit(deps, dir), head, paths);

/** Read both ends of any file and folder overlap so an index change can keep other staged entries. */
export const readStateIndex = async (deps: Deps, dir: string, paths: readonly string[]): Promise<CliResult<StateEntries>> => {
  const roots = [...new Set(paths.map((path) => path.split('/')[0] ?? path))];
  if (roots.length === 0) return ok(new Map());
  const records = readyRecords(await saveGit(deps, dir)(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...roots]),
    'cannot read the state index');
  if (!records.ok) return records;
  const entries = new Map<string, IndexEntry>();
  for (const record of records.value) {
    const [, mode, id, stage, path] = INDEX_ENTRY.exec(record) ?? [];
    if (path === undefined || mode === undefined || id === undefined || !roots.some((root) => pathWithin(path, root))) {
      return failure('git printed an unexpected state index entry');
    }
    if (!paths.some((target) => pathWithin(target, path) || pathWithin(path, target))) continue;
    if (stage !== '0' || entries.has(path)) return failure(`the state index has a conflict at ${shownPaths([path])}`);
    entries.set(path, { mode, id });
  }
  return ok(entries);
};

/** Git names a lock file in its first fatal line. General advice comes after it. */
export const advanceStateHead = async (deps: Deps, dir: string, next: string, old: string | null, message: string): Promise<CliResult<void>> => {
  const what = 'cannot advance the state commit';
  const result = await saveGit(deps, dir)(['update-ref', '-m', message, HEAD_REV, next, old ?? '']);
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode === 0) return ok(undefined);
  const fatal = result.value.stderr.split('\n').find((line) => line.startsWith('fatal:'));
  return failure(`${what}: git exited with ${result.value.exitCode}${fatal === undefined ? '' : ` (${fatal})`}`);
};

export const lockFileIn = (text: string): string | null => /Unable to create '([^\n]+\.lock)': File exists/.exec(text)?.[1] ?? null;

const RAW_TREE_PAIR = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMDT]$/;

const verifyStateCommit = async (
  run: GitRun, head: string | null, commit: string, oldEntries: ReadonlyMap<string, TreeEntry>, entries: StateEntries,
): Promise<CliResult<void>> => {
  const trees = head === null ? ['--root', '--no-commit-id', commit] : [head, commit];
  const records = readyRecords(await run(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', ...trees]),
    'cannot read the new state commit');
  if (!records.ok) return records;
  const seen = new Set<string>();
  const unexpected = () => failure('the new state commit does not match the checked paths, modes and ids');
  for (let at = 0; at < records.value.length; at += 2) {
    const [, beforeMode, afterMode, beforeId, afterId] = RAW_TREE_PAIR.exec(records.value[at] ?? '') ?? [];
    const path = records.value[at + 1];
    if (path === undefined || !entries.has(path) || seen.has(path) || beforeMode === undefined || afterMode === undefined ||
        beforeId === undefined || afterId === undefined || !isObjectId(beforeId) || !isObjectId(afterId)) return unexpected();
    const matches = (entry: IndexEntry | null | undefined, mode: string, id: string) =>
      entry == null ? mode === '000000' && /^0+$/.test(id) : entry.mode === mode && entry.id === id;
    if (!matches(oldEntries.get(path), beforeMode, beforeId) || !matches(entries.get(path), afterMode, afterId)) return unexpected();
    seen.add(path);
  }
  return seen.size === entries.size ? ok(undefined) : unexpected();
};

/** Build and verify the commit without changing HEAD or the real index. The caller supplies an empty private index path. */
export const buildStateCommit = async (
  deps: Deps, dir: string, ready: StateRepoReady, entries: StateEntries, message: string, indexFile: string,
  check: () => Promise<CliResult<void>>,
): Promise<CliResult<string>> => {
  const { head, oldEntries } = ready;
  const parent = head === null ? [] : ['-p', head];
  const privateRun = saveGit(deps, dir, { indexFile });
  const read = await gitStepWith(privateRun, ['read-tree', '--no-sparse-checkout', head ?? '--empty'], 'start the private state index');
  if (!read.ok) return read;
  const held = await check();
  if (!held.ok) return held;
  const changed = await changeStateIndex(deps, dir, entries, head, indexFile);
  if (!changed.ok) return changed;
  if (changed.value === 'locked') return failure('the private state index is locked');
  const stillHeld = await check();
  if (!stillHeld.ok) return stillHeld;
  const tree = await objectFrom(privateRun, ['write-tree'], 'build the state tree');
  if (!tree.ok) return tree;
  const run = saveGit(deps, dir);
  const commit = await objectFrom(run, [...NO_SIGNING, 'commit-tree', tree.value, ...parent, '-m', message], 'build the state commit');
  if (!commit.ok) return commit;
  const verified = await verifyStateCommit(run, head, commit.value, oldEntries, entries);
  return verified.ok ? commit : verified;
};

const moveIndexPaths = async (run: GitRun, moves: readonly StateFolderMove[]): Promise<CliResult<readonly string[]>> => {
  if (moves.length === 0) return ok([]);
  const words = ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...moves.map(({ from }) => from)];
  const records = readyRecords(await run(words), 'cannot read the index of the moved folders');
  if (!records.ok) return records;
  const paths = new Set<string>();
  for (const record of records.value) {
    const [, , , stage, path] = INDEX_ENTRY.exec(record) ?? [];
    if (path === undefined || stage === undefined || !'0123'.includes(stage) || !isPlainPath(path) ||
        !moves.some(({ from }) => pathWithin(path, from))) {
      return failure('cannot read the index of the moved folders: git printed an unexpected entry');
    }
    paths.add(path);
  }
  return ok([...paths]);
};

const addMoveNames = (paths: Set<string>, entries: Iterable<string>, moves: readonly StateFolderMove[]): void => {
  for (const path of entries) {
    paths.add(path);
    for (const { from, to } of moves) if (pathWithin(path, from)) paths.add(`${to}${path.slice(from.length)}`);
  }
};

export const requireNoStateFilters = async (
  deps: Deps, dir: string, paths: ReadonlySet<string>, command: CommandText,
): Promise<CliResult<void>> => {
  if (paths.size === 0) return ok(undefined);
  const run = stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS, input: [...paths].map((path) => `${path}\0`).join('') });
  const what = 'cannot read the filter attributes of the state files';
  const records = readyRecords(await run(['check-attr', '-z', '--stdin', 'filter']), what);
  if (!records.ok) return failure(records.error.message);
  const seen = new Set<string>();
  const filtered: string[] = [];
  for (let at = 0; at < records.value.length; at += 3) {
    const [path, attr, value] = records.value.slice(at, at + 3);
    if (path === undefined || value === undefined || attr !== 'filter' || !paths.has(path) || seen.has(path)) {
      return failure(`${what}: git printed an unexpected answer`);
    }
    seen.add(path);
    if (value !== 'unspecified' && value !== 'unset') filtered.push(`${path} (filter: ${JSON.stringify(value)})`);
  }
  if (seen.size !== paths.size) return failure(`${what}: git did not answer for each path`);
  return filtered.length === 0 ? ok(undefined) : safetyRefusal(
    `state files have a git filter: ${shownPaths(filtered)}`,
    readyHint(command, 'Remove the filter attribute from these paths first. '),
  );
};

const unfinishedChange = (paths: readonly string[], command: CommandText): CliResult<never> => {
  const named = paths.length === 0 ? '' : ` for these paths: ${shownPaths(paths)}`;
  return failure(`${dirs.state} ${stateSaveWords.unfinishedMerge}${named}`, readyHint(command, stateSaveWords.finishMerge));
};

const stagedChanges = (status: readonly StatusEntry[]): readonly StatusEntry[] =>
  status.filter((entry) => ![' ', '?', '!'].includes(entry.index));

const inConflict = ({ index, tree }: StatusEntry): boolean => index === 'U' || tree === 'U' ||
  (index === tree && (index === 'A' || index === 'D'));

const readReadyState = async (
  deps: Deps, dir: string, touched: readonly string[], command: CommandText, moves: readonly StateFolderMove[],
  strict: boolean, otherPaths: readonly string[] = [], repair = false,
): Promise<CliResult<{ readonly checked: StateRepoReady; readonly status: readonly StatusEntry[] }>> => {
  const direct = [...new Set([...touched, ...moves.flatMap(({ from, to }) => [from, to])])];
  const all = [...new Set([...direct, ...otherPaths])];
  const unreadable = (error: CliError) => readyReadFailure(error, all, command);
  if (!all.every(isPlainPath)) return failure('cannot check the state files: a path is not relative to the state folder');
  const head = await stateHeadOf(deps, dir);
  if (!head.ok) return unreadable(head.error);
  const safe = await requireStateConfigSafe(deps, dir, command, strict);
  if (!safe.ok) return safe;
  const run = stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS });
  const [oldEntries, indexPaths, tracked] = await Promise.all([
    treeForReady(run, head.value, direct), moveIndexPaths(run, moves), trackedInAnyCase(run, head.value, direct),
  ]);
  if (!oldEntries.ok) return unreadable(oldEntries.error);
  if (!indexPaths.ok) return unreadable(indexPaths.error);
  if (!tracked.ok) return unreadable(tracked.error);
  const paths = new Set(direct);
  addMoveNames(paths, oldEntries.value.keys(), moves);
  const filterPaths = new Set([...paths, ...otherPaths]);
  addMoveNames(filterPaths, indexPaths.value, moves);
  const filters = await requireNoStateFilters(deps, dir, filterPaths, command);
  if (!filters.ok) return filters.error.kind === 'safety' ? filters : readyReadFailure(filters.error, [...filterPaths], command);
  const pending = await run(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (!pending.ok) return unreadable(pending.error);
  if (pending.value.exitCode === 0) return unfinishedChange(all, command);
  if (pending.value.exitCode !== GIT_NOT_FOUND_EXIT) {
    return unreadable({ kind: 'failure', message: `${stateSaveWords.unreadableMerge} of ${dirs.state}: git exited with ${pending.value.exitCode}` });
  }
  const named = requireExactNames(tracked.value, direct, command);
  if (!named.ok) return named;
  const unmarked = requireNoIndexMarks(tracked.value, command);
  if (!unmarked.ok) return unmarked;
  const status = await (repair ? stateRepairStatusOf(deps, dir) : stateStatusOf(deps, dir, strict ? ['--no-renames'] : []));
  if (!status.ok) return unreadable(status.error);
  const conflicts = status.value.filter((entry) => inConflict(entry) && (repair || all.some((path) => pathWithin(entry.path, path))));
  if (conflicts.length > 0) return unfinishedChange(conflicts.map(({ path }) => path), command);
  return ok({ checked: { head: head.value, paths: [...paths], oldEntries: oldEntries.value }, status: status.value });
};

/** Check the paths of a state save. The Git guard can permit staged and work tree changes, but not a filter or an unfinished Git operation. */
export const requireStateRepoReady = async (
  deps: Deps,
  stateDir: string,
  touched: readonly string[],
  changing: string,
  command: CommandText,
  { folderMoves = [], allowDirty = [], allowStaged, dirtyHint }: StateReadyOptions = {},
): Promise<CliResult<StateRepoReady>> => {
  const repair = allowStaged !== undefined;
  const ready = await readReadyState(deps, stateDir, touched, command, folderMoves, repair, [], repair);
  if (!ready.ok) return ready;
  const { checked, status } = ready.value;
  const staged = stagedChanges(status).filter(({ path }) => !allowStaged?.includes(path));
  const changed = status.filter(({ path }) => checked.paths.some((root) => pathWithin(path, root)) && !allowDirty.includes(path));
  if (staged.length + changed.length === 0 || !(await guardOn(deps, guardIds.gitSafety))) return ok(checked);
  const [entries, what] = staged.length > 0 ? [staged, 'staged changes'] : [changed, `changes in files that ${changing} changes`];
  const message = `${dirs.state} has ${what}: ${shownPaths(entries.map(({ path }) => path))}`;
  return failure(message, dirtyHint?.(entries, message) ?? readyHint(command));
};

const noIdentity = (command: CommandText): CliResult<never> =>
  failure('git has no user.name and user.email', `Set both with "git config --global", then run "${commandText(command)}" again.`);

/**
 * Refuse before a command writes files of the state repo and commits them: the state folder must be a git repo, git must
 * have an identity, and the commit must not take a change of the owner (`requireStateRepoReady`). `changing` names the
 * change ("the upgrade"), and `command` is the command that the person runs again.
 */
export const requireStateRepoCommit = async (
  deps: Deps,
  stateDir: string,
  touched: readonly string[],
  changing: string,
  command: CommandText,
  options?: StateReadyOptions,
): Promise<CliResult<StateRepoReady>> => {
  const repo = await deps.fs.stat(join(stateDir, GIT_ENTRY));
  if (!repo.ok) return repo;
  if (repo.value === null) return failure(`${dirs.state} is not a git repository`, `Run "${commandText(commands.doctor)}".`);
  const accepted = await requireGitAccepts(deps, stateDir, command);
  if (!accepted.ok) return accepted;
  if (!(await hasStateIdentity(deps, stateDir))) return noIdentity(command);
  return requireStateRepoReady(deps, stateDir, touched, changing, command, options);
};

/** A repair that the command makes on its own must not take an owner's edit, even with the Git guard off. */
export const requireCleanStatePath = async (
  deps: Deps, dir: string, path: string, command: CommandText, otherPaths: readonly string[] = [],
): Promise<CliResult<StateRepoReady>> => {
  const keep = `Keep the state folder. Check Git with "${commandText(commands.doctor)}".`;
  const repo = await deps.fs.lstat(join(dir, GIT_ENTRY));
  if (!repo.ok) return repo;
  if (repo.value === null) return failure(`${dirs.state} is not a git repository`, keep);
  if (repo.value !== 'dir') return safetyRefusal(`${dirs.state}/${GIT_ENTRY} is not a plain folder`, keep);
  const accepted = await requireGitAccepts(deps, dir, command);
  if (!accepted.ok) return accepted;
  if (!(await isStateWorkTreeRoot(deps, dir))) return failure(`${dirs.state} is not the top of a usable git work tree`, keep);
  const ready = await readReadyState(deps, dir, [path], command, [], true, otherPaths);
  if (!ready.ok) return ready;
  const { checked, status } = ready.value;
  if (status.some((entry) => entry.path === path)) {
    return failure(`${dirs.state}/${path} has uncommitted changes`, readyHint(command));
  }
  const staged = stagedChanges(status);
  if (staged.length > 0) {
    return failure(`${dirs.state} has ${staged.length} other staged ${staged.length === 1 ? 'change' : 'changes'}: ${shownPaths(staged.map(({ path }) => path))}`,
      readyHint(command));
  }
  return await hasStateIdentity(deps, dir) ? ok(checked) : noIdentity(command);
};

const statusEntriesOf = (result: CliResult<RunOutput>, dir: string): CliResult<readonly StatusEntry[]> => {
  const what = `cannot read the changes of ${dir}`;
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return failure(`${what}: git exited with ${result.value.exitCode}`);
  return ok(parseStatus(result.value.stdout));
};

const STATUS_WORDS = ['status', '--porcelain', '-z', '--untracked-files=all'] as const;

/**
 * The changes in the index and in the work tree of the repo at `dir`. Every untracked file has its own entry. `gitDir` is the git
 * folder that the repo of `dir` has; see `gitIn`.
 */
export const statusOf = async (deps: Deps, dir: string, gitDir: string): Promise<CliResult<readonly StatusEntry[]>> =>
  statusEntriesOf(await gitAt(deps, dir, { gitDir })(STATUS_WORDS), dir);

/**
 * The changes in the index and in the work tree of the state repo at `dir`, as `statusOf`. A staged submodule pointer shows, because
 * a commit takes the whole index. The work tree of a submodule is not read, so git starts no program in it.
 */
export const stateStatusOf = async (
  deps: Deps, dir: string, extra: readonly string[] = [],
): Promise<CliResult<readonly StatusEntry[]>> =>
  statusEntriesOf(
    await stateGit(deps, dir)([...STATUS_WORDS, '--ignore-submodules=dirty', ...extra]),
    dir,
  );

/** Read both names of a rename, without refreshing the index on disk. */
export const stateRepairStatusOf = async (deps: Deps, dir: string): Promise<CliResult<readonly StatusEntry[]>> =>
  statusEntriesOf(await stateGit(deps, dir)(['--no-optional-locks', ...STATUS_WORDS, '--no-renames', '--ignore-submodules=dirty']), dir);

/**
 * The value of one local setting of the state folder as git reads it, or null when it is not set. This read leaves the hooks as they
 * are set: with the hooks forced off, the value of `core.hooksPath` would always be `/dev/null`. The key is a name of the code.
 * The scope `local` reads only the config file of the state folder, so a value of the global or system config does not show.
 */
export const stateConfigValue = async (
  deps: Deps,
  dir: string,
  key: string,
  scope: 'effective' | 'local' = 'effective',
): Promise<CliResult<string | null>> => {
  const what = `read ${key} of ${dir}`;
  const words = scope === 'local' ? ['config', '--local', key] : ['config', key];
  const result = await stateGit(deps, dir, { mode: 'read-config' })(words);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode === 1) return ok(null);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  return ok(result.value.stdout.replace(/\n$/, ''));
};

/** Set one setting in the local git config of the state folder. The separator keeps a value that starts with a dash from acting as an option. */
export const setStateConfig = (deps: Deps, dir: string, key: string, value: string): Promise<CliResult<void>> =>
  stateStep(deps, dir, ['config', '--', key, value], `set ${key}`);

/** The exit code of `git config --unset` for a setting that is not in the file. */
const CONFIG_KEY_ABSENT = 5;

/** Remove one setting from the local git config of the state folder. A setting that is not there is as wanted already. */
export const unsetStateConfig = async (deps: Deps, dir: string, key: string): Promise<CliResult<void>> => {
  const what = `remove ${key}`;
  const result = await stateGit(deps, dir)(['config', '--unset', key]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode === 0 || result.value.exitCode === CONFIG_KEY_ABSENT) return ok(undefined);
  return exitFailure(what, result.value.exitCode, result.value.stderr);
};

/** The absolute path of the git folder of the state repo at `dir`. An answer also means that Git accepts the folder (`requireGitAccepts`). */
export const absoluteGitDirOf = async (deps: Deps, dir: string): Promise<CliResult<string>> => {
  const asked = await askGitDir(deps, dir, '--absolute-git-dir');
  if (!asked.ok || isAbsolute(asked.value)) return asked;
  return failure(`cannot read the git folder of ${dir}: git printed a path that is not absolute`);
};

/** One entry of the index: the mode and the id of the file. */
export interface IndexEntry {
  readonly mode: string;
  readonly id: string;
}

/** `<mode> <id> <stage>TAB<path>`: the line of `git ls-files --stage -z`. */
const INDEX_ENTRY = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t([\s\S]+)$/;

/**
 * The entry that the index of the state repo at `dir` has at `path`, or null when the index has none. The index is the one that git
 * gives the program through `GIT_INDEX_FILE`, so a program that git starts for a commit reads the index of that commit. A path with
 * two entries (a conflict), or an entry that is not at stage 0, is a failure. The read changes nothing.
 */
export const stateIndexEntryAt = async (
  deps: Deps, dir: string, path: string, indexFile?: string,
): Promise<CliResult<IndexEntry | null>> => {
  const what = `read ${path} in the index of ${dir}`;
  const result = await stateGit(deps, dir, indexFile === undefined ? {} : { indexFile })(['ls-files', '--stage', '-z', '--', path]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const records = result.value.stdout.split('\0').filter((record) => record !== '');
  if (records.length === 0) return ok(null);
  const [mode, id, stage, entryPath] = INDEX_ENTRY.exec(records[0] ?? '')?.slice(1) ?? [];
  if (records.length !== 1 || mode === undefined || id === undefined || stage !== '0' || entryPath !== path) {
    return failure(`cannot ${what}: git printed an entry that ${program} can not read`);
  }
  return ok({ mode, id });
};

/** The longest wait for a fetch: it reads the network. */
const FETCH_TIMEOUT_MS = 60_000;

/** The glob of a refspec: every branch below a prefix. */
const ALL_BELOW = '*';

/**
 * Fetch the branches under `<prefix>/` of one remote into `refs/remotes/<remote>/<prefix>/`, in one call. A branch that the remote
 * no longer has is dropped from the local copies (`--prune`, limited to this prefix), so after a fetch that worked, a local copy
 * is the state of the remote now: it is never an older answer. A failed fetch leaves the copies as they were, and the caller must
 * not use them. Each branch of `also` is fetched by its name in the same call, so one fetch updates every copy that a check reads.
 * No tag is fetched. The remote, the prefix and the names must be branch names, so no word acts as an option.
 */
export const fetchBranches = async (
  deps: Deps,
  dir: string,
  remote: string,
  prefix: string,
  also: readonly string[] = [],
): Promise<CliResult<void>> => {
  if (!isBranchName(remote) || !isBranchName(prefix) || !also.every(isBranchName)) {
    return failure('cannot fetch: the remote, the branch prefix and the branches must be names');
  }
  const what = `fetch ${remote}`;
  const refspecs = [
    `+refs/heads/${prefix}/${ALL_BELOW}:refs/remotes/${remote}/${prefix}/${ALL_BELOW}`,
    ...also.map((branch) => `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`),
  ];
  const result = await gitAt(deps, dir, { timeoutMs: FETCH_TIMEOUT_MS })(['fetch', '--prune', '--no-tags', remote, ...refspecs]);
  if (!result.ok && result.error.message.endsWith(`: ${TIME_LIMIT_SIGNAL}`)) {
    return failure(`cannot ${what}: git took longer than ${FETCH_TIMEOUT_MS / 1000} seconds`);
  }
  if (!result.ok) return failure(`cannot ${what}: ${withoutUserinfo(result.error.message)}`);
  return result.value.exitCode === 0 ? ok(undefined) : exitFailure(what, result.value.exitCode, result.value.stderr);
};

/**
 * The commit id that the branch of a remote has in the local copies (`refs/remotes/<remote>/<branch>`), or null when there is no
 * such copy. The caller fetches first (`fetchBranches`), because a copy that no fetch updated is an old answer.
 */
export const remoteBranchHeadOf = async (
  deps: Deps,
  dir: string,
  remote: string,
  branch: string,
): Promise<CliResult<string | null>> => {
  if (!isBranchName(remote) || !isBranchName(branch)) return failure('cannot look for a remote branch: the names must be branch names');
  const what = `look for the branch ${branch} of ${remote}`;
  const result = await gitAt(deps, dir)(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode === 1) return ok(null);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const id = result.value.stdout.trim();
  return OBJECT_ID.test(id) ? ok(id) : failure(`cannot ${what}: git printed text that is not a commit id`);
};

/**
 * True when the commit `ancestor` is the commit `descendant` or lies below it. Git counts the commits that `ancestor` holds and
 * `descendant` lacks: a count of 0 means that every commit of `ancestor` is on `descendant`. A bad exit code and text that is no
 * count are failures, so an error is never read as either answer. Both words must be commit ids.
 */
export const isAncestor = async (deps: Deps, dir: string, ancestor: string, descendant: string): Promise<CliResult<boolean>> => {
  if (!OBJECT_ID.test(ancestor) || !OBJECT_ID.test(descendant)) return failure('cannot compare commits: a commit id is not valid');
  const what = 'compare two commits';
  const result = await gitAt(deps, dir)(['rev-list', '--count', `${descendant}..${ancestor}`]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const count = result.value.stdout.trim();
  return /^\d+$/.test(count) ? ok(count === '0') : failure(`cannot ${what}: git printed text that is not a count`);
};

/**
 * The count of entries in the stash of the repo of `dir`. Every work tree of one repo shares one stash. A failure is never a count:
 * the caller must not read "no stash" from an error.
 */
export const stashCountOf = async (deps: Deps, dir: string): Promise<CliResult<number>> => {
  const what = `read the stash of ${dir}`;
  const result = await gitAt(deps, dir)(['stash', 'list', '--format=%gd']);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  return ok(result.value.stdout.split('\n').filter((line) => line !== '').length);
};

/**
 * Remove the work copy `folder` of the repo of `clone` with the plain git command: it never uses force, so git refuses a work copy
 * that holds a changed file or an untracked file. Git deletes the files that it ignores. The branch of the work copy stays.
 */
export const removeWorkTree = async (deps: Deps, clone: string, folder: string): Promise<CliResult<void>> => {
  if (!isAbsolute(folder)) return failure('cannot remove the work copy: the folder is not an absolute path');
  const what = `remove the work copy ${folder}`;
  const result = await gitAt(deps, clone, { timeoutMs: WORKTREE_TIMEOUT_MS })(['worktree', 'remove', '--', folder]);
  if (!result.ok && result.error.message.endsWith(`: ${TIME_LIMIT_SIGNAL}`)) {
    return failure(`cannot ${what}: git took longer than ${WORKTREE_TIMEOUT_MS / 1000} seconds`);
  }
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  return result.value.exitCode === 0 ? ok(undefined) : exitFailure(what, result.value.exitCode, result.value.stderr);
};

/** The command line, for a remedy text, that unlocks the work copy `folder` of the repo of `clone`. */
export const unlockWorkTreeLine = (clone: string, folder: string): string =>
  `git -C ${shellWord(clone)} worktree unlock ${shellWord(folder)}`;

/**
 * The command line, for a remedy text, that removes the work copy `folder` of the repo of `clone` with force. Git needs force for
 * a work copy that holds submodules.
 */
export const forceRemoveWorkTreeLine = (clone: string, folder: string): string =>
  `git -C ${shellWord(clone)} worktree remove --force ${shellWord(folder)}`;

/** The paths that git ignores in a work tree, and whether git named more paths than the list holds. */
export interface IgnoredList {
  /** At most `maxCount` paths, relative to the top folder, as git prints them: a folder that git ignores whole has a trailing slash. */
  readonly paths: readonly string[];
  /** True when git names more paths than the list holds. Output that is larger than the program reads counts the same way. */
  readonly reachedCap: boolean;
}

/**
 * The files that git ignores in the work tree at `dir` (`git status --ignored`): the files that the removal of a work copy deletes
 * and that no commit holds. A folder that is ignored whole is one entry. `gitDir` is the git folder that the repo of `dir` has; see
 * `gitIn`.
 */
export const ignoredFilesOf = async (deps: Deps, dir: string, maxCount: number, gitDir?: string): Promise<CliResult<IgnoredList>> => {
  const what = `read the ignored files of ${dir}`;
  const result = await gitAt(deps, dir, { gitDir })(['status', '--porcelain', '-z', '--ignored']);
  if (!result.ok) {
    return result.error.message.endsWith(OUTPUT_TOO_LARGE) ? ok({ paths: [], reachedCap: true }) : failure(`cannot ${what}: ${result.error.message}`);
  }
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const ignored = parseStatus(result.value.stdout).filter((entry) => entry.index === '!' && entry.tree === '!');
  return ok({ paths: ignored.slice(0, maxCount).map((entry) => entry.path), reachedCap: ignored.length > maxCount });
};
