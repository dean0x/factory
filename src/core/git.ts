import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { failure, type CliError, type CliResult } from '../cli/errors.js';
import { isBranchName } from '../config/primitives.js';
import { commands, commandText, dirs, program, stateSaveWords, trackedFiles, type CommandText } from '../names.js';
import type { Deps, RunOptions, RunOutput } from './deps.js';
import { isWrittenInside, userClaudeFolderOf } from './paths.js';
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

/** `owner/name` of a GitHub remote URL, or null. Only the owner and the name are kept. */
export const parseGithubRepo = (url: string): string | null => {
  const match = GITHUB_URL.exec(url.trim());
  return match === null ? null : `${match[1]}/${match[2]}`;
};

/**
 * The setting that turns off the program that git runs to find the changed files. The value is empty on purpose. Before git 2.36,
 * `core.fsmonitor` is the path of a program, so the value `false` would make git run a program with that name; an empty value
 * names no program there. From git 2.36 an empty value reads as "off". So the file monitor is off on every version of git.
 */
const FILE_MONITOR_OFF = 'core.fsmonitor=';

export interface GitReadOptions {
  /** Turn off the file monitor without a change to repo discovery. */
  readonly fileMonitorOff?: boolean;
}

/**
 * The options of each read of a work copy: they turn off the file monitor only. Git can still start other programs that the
 * config of the repo names, for example a filter.
 */
export const COPY_READ: GitReadOptions = { fileMonitorOff: true };

/** The first words of a git command in the folder `dir`. */
const gitIn = (dir: string, { fileMonitorOff }: GitReadOptions): readonly string[] => [
  '-C', dir,
  ...(fileMonitorOff === true ? ['-c', FILE_MONITOR_OFF] : []),
];

type GitRun = (args: readonly string[]) => Promise<CliResult<RunOutput>>;

const gitAt = (
  deps: Deps, dir: string, { timeoutMs = GIT_TIMEOUT_MS, maxOutputBytes, input, ...read }: GitReadOptions & Pick<RunOptions, 'timeoutMs' | 'maxOutputBytes' | 'input'> = {},
): GitRun => (args) => deps.run('git', [...gitIn(dir, read), ...args], {
  timeoutMs, stateRepo: {}, ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }), ...(input === undefined ? {} : { input }),
});

/** Trimmed stdout of a git command, or null when it fails or git is absent. */
const gitOutputWith = async (run: GitRun, args: readonly string[]): Promise<string | null> => {
  const result = await run(args);
  return result.ok && result.value.exitCode === 0 ? result.value.stdout.trim() : null;
};

const gitOutput = (deps: Deps, dir: string, args: readonly string[]): Promise<string | null> =>
  gitOutputWith(gitAt(deps, dir), args);

/**
 * A setting as git reads it in the current folder. This read and the other reads of the current folder are about the repo of that
 * folder: a git hook names its own repo in variables of the environment, and `gitAt` leaves those out.
 */
export const currentConfigValue = (deps: Deps, key: string): Promise<string | null> =>
  gitOutput(deps, deps.cwd, ['config', key]);

/**
 * The first line of the message of git for a folder that no work tree holds: the plain form, the form that names the parent
 * folders, and the form at a mount point. The last form has a second line. Any other first line, also the line for a git file
 * that names no repo, is a failed read.
 */
const NO_REPO_LINE = /^fatal: not a git repository(?: \(or any (?:of the )?parent directories\): \.git| \(or any parent up to mount point .+\))?$/;

/** Keep a failed read distinct from a folder that git identifies as outside a work tree or below its top. */
export const workTreeRootOf = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<boolean>> => {
  const result = await gitAt(deps, dir, options)(['rev-parse', '--is-inside-work-tree', '--show-prefix']);
  if (!result.ok) return result;
  const { exitCode, stdout, stderr } = result.value;
  if (exitCode === 128 && NO_REPO_LINE.test(stderr.trim().split('\n')[0] ?? '')) return ok(false);
  const [inside, prefix] = stdout.split('\n');
  if (exitCode !== 0 || (inside !== 'true' && inside !== 'false')) return failure(`cannot check the git work tree of ${dir}`);
  return ok(inside === 'true' && (prefix ?? '') === '');
};

/** True when git identifies `dir` as the top folder of a work tree. */
export const isWorkTreeRoot = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<boolean> => {
  const root = await workTreeRootOf(deps, dir, options);
  return root.ok && root.value;
};

/** The shared Git folder as an absolute path, or null when there is no repo. */
export const commonDirOf = async (deps: Deps, dir: string): Promise<string | null> => {
  const common = await gitOutput(deps, dir, ['rev-parse', '--git-common-dir']);
  return common === null || common === '' ? null : resolve(dir, common);
};

export const currentCommonDir = (deps: Deps): Promise<string | null> => commonDirOf(deps, deps.cwd);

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
 * entries and follows no symbolic link. Only a folder with a `.git` entry can be a work tree, so git runs for those.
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
  const top = await gitOutput(deps, deps.cwd, ['rev-parse', '--show-toplevel']);
  return top === null || top === '' ? null : top;
};

/** The URL of the remote origin, or null when the repo has none. */
export const originUrlOf = (deps: Deps, dir: string): Promise<string | null> =>
  gitOutput(deps, dir, ['config', 'remote.origin.url']);

/** The exit code of a `git config` read when the config file does not hold the key. */
const CONFIG_VALUE_ABSENT = 1;

/**
 * The URL of the remote origin in the config of the repo whose git folder is `.git` in `dir`, or null when that repo has none. Git reads
 * no repo of a parent folder. A read that fails, that gives no text or that passes the time limit is an error. The limit stops every
 * process of the read.
 */
export const readOwnOrigin = async (deps: Deps, dir: string, timeoutMs: number): Promise<CliResult<string | null>> => {
  const result = await deps.run('git', ['-C', dir, `--git-dir=${GIT_ENTRY}`, 'config', '--local', '--includes', 'remote.origin.url'], {
    timeoutMs, stateRepo: {}, processGroup: true,
  });
  if (!result.ok) return result;
  const { exitCode, stdout } = result.value;
  if (exitCode === CONFIG_VALUE_ABSENT) return ok(null);
  const url = stdout.trim();
  return exitCode !== 0 || url === '' ? failure(`cannot read the origin of ${dir}`) : ok(url);
};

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

/** `cannot <what>: git exited with <code>` and the last line that git printed, cut short. */
const exitFailure = (what: string, exitCode: number, stderr: string): CliResult<never> => {
  const detail = (stderr.trim().split('\n').at(-1) ?? '').slice(0, MAX_STDERR_CHARS);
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
  if (!result.ok && result.error.message.endsWith(`: ${TIME_LIMIT_SIGNAL}`)) {
    return failure(
      `cannot clone ${url}: the clone took longer than ${CLONE_TIMEOUT_MS / 1000} seconds`,
      `An ssh clone can wait for a prompt that nobody sees. Load the key into an ssh agent, or sign in with "gh auth login", then run "${commandText(commands.init)}" again.`,
    );
  }
  if (!result.ok) return failure(`cannot clone ${url}: ${result.error.message}`);
  return result.value.exitCode === 0 ? ok(undefined) : exitFailure(`clone ${url}`, result.value.exitCode, result.value.stderr);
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
  gitStep(deps, dir, ['init', '-q'], 'create the state repository');

/** The setting that turns off the signing of a commit. */
const NO_SIGNING = ['-c', 'commit.gpgsign=false'] as const;

const commitWords = (message: string): readonly string[] => ['commit', '-q', '-m', message];

const STATE_REPO_WORDS = ['-c', 'core.bare=false', `--git-dir=${GIT_ENTRY}`, '--work-tree=.'] as const;

type StateGitOptions = NonNullable<RunOptions['stateRepo']> & Pick<RunOptions, 'input' | 'timeoutMs'>;

/** Run Git in the state repo of `dir`, without parent repo variables. */
const stateGit = (deps: Deps, dir: string, { indexFile, timeoutMs = GIT_TIMEOUT_MS, input }: StateGitOptions = {}): GitRun => {
  const stateRepo = indexFile === undefined ? {} : { indexFile };
  return (args) => deps.run('git', ['-C', dir, ...STATE_REPO_WORDS, ...args], { timeoutMs, stateRepo, ...(input === undefined ? {} : { input }) });
};

/** Ask Git for the folder of its repo, with no repo named in the call. */
const askGitDir = async (
  deps: Deps, dir: string, option: '--git-dir' | '--absolute-git-dir', timeoutMs = GIT_TIMEOUT_MS,
): Promise<CliResult<string>> => {
  const result = await gitAt(deps, dir, { timeoutMs })(['rev-parse', option]);
  if (result.ok && result.value.exitCode === 0) return ok(result.value.stdout.replace(/\n$/, ''));
  const fatal = result.ok ? result.value.stderr.split('\n').find((line) => line.startsWith('fatal:')) : undefined;
  const detail = result.ok ? fatal ?? `git exited with ${result.value.exitCode}` : result.error.message;
  return failure(`cannot read the git folder of ${dir}: ${detail.slice(0, MAX_STDERR_CHARS)}`);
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
 * name, so a path that the share list ignores can not enter the commit.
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
    [...NO_SIGNING, ...commitWords(input.message)],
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
  options?: GitReadOptions & Pick<RunOptions, 'maxOutputBytes'>,
): Promise<CliResult<TrackedList>> => {
  const result = await gitAt(deps, dir, options)(['ls-files', '-z']);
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

/** The most time that git gets to look for one name. The status line waits for the answer. */
const TRACKED_NAME_TIMEOUT_MS = 1_000;

/**
 * True when git says that it tracks no file with the name `path`, in any letter case. When git can not answer, the value is false.
 * `path` starts at `dir`, the top folder of the repo. The words of `path` are plain text for git, with no pattern.
 */
export const isUntracked = async (deps: Deps, dir: string, path: string): Promise<boolean> => {
  const result = await gitAt(deps, dir, { timeoutMs: TRACKED_NAME_TIMEOUT_MS })(
    ['--no-literal-pathspecs', 'ls-files', '-z', '--', `:(top,icase,literal)${path}`],
  );
  return result.ok && result.value.exitCode === 0 && result.value.stdout === '';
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
  entriesWith(gitAt(deps, dir), dir, path);

/** The name of the last commit, as git takes it. */
const HEAD_REV = 'HEAD';

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/** True when the text is a full commit id as git prints it: 40 to 64 lowercase hex digits. */
export const isObjectId = (text: string): boolean => OBJECT_ID.test(text);

const entriesWith = async (
  run: GitRun,
  dir: string,
  path: string,
): Promise<CliResult<readonly TreeEntry[]>> => {
  const what = `cannot read ${path} of the last commit of ${dir}`;
  const result = await run(['ls-tree', '-z', '-l', HEAD_REV, '--', path]);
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

/** As `headEntriesAt`, for the state repo at `dir`. */
export const stateEntriesAt = (deps: Deps, dir: string, path: string): Promise<CliResult<readonly TreeEntry[]>> =>
  entriesWith(stateGit(deps, dir), dir, path);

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

/** As `blobTextOf`, for the state repo at `dir`. */
export const stateBlobTextOf = (deps: Deps, dir: string, id: string): Promise<CliResult<string>> =>
  blobTextWith(stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS }), dir, id);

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

/** The exit code of `git rev-parse -q --verify` for a name that git does not find. */
const GIT_NOT_FOUND_EXIT = 1;

/** The commit that `name` names, or null when git finds no such name. `what` starts the text of a failed read. */
const commitNamedWith = async (run: GitRun, name: string, what: string): Promise<CliResult<string | null>> => {
  const result = await run(['rev-parse', '-q', '--verify', name]);
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode === 0) {
    const id = result.value.stdout.trim();
    return isObjectId(id) ? ok(id) : failure(`${what}: git did not print a full commit id`);
  }
  if (result.value.exitCode === GIT_NOT_FOUND_EXIT) return ok(null);
  return failure(`${what}: git exited with ${result.value.exitCode}`);
};

const headWith = (run: GitRun, dir: string): Promise<CliResult<string | null>> =>
  commitNamedWith(run, HEAD_REV, `cannot read the last commit of ${dir}`);

/** The commit that a name such as `ORIG_HEAD` gives in the repo of `dir`, or null when git finds no such name. A failed read is an error. */
export const commitNamedOf = (deps: Deps, dir: string, name: string, options?: GitReadOptions): Promise<CliResult<string | null>> =>
  commitNamedWith(gitAt(deps, dir, options), name, `cannot read ${name} of ${dir}`);

/** The commit that HEAD names, or null when the repo has no commit. A failed read is an error. */
export const headOf = (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<string | null>> =>
  headWith(gitAt(deps, dir, options), dir);

/** The prefix of the full name of a local branch. */
const BRANCH_REFS = 'refs/heads/';

/** The exit code of `git symbolic-ref --quiet` for a HEAD that names a commit and no branch. */
const DETACHED_EXIT = 1;

/**
 * The branch that HEAD names, or null when HEAD names a commit and no branch. A HEAD that git can not read is a failure, never a
 * null.
 */
export const headBranchOf = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<string | null>> => {
  const what = `read the branch of ${dir}`;
  const result = await gitAt(deps, dir, options)(['symbolic-ref', '--quiet', HEAD_REV]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode === DETACHED_EXIT) return ok(null);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const ref = result.value.stdout.trim();
  return ref.startsWith(BRANCH_REFS) ? ok(ref.slice(BRANCH_REFS.length)) : failure(`cannot ${what}: HEAD does not name a branch`);
};

/**
 * The count of commits of HEAD that no local copy of a remote branch holds. It starts at HEAD only, so the branches of the other
 * work copies of the repo do not count, and nothing is fetched. A failed read is a failure, never 0.
 */
export const unpushedCountOf = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<number>> => {
  const what = `count the commits of ${dir} that are on no remote`;
  const result = await gitAt(deps, dir, options)(['rev-list', '--count', HEAD_REV, '--not', '--remotes']);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const count = result.value.stdout.trim();
  return /^\d+$/.test(count) ? ok(Number(count)) : failure(`cannot ${what}: git did not print a count`);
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

/** As `headOf`, for the state repo at `dir`. */
export const stateHeadOf = (deps: Deps, dir: string): Promise<CliResult<string | null>> =>
  headWith(stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS }), dir);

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

interface StateReadyOptions {
  /** Paths from the top of the state repository. */
  readonly folderMoves?: readonly StateFolderMove[];
  /** The status of a repair: both names of a rename, with no refresh of the index on disk. A conflict of any path stops it. */
  readonly repair?: boolean;
}

const pathWithin = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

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
    if (entry === null || entries.has(entry.path) || !paths.some((path) => pathWithin(entry.path, path))) {
      return failure('cannot read the state tree: git printed an unexpected entry');
    }
    entries.set(entry.path, entry);
  }
  return ok(entries);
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

/** The paths that a git filter changes, each with its filter. */
const stateFiltersOf = async (deps: Deps, dir: string, paths: ReadonlySet<string>): Promise<CliResult<readonly string[]>> => {
  if (paths.size === 0) return ok([]);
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
  return ok(filtered);
};

/** The stop for state files with a git filter. */
const noFilterAllowed = (filtered: readonly string[], command: CommandText): CliResult<void> =>
  filtered.length === 0 ? ok(undefined) : failure(
    `state files have a git filter: ${shownPaths(filtered)}`,
    readyHint(command, 'Remove the filter attribute from these paths first. '),
  );

export const requireNoStateFilters = async (
  deps: Deps, dir: string, paths: ReadonlySet<string>, command: CommandText,
): Promise<CliResult<void>> => {
  const filtered = await stateFiltersOf(deps, dir, paths);
  return filtered.ok ? noFilterAllowed(filtered.value, command) : filtered;
};

const unfinishedChange = (paths: readonly string[], command: CommandText): CliResult<never> => {
  const named = paths.length === 0 ? '' : ` for these paths: ${shownPaths(paths)}`;
  return failure(`${dirs.state} ${stateSaveWords.unfinishedMerge}${named}`, readyHint(command, stateSaveWords.finishMerge));
};

const inConflict = ({ index, tree }: StatusEntry): boolean => index === 'U' || tree === 'U' ||
  (index === tree && (index === 'A' || index === 'D'));

/**
 * Read the commit that a state save starts from. A filter on a path of the save, an unfinished Git operation and a conflict stop the
 * save: it writes the text on disk into a commit with one parent. A staged change and an edit do not stop it: the save commits its own
 * files only, and it leaves each staged entry of the owner.
 */
export const requireStateRepoReady = async (
  deps: Deps,
  dir: string,
  touched: readonly string[],
  command: CommandText,
  { folderMoves: moves = [], repair = false }: StateReadyOptions = {},
): Promise<CliResult<StateRepoReady>> => {
  const direct = [...new Set([...touched, ...moves.flatMap(({ from, to }) => [from, to])])];
  const unreadable = (error: CliError) => readyReadFailure(error, direct, command);
  const head = await stateHeadOf(deps, dir);
  if (!head.ok) return unreadable(head.error);
  const run = stateGit(deps, dir, { timeoutMs: STATE_SAVE_TIMEOUT_MS });
  const oldEntries = await treeForReady(run, head.value, direct);
  if (!oldEntries.ok) return unreadable(oldEntries.error);
  const paths = new Set(direct);
  for (const path of oldEntries.value.keys()) {
    paths.add(path);
    for (const { from, to } of moves) if (pathWithin(path, from)) paths.add(`${to}${path.slice(from.length)}`);
  }
  const filtered = await stateFiltersOf(deps, dir, paths);
  if (!filtered.ok) return readyReadFailure(filtered.error, [...paths], command);
  const unfiltered = noFilterAllowed(filtered.value, command);
  if (!unfiltered.ok) return unfiltered;
  const pending = await run(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (!pending.ok) return unreadable(pending.error);
  if (pending.value.exitCode === 0) return unfinishedChange(direct, command);
  if (pending.value.exitCode !== GIT_NOT_FOUND_EXIT) {
    return unreadable({ kind: 'failure', message: `${stateSaveWords.unreadableMerge} of ${dirs.state}: git exited with ${pending.value.exitCode}` });
  }
  const status = await (repair ? stateRepairStatusOf(deps, dir) : stateStatusOf(deps, dir));
  if (!status.ok) return unreadable(status.error);
  const conflicts = status.value.filter((entry) => inConflict(entry) && (repair || direct.some((path) => pathWithin(entry.path, path))));
  if (conflicts.length > 0) return unfinishedChange(conflicts.map(({ path }) => path), command);
  return ok({ head: head.value, paths: [...paths], oldEntries: oldEntries.value });
};

const noIdentity = (command: CommandText): CliResult<never> =>
  failure('git has no user.name and user.email', `Set both with "git config --global", then run "${commandText(command)}" again.`);

/**
 * Refuse before a command writes files of the state repo and commits them: the state folder must be a git repo, git must
 * have an identity, and the paths must pass `requireStateRepoReady`. `command` is the command that the person runs again.
 */
export const requireStateRepoCommit = async (
  deps: Deps,
  stateDir: string,
  touched: readonly string[],
  command: CommandText,
  options?: StateReadyOptions,
): Promise<CliResult<StateRepoReady>> => {
  const repo = await deps.fs.stat(join(stateDir, GIT_ENTRY));
  if (!repo.ok) return repo;
  if (repo.value === null) return failure(`${dirs.state} is not a git repository`, `Run "${commandText(commands.doctor)}".`);
  const accepted = await requireGitAccepts(deps, stateDir, command);
  if (!accepted.ok) return accepted;
  if (!(await hasStateIdentity(deps, stateDir))) return noIdentity(command);
  return requireStateRepoReady(deps, stateDir, touched, command, options);
};

const statusEntriesOf = (result: CliResult<RunOutput>, dir: string): CliResult<readonly StatusEntry[]> => {
  const what = `cannot read the changes of ${dir}`;
  if (!result.ok) return failure(`${what}: ${result.error.message}`);
  if (result.value.exitCode !== 0) return failure(`${what}: git exited with ${result.value.exitCode}`);
  return ok(parseStatus(result.value.stdout));
};

const STATUS_WORDS = ['status', '--porcelain', '-z', '--untracked-files=all'] as const;

export interface MarkedChange {
  readonly path: string;
  readonly skipWorktree: boolean;
  readonly assumeUnchanged: boolean;
}

/** Compare only the marked paths. A fresh index has no cached stat data and no marks. */
const compareMarked = async (
  deps: Deps, dir: string, options: GitReadOptions, rows: readonly string[],
): Promise<CliResult<string>> => {
  const key = deps.randomHex(12);
  if (!key.ok) return key;
  const folder = join(tmpdir(), `${program}-index-${key.value}`);
  const made = await deps.fs.mkdirOne(folder, 0o700);
  if (!made.ok) return made;
  const run = (args: readonly string[], input?: string) => deps.run('git', [
    ...gitIn(dir, options), '--no-optional-locks', '-c', 'core.fsmonitor=', '-c', 'core.sparseCheckout=false',
    '-c', 'core.splitIndex=false', '-c', 'core.ignoreStat=false', ...args,
  ], { timeoutMs: GIT_TIMEOUT_MS, stateRepo: { indexFile: join(folder, 'index') }, ...(input === undefined ? {} : { input }) });
  const seeded = await run(['update-index', '-z', '--index-info'], `${rows.join('\0')}\0`);
  const result = seeded.ok && seeded.value.exitCode === 0
    ? await run(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--diff-filter=d', '--'])
    : seeded;
  const cleaned = await deps.fs.remove(folder);
  if (!result.ok) return result;
  if (result.value.exitCode !== 0) return failure(`cannot compare the marked files of ${dir}: git exited with ${result.value.exitCode}`);
  return cleaned.ok ? ok(result.value.stdout) : cleaned;
};

/** The list includes every tracked path, not just marked paths. */
const MAX_TRACKED_LIST_BYTES = 64 * 1024 * 1024;

/** The most tracked files in whose folders the search looks for a `.git` entry, and the most paths that it reads in ignored folders. */
const MAX_SEARCHED_FILES = 100_000;
/** The paths that a search asks about at one time. */
const SEARCH_BATCH = 64;

export interface NestedRepos {
  /** The folders that hold tracked files and a `.git` entry too, from the top folder of the work tree, sorted. */
  readonly folders: readonly string[];
  /** True when the repo tracks more files than the search reads, so a folder can be left. */
  readonly reachedCap: boolean;
}

/**
 * The separate git repos that `git status` of the work tree at `dir` does not show: git skips each `.git` entry, so a repo in a
 * folder that holds tracked files has no line. A submodule is not in the answer: git knows it, and tracks no file below it.
 */
export const nestedReposOf = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<NestedRepos>> => {
  const tracked = await trackedFilesOf(deps, dir, MAX_SEARCHED_FILES, { ...options, maxOutputBytes: MAX_TRACKED_LIST_BYTES });
  if (!tracked.ok) return tracked;
  const holders = new Set<string>();
  for (const path of tracked.value.paths) {
    // A folder that is in the set has each folder above it in the set too.
    for (let at = path.lastIndexOf('/'); at > 0 && !holders.has(path.slice(0, at)); at = path.lastIndexOf('/', at - 1)) {
      holders.add(path.slice(0, at));
    }
  }
  const asked = [...holders];
  const folders: string[] = [];
  for (let at = 0; at < asked.length; at += SEARCH_BATCH) {
    const batch = asked.slice(at, at + SEARCH_BATCH);
    const entries = await Promise.all(batch.map((folder) => deps.fs.lstat(join(dir, folder, GIT_ENTRY))));
    for (const [index, entry] of entries.entries()) {
      if (!entry.ok) return entry;
      if (entry.value !== null) folders.push(batch[index] ?? '');
    }
  }
  return ok({ folders: folders.sort(), reachedCap: tracked.value.reachedCap });
};

/** What one look at a path in an ignored folder found: a repo, the paths below a folder, or a path that it could not read. */
type IgnoredPathLook = 'repo' | 'unread' | readonly string[];

const lookAtIgnoredPath = async (deps: Deps, dir: string, path: string): Promise<IgnoredPathLook> => {
  const kind = await deps.fs.lstat(join(dir, path));
  // A name that is not UTF-8 names no path here, so its absence says nothing.
  if (!kind.ok || (kind.value === null && path.includes('\ufffd'))) return 'unread';
  if (kind.value !== 'dir') return [];
  const names = await deps.fs.list(join(dir, path));
  if (!names.ok) return 'unread';
  return names.value.includes(GIT_ENTRY) ? 'repo' : names.value.map((name) => `${path}/${name}`);
};

/** The separate git repos in ignored folders. */
export interface IgnoredRepos {
  /** The top folder of each repo, from the top folder of the work tree, sorted. */
  readonly folders: readonly string[];
  /** True when the search did not read each path: there are too many, or it could not read one. */
  readonly unsearched: boolean;
}

/**
 * The separate git repos in the folders of `ignored`, a list of `ignoredFilesOf` for the work tree at `dir`. Git names only the
 * ignored folder. The search follows no link and does not look below a repo that it found. It reads at most `MAX_SEARCHED_FILES` paths.
 */
export const ignoredReposOf = async (deps: Deps, dir: string, { paths, reachedCap }: IgnoredList): Promise<IgnoredRepos> => {
  const tops = paths.filter((path) => path.endsWith('/')).map((path) => path.slice(0, -1));
  const queue = tops.slice(0, MAX_SEARCHED_FILES);
  const folders: string[] = [];
  let unsearched = reachedCap || tops.length > queue.length;
  let at = 0;
  // Each round takes at least one path, and the queue never holds more than its cap.
  while (at < queue.length) {
    const batch = queue.slice(at, at + SEARCH_BATCH);
    at += batch.length;
    const looks = await Promise.all(batch.map((path) => lookAtIgnoredPath(deps, dir, path)));
    for (const [index, look] of looks.entries()) {
      if (look === 'unread') unsearched = true;
      else if (look === 'repo') folders.push(batch[index] ?? '');
      else {
        for (const path of look) {
          if (queue.length < MAX_SEARCHED_FILES) queue.push(path);
          else unsearched = true;
        }
      }
    }
  }
  return { folders: folders.sort(), unsearched };
};

/** Edits of marked paths that still exist. A missing sparse path does not count. */
const markedChangesOf = async (deps: Deps, dir: string, options: GitReadOptions = {}): Promise<CliResult<readonly MarkedChange[]>> => {
  const listed = await gitAt(deps, dir, { ...options, maxOutputBytes: MAX_TRACKED_LIST_BYTES })(['ls-files', '-v', '--stage', '-z']);
  if (!listed.ok) return listed;
  const { exitCode, stdout } = listed.value;
  const what = `cannot read the marked files of ${dir}`;
  if (exitCode !== 0) return failure(`${what}: git exited with ${exitCode}`);
  const rows: string[] = [];
  const marks = new Map<string, MarkedChange>();
  for (const line of stdout.split('\0')) {
    const tag = line[0] ?? '';
    if (tag !== 'S' && !/^[a-z]$/.test(tag)) continue;
    const tab = line.indexOf('\t');
    if (tab === -1 || line.includes('\ufffd')) return failure(what);
    if (line[tab - 1] !== '0') continue; // Status reports conflicts.
    const path = line.slice(tab + 1);
    rows.push(line.slice(2));
    marks.set(path, { path, skipWorktree: tag === 'S' || tag === 's', assumeUnchanged: tag !== 'S' });
  }
  if (rows.length === 0) return ok([]);
  const compared = await compareMarked(deps, dir, options, rows);
  if (!compared.ok) return compared;
  const changes: MarkedChange[] = [];
  for (const path of compared.value.split('\0')) {
    if (path === '') continue;
    const mark = marks.get(path);
    if (mark === undefined) return failure(what);
    changes.push(mark);
  }
  return ok(changes);
};

/** The changes in the index and work tree at `dir`. Every untracked file has its own entry. */
export const statusOf = async (
  deps: Deps, dir: string, options?: GitReadOptions,
): Promise<CliResult<readonly (StatusEntry & { readonly mark?: MarkedChange })[]>> => {
  const status = statusEntriesOf(await gitAt(deps, dir, options)(['--no-optional-locks', ...STATUS_WORDS]), dir);
  if (!status.ok) return status;
  const marked = await markedChangesOf(deps, dir, options);
  if (!marked.ok) return marked;
  const marks = new Map(marked.value.map((mark) => [mark.path, mark]));
  const paths = new Set(status.value.map(({ path }) => path));
  return ok([
    ...status.value.map((entry) => {
      const mark = marks.get(entry.path);
      return mark === undefined ? entry : { ...entry, mark };
    }),
    ...marked.value.filter(({ path }) => !paths.has(path)).map((mark) => ({ index: ' ', tree: 'M', path: mark.path, mark })),
  ]);
};

/**
 * The changes in the index and in the work tree of the state repo at `dir`, as `statusOf`. The work tree of a submodule is not read,
 * so git starts no program in it. Git does not refresh the index on disk.
 */
export const stateStatusOf = async (deps: Deps, dir: string): Promise<CliResult<readonly StatusEntry[]>> =>
  statusEntriesOf(await stateGit(deps, dir)(['--no-optional-locks', ...STATUS_WORDS, '--ignore-submodules=dirty']), dir);

/** Read both names of a rename, without refreshing the index on disk. */
export const stateRepairStatusOf = async (deps: Deps, dir: string): Promise<CliResult<readonly StatusEntry[]>> =>
  statusEntriesOf(await stateGit(deps, dir)(['--no-optional-locks', ...STATUS_WORDS, '--no-renames', '--ignore-submodules=dirty']), dir);

/**
 * The value of one setting in the config file of the state folder, or null when the file has none. The key is a name of the code.
 * A value of the global or system config does not show.
 */
export const stateConfigValue = async (
  deps: Deps,
  dir: string,
  key: string,
): Promise<CliResult<string | null>> => {
  const what = `read ${key} of ${dir}`;
  const result = await stateGit(deps, dir)(['config', '--local', key]);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  if (result.value.exitCode === 1) return ok(null);
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  return ok(result.value.stdout.replace(/\n$/, ''));
};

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

/** The git folder of the work copy at `dir`: an absolute path. */
export const workCopyGitDirOf = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<string>> => {
  const gitDir = await gitOutputWith(gitAt(deps, dir, options), ['rev-parse', '--absolute-git-dir']);
  return gitDir !== null && isAbsolute(gitDir) ? ok(gitDir) : failure(`cannot read the git folder of ${dir}`);
};

/** The folder of a git folder in which `git am` keeps its patches, and the file in it that a rebase does not have. */
const AM_FOLDER = 'rebase-apply';
const AM_MARK = 'applying';
/** The name of the file of one patch: its number. */
const PATCH_NAME = /^\d+$/;
/** The most names of that folder that one read takes. */
const MAX_AM_ENTRIES = 1_000;

/** The patches of an open `git am`. They are in the git folder of the work copy, so the removal of the work copy deletes them. */
export interface OpenPatches {
  readonly folder: string;
  readonly names: readonly string[];
  /** True when the folder holds more names than the read takes. */
  readonly reachedCap: boolean;
}

/** The patches of the open `git am` of the work copy at `dir`, or null when no `git am` is open. */
export const openPatchesOf = async (deps: Deps, dir: string, options?: GitReadOptions): Promise<CliResult<OpenPatches | null>> => {
  const gitDir = await workCopyGitDirOf(deps, dir, options);
  if (!gitDir.ok) return gitDir;
  const folder = join(gitDir.value, AM_FOLDER);
  const mark = await deps.fs.lstat(join(folder, AM_MARK));
  if (!mark.ok) return mark;
  if (mark.value === null) return ok(null);
  const entries = await deps.fs.listLimited(folder, MAX_AM_ENTRIES + 1);
  if (!entries.ok) return entries;
  const names = entries.value.filter((name) => PATCH_NAME.test(name)).sort();
  return ok({ folder, names, reachedCap: entries.value.length > MAX_AM_ENTRIES });
};

/** The most bytes of a list of commits from the logs of a repo. */
const MAX_COMMIT_LIST_BYTES = 64 * 1024 * 1024;

/**
 * The commits that lose their last name when git removes the work copy: only the log of its HEAD, its own refs or `aside` names
 * them, and no ref and no other log of the clone does. `aside` holds the commits that the caller found in other places of the work
 * copy. The list has the newest commit of each line of work, and the commits below it stay with it. A read that fails is a
 * failure, never an empty list.
 */
export const commitsOnlyNamedBy = async (
  deps: Deps, clone: string, workCopy: string, aside: readonly string[], options?: GitReadOptions,
): Promise<CliResult<readonly string[]>> => {
  const what = `cannot look for older commits of ${workCopy}`;
  const read = async (dir: string, args: readonly string[], input?: string): Promise<CliResult<readonly string[]>> => {
    const git = gitAt(deps, dir, { ...options, maxOutputBytes: MAX_COMMIT_LIST_BYTES, ...(input === undefined ? {} : { input }) });
    // `--single-worktree` comes first: it limits the refs and the logs that the later words read.
    const result = await git(['rev-list', '--single-worktree', '--ignore-missing', ...args]);
    if (!result.ok) return failure(`${what}: ${result.error.message}`);
    if (result.value.exitCode !== 0) return failure(`${what}: git exited with ${result.value.exitCode}`);
    return ok(result.value.stdout.split('\n').filter((line) => line !== ''));
  };
  const named = await read(workCopy, ['--no-walk', '--all', '--reflog']);
  if (!named.ok) return named;
  const ids = [...named.value, ...aside];
  if (ids.length === 0) return ok([]);
  const rows = await read(clone, ['--parents', '--stdin', '--not', '--all', '--reflog'], `${ids.join('\n')}\n`);
  if (!rows.ok) return rows;
  const lines = rows.value.map((row) => row.split(' '));
  if (lines.some((line) => !line.every(isObjectId))) return failure(`${what}: git printed a commit id that is not valid`);
  const parents = new Set(lines.flatMap(([, ...parentIds]) => parentIds));
  return ok(lines.flatMap(([id = '']) => (parents.has(id) ? [] : [id])));
};

/** A commit that got a name of its own in the clone. */
export interface KeptCommit {
  readonly commit: string;
  readonly ref: string;
}

/** The signs of the commit id in the name of a kept commit. */
const KEPT_ID_CHARS = 12;

/** The names that keep the commits of a worker. They are no branches, so no push and no branch list shows them. */
export const keptCommitsOf = (workerId: string, commits: readonly string[]): readonly KeptCommit[] =>
  commits.map((commit) => ({ commit, ref: `refs/${program}/kept/${workerId}/${commit.slice(0, KEPT_ID_CHARS)}` }));

/** Give each commit its name in the clone, all in one step or none. A name that is there already is a failure. */
export const keepCommits = async (deps: Deps, clone: string, kept: readonly KeptCommit[]): Promise<CliResult<void>> => {
  if (kept.length === 0) return ok(undefined);
  const what = `keep the older commits in ${clone}`;
  const input = kept.map(({ ref, commit }) => `create ${ref} ${commit}\n`).join('');
  const result = await gitAt(deps, clone, { input })(['update-ref', '--stdin']);
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  return result.value.exitCode === 0 ? ok(undefined) : exitFailure(what, result.value.exitCode, result.value.stderr);
};

/** Git looks for untracked files before it removes a work copy, also when the config of the user hides them from the status. */
const SHOW_UNTRACKED = ['-c', 'status.showUntrackedFiles=all'] as const;

/** The advice of git to use force. It has no place in an output: the removal would delete work that git keeps now. */
const FORCE_ADVICE = /[,;]?\s*use (?:--force|'remove -f -f')[^\n]*/g;

/**
 * Remove the work copy `folder` of the repo of `clone` with the plain git command: it never uses force, so git refuses a work copy
 * that holds a changed file or an untracked file. Git deletes the files that it ignores. The branch of the work copy stays.
 */
export const removeWorkTree = async (deps: Deps, clone: string, folder: string): Promise<CliResult<void>> => {
  if (!isAbsolute(folder)) return failure('cannot remove the work copy: the folder is not an absolute path');
  const what = `remove the work copy ${folder}`;
  const result = await gitAt(deps, clone, { timeoutMs: WORKTREE_TIMEOUT_MS, fileMonitorOff: true })([...SHOW_UNTRACKED, 'worktree', 'remove', '--', folder]);
  if (!result.ok && result.error.message.endsWith(`: ${TIME_LIMIT_SIGNAL}`)) {
    return failure(`cannot ${what}: git took longer than ${WORKTREE_TIMEOUT_MS / 1000} seconds`);
  }
  if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
  const { exitCode, stderr } = result.value;
  return exitCode === 0 ? ok(undefined) : exitFailure(what, exitCode, stderr.replace(FORCE_ADVICE, ''));
};

/** The command line, for a remedy text, that unlocks the work copy `folder` of the repo of `clone`. */
export const unlockWorkTreeLine = (clone: string, folder: string): string =>
  `git -C ${shellWord(clone)} worktree unlock ${shellWord(folder)}`;

/** The paths that git ignores in a work tree, and whether git named more paths than the list holds. */
export interface IgnoredList {
  /** At most `maxCount` paths, relative to the top folder, as git prints them: a folder that git ignores whole has a trailing slash. */
  readonly paths: readonly string[];
  /** True when git names more paths than the list holds. Output that is larger than the program reads counts the same way. */
  readonly reachedCap: boolean;
}

/**
 * The files that git ignores in the work tree at `dir` (`git status --ignored`): the files that the removal of a work copy deletes
 * and that no commit holds. A folder that is ignored whole is one entry. The words of the command win over the config of the user: git
 * lists no ignored file when that config hides untracked files.
 */
export const ignoredFilesOf = async (deps: Deps, dir: string, maxCount: number, options?: GitReadOptions): Promise<CliResult<IgnoredList>> => {
  const what = `read the ignored files of ${dir}`;
  const result = await gitAt(deps, dir, options)(['status', '--porcelain', '-z', '--ignored', '--untracked-files=normal']);
  if (!result.ok) {
    return result.error.message.endsWith(OUTPUT_TOO_LARGE) ? ok({ paths: [], reachedCap: true }) : failure(`cannot ${what}: ${result.error.message}`);
  }
  if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
  const ignored = parseStatus(result.value.stdout).filter((entry) => entry.index === '!' && entry.tree === '!');
  return ok({ paths: ignored.slice(0, maxCount).map((entry) => entry.path), reachedCap: ignored.length > maxCount });
};

/**
 * True when the clone at `dir` has no changed, new or ignored file and no commit outside its remote branches.
 * A tag outside those branches can come from the clone or from a later change. In this case the undo must keep the clone.
 */
export const cloneIsUnchanged = async (deps: Deps, dir: string): Promise<CliResult<boolean>> => {
  const git = gitAt(deps, dir);
  const what = `read the changes of ${dir}`;
  const hasOutput = async (words: readonly string[]): Promise<CliResult<boolean>> => {
    const result = await git(words);
    if (!result.ok) return failure(`cannot ${what}: ${result.error.message}`);
    if (result.value.exitCode !== 0) return exitFailure(what, result.value.exitCode, result.value.stderr);
    return ok(result.value.stdout !== '');
  };

  const files = await hasOutput(['status', '--porcelain', '-z', '--ignored', '--untracked-files=normal']);
  if (!files.ok) return files;
  if (files.value) return ok(false);

  const outsideRemotes = ['rev-list', '--max-count=1', '--all', '--not', '--remotes'];
  const commits = await hasOutput(outsideRemotes);
  if (!commits.ok) return commits;
  if (!commits.value) return ok(true);

  const outsideTags = await hasOutput([...outsideRemotes, '--tags']);
  if (!outsideTags.ok) return outsideTags;
  return outsideTags.value ? ok(false) : failure('cannot tell if its tags came from the clone');
};
