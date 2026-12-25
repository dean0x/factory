import { posix } from 'node:path';
import { failure } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { exited, missingProgram, type RunCall, type RunHandler } from './fake-deps.js';

export interface FakeRepo {
  /** False when the folder is inside a work tree but not its top folder. */
  readonly topLevel?: boolean;
  /** What `git rev-parse --git-common-dir` prints. Default: .git. A linked work tree prints the git folder of its repo. */
  readonly commonDir?: string;
  readonly origin?: string;
  readonly originHead?: string;
  readonly branch?: string;
}

/** The folder of the local copies of the remote branches of the remote `origin`. */
const REMOTE_REFS = 'refs/remotes/origin/';

/** The remote branches that the repo of one folder knows, and what the remote has now. */
export interface FakeRemote {
  /** The local copies of the remote branches (`refs/remotes/origin/<branch>`) at the start: the branch and its commit id. */
  readonly copies: Readonly<Record<string, string>>;
  /** What the remote has now. A fetch makes the copies equal to it, and drops a copy that it lacks. Default: the copies. */
  readonly now?: Readonly<Record<string, string>>;
  /** The exit code of `git fetch`. Default: 0. */
  readonly fetchExit?: number;
}

export interface GitFixture {
  /** Enable the state save for these repos. A missing files map starts with no commit. */
  readonly saves?: Readonly<Record<string, { readonly files?: Readonly<Record<string, string>> }>>;
  /** The value of git config user.name and user.email. False means no identity. */
  readonly identity?: boolean;
  /** The login that `gh api user` prints. Null means gh fails. Undefined means gh is absent. */
  readonly gh?: string | null;
  /** Work trees by absolute folder. */
  readonly repos?: Readonly<Record<string, FakeRepo>>;
  /** The folders where a commit already exists. */
  readonly committed?: readonly string[];
  /** The user.name that git config returns outside the fixture identity. */
  readonly userName?: string;
  /** The exit code of `git clone`. Default: 0. */
  readonly cloneExit?: number;
  /** What a failed `git clone` prints on stderr. Default: a line with no URL. */
  readonly cloneStderr?: string;
  /** The paths that a work tree tracks, by folder: `git ls-files -z` prints them. A folder with no entry tracks nothing. */
  readonly tracked?: Readonly<Record<string, readonly string[]>>;
  /** The exit code of `git ls-files`. Default: 0. */
  readonly lsFilesExit?: number;
  /** True when the output of `git ls-files` is larger than the program reads: the run fails and gives no path. */
  readonly lsFilesOverflow?: boolean;
  /** What `git status --porcelain -z` prints, by folder: for example " M node.json\0". A folder with no entry is clean. */
  readonly status?: Readonly<Record<string, string>>;
  /**
   * The paths that git ignores, by folder, as the rules of `.gitignore` make them. A folder with no entry ignores every
   * path, as the share list of a factory does.
   */
  readonly ignored?: Readonly<Record<string, readonly string[]>>;
  /** The exit code of `git check-ignore` when it fails. Default: none, the command works. */
  readonly checkIgnoreExit?: number;
  /** The paths for which `git check-ignore` fails with exit code 128. The other paths get the answer of the rules. */
  readonly checkIgnoreFailsFor?: readonly string[];
  /** The folders that stay out of every work tree, also after `git init` ran in them. */
  readonly noWorkTree?: readonly string[];
  /** The commit id that `git rev-parse --verify HEAD` prints, by folder. It wins over `committed`. */
  readonly heads?: Readonly<Record<string, string>>;
  /** The branch that HEAD names, by folder, or null for a HEAD that names no branch. A folder with no entry is on `worker/<its name>`. */
  readonly headBranches?: Readonly<Record<string, string | null>>;
  /** The commits that a local or remote branch holds, for `for-each-ref --contains`. */
  readonly onBranches?: readonly string[];
  /** The remote branches of a repo, by the folder that git runs in. A folder with no entry has no remote branch. */
  readonly remotes?: Readonly<Record<string, FakeRemote>>;
  /** The commits below another commit, by the commit above them. The count of `rev-list` is 0 for the same commit too. */
  readonly ancestors?: Readonly<Record<string, readonly string[]>>;
  /** The count of entries of the stash, by folder. A folder with no entry has an empty stash. */
  readonly stashes?: Readonly<Record<string, number>>;
  /** The files that git ignores and that exist, by folder. `git status --ignored` lists them as `!!` entries. */
  readonly ignoredFiles?: Readonly<Record<string, readonly string[]>>;
  /** The text of the error of the read of the ignored files (`git status --ignored`), by folder. The read then fails with exit code 128. */
  readonly ignoredReadFails?: Readonly<Record<string, string>>;
  /** The text of the error of `git worktree remove`, by the folder that git runs in. The command then fails with exit code 128. */
  readonly worktreeRemoveFails?: Readonly<Record<string, string>>;
  /**
   * What `git config --list --show-scope --includes -z` prints, by folder: a scope, a NUL, the key, a line break, the value and a
   * NUL for each setting. A folder with no entry has one plain local setting.
   */
  readonly configList?: Readonly<Record<string, string>>;
  /** The exit code of `git config --list --show-scope`. Default: 0. A code other than 0 is what git below 2.26 gives. */
  readonly configListExit?: number;
  /** What `git --version` prints. Default: a git that is new enough. */
  readonly version?: string;
  /** The exit code of `git --version`. Default: 0. */
  readonly versionExit?: number;
  /** The value of `core.hooksPath` that git reads, by folder. A folder with no entry has none, and git exits with 1. */
  readonly hooksPath?: Readonly<Record<string, string>>;
  /** The value of `core.hooksPath` at a level other than the local file (global or system), by folder. The local value wins over it. */
  readonly otherLevelHooksPath?: Readonly<Record<string, string>>;
  /** What `git rev-parse --absolute-git-dir` prints, by folder. Default: the folder `.git` inside the folder. */
  readonly gitDirs?: Readonly<Record<string, string>>;
  /** What git prints on stderr for a folder that no work tree holds. Default: the form that names the parent folders. */
  readonly noRepoText?: string;
}

/** What git prints for a folder that no work tree holds when its search stops at a mount point: two lines. */
export const NO_REPO_AT_MOUNT_POINT =
  'fatal: not a git repository (or any parent up to mount point /h)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n';

export interface GitLog {
  readonly calls: RunCall[];
  /** The git command lines, without the folder and without the words of a step in a state folder: for example "add -A". */
  commands(): string[];
  /** The git command lines, without the folder and with every other word as git got it. */
  rawCommands(): string[];
  /** The argument lists of the clones. */
  clones(): (readonly string[])[];
  saves(dir: string): SaveTranscript | undefined;
}

/** The words that a read of a work copy puts after `-C <folder>`: the file monitor off, the git folder and the work tree. */
const PIN_WORDS = 6;

/** The setting that turns the file monitor off: an empty value, which git before 2.36 reads as "no program" and git 2.36 and later reads as "off". */
export const FILE_MONITOR_OFF_WORD = 'core.fsmonitor=';

/** The repo and work tree of a state config read. The hook path stays as set. */
export const STATE_READ_WORDS: readonly string[] = ['-c', FILE_MONITOR_OFF_WORD, '-c', 'core.bare=false', '--git-dir=.git', '--work-tree=.'];

/** The words that pin a state Git step and turn off hooks. */
export const STATE_GIT_WORDS: readonly string[] = ['-c', 'core.hooksPath=/dev/null', ...STATE_READ_WORDS];

/** The same words as one text, for the pin of a command line. */
export const STATE_GIT = STATE_GIT_WORDS.join(' ');

/** The same words as one text, for the pin of a command line. */
export const STATE_READ = STATE_READ_WORDS.join(' ');

const wordsAt = (args: readonly string[], at: number, words: readonly string[]): boolean =>
  words.every((word, index) => args[at + index] === word);

/**
 * The argument list of a git call without the words of a step in a state folder (`STATE_GIT_WORDS`, `STATE_READ_WORDS`). A test that
 * reads what a step does uses this and leaves the check of the words to the tests of the git module. Any other list stays as it is.
 */
export const withoutStateWords = (args: readonly string[]): readonly string[] => {
  if (wordsAt(args, 2, STATE_GIT_WORDS)) return [...args.slice(0, 2), ...args.slice(2 + STATE_GIT_WORDS.length)];
  if (wordsAt(args, 2, STATE_READ_WORDS)) return [...args.slice(0, 2), ...args.slice(2 + STATE_READ_WORDS.length)];
  return args;
};

/**
 * The argument list of a git call without the words of a pinned read (`-c core.fsmonitor= --git-dir X --work-tree Y`) or of a step
 * in a state folder, so the call gets the same answer as the same call without them. Any other list stays as it is.
 */
const unpinned = (args: readonly string[]): readonly string[] =>
  args[2] === '-c' && args[3] === FILE_MONITOR_OFF_WORD && args[4] === '--git-dir' && args[6] === '--work-tree'
    ? [...args.slice(0, 2), ...args.slice(2 + PIN_WORDS)]
    : withoutStateWords(args);

/** Count overlapping Git calls as one step with the largest limit. */
export const traceGitLimits = (run: Deps['run'], underLock: () => boolean = () => true) => {
  const steps: number[] = [];
  let pending = 0;
  const traced: Deps['run'] = async (tool, args, options) => {
    if (tool !== 'git' || !underLock()) return run(tool, args, options);
    if (pending === 0) steps.push(0);
    pending++;
    steps[steps.length - 1] = Math.max(steps.at(-1) ?? 0, options?.timeoutMs ?? Number.POSITIVE_INFINITY);
    try {
      return await run(tool, args, options);
    } finally {
      pending--;
    }
  };
  return { run: traced, steps };
};

/** What `git --version` prints for a git that is new enough. */
export const DEFAULT_GIT_VERSION = 'git version 2.45.1\n';

/** What `git config --list --show-scope --includes -z` prints for a folder with one plain local setting. */
const PLAIN_CONFIG_LIST = 'local\0core.bare\nfalse\0';

/** The answer to `check-attr` for paths without filter attributes. */
export const noGitFilters = (input = '') => exited(0, input.split('\0').filter(Boolean).map((path) => `${path}\0filter\0unspecified\0`).join(''));

const COMMIT_ID = 'a'.repeat(40);

/**
 * The top folder of the work tree that holds `dir`: the nearest folder above `dir`, or `dir` itself, that is a work tree.
 * A fixture repo with `topLevel: false` is a folder inside a work tree, so its top is its parent folder.
 */
const workTreeTopOf = (repoAt: (dir: string) => FakeRepo | undefined, dir: string): string | null => {
  for (let current = dir; ; current = posix.dirname(current)) {
    const repo = repoAt(current);
    if (repo !== undefined) return repo.topLevel === false ? posix.dirname(current) : current;
    if (current === '/' || current === '.') return null;
  }
};

export const gitHandler = (fixture: GitFixture = {}): { handler: RunHandler; log: GitLog } => {
  const calls: RunCall[] = [];
  const identity = fixture.identity ?? true;
  const saves = new Map(Object.entries(fixture.saves ?? {}).map(([dir, { files }]) => [dir, saveTranscript(files)]));
  /** The work trees that a clone made. A fixture repo at the same folder wins. */
  const cloned = new Map<string, FakeRepo>();
  const repoAt = (dir: string): FakeRepo | undefined => fixture.repos?.[dir] ?? cloned.get(dir);
  /** The local copies of the remote branches by folder, as pairs of the branch and its commit id. A fetch replaces them. */
  const copies = new Map<string, [string, string][]>();
  const copiesOf = (dir: string, remote: FakeRemote): [string, string][] => {
    const found = copies.get(dir) ?? Object.entries(remote.copies);
    copies.set(dir, found);
    return found;
  };
  /**
   * The local settings that a `git config -- <key> <value>` call wrote, by folder and key, or null for a `git config --unset <key>` call.
   * A write wins over the fixture.
   */
  const written = new Map<string, string | null>();
  const handler: RunHandler = (call) => {
    calls.push(call);
    if (call.command === 'gh') {
      if (fixture.gh === undefined) return missingProgram('gh');
      return fixture.gh === null ? exited(1, '', 'not logged in') : exited(0, `${fixture.gh}\n`);
    }
    if (call.command === 'git' && call.args[0] === 'clone') {
      const code = fixture.cloneExit ?? 0;
      if (code !== 0) {
        return exited(code, '', fixture.cloneStderr ?? 'fatal: could not read from the remote repository\n');
      }
      // As real git does: the clone is a work tree, its origin is the place it came from, and it has the default branch of that place.
      const [from, target] = [call.args[2] ?? '', call.args[3] ?? ''];
      const source = repoAt(from);
      cloned.set(target, { origin: from, ...(source?.originHead === undefined ? {} : { originHead: source.originHead }) });
      return exited(0);
    }
    if (call.command === 'git' && call.args.length === 1 && call.args[0] === '--version') {
      const code = fixture.versionExit ?? 0;
      return code === 0 ? exited(0, fixture.version ?? DEFAULT_GIT_VERSION) : exited(code, '', 'git: broken');
    }
    if (call.command !== 'git' || call.args[0] !== '-C') return missingProgram(call.command);
    // A read of a work copy names its git folder and turns the file monitor off: the answer is the same as without these words.
    const args = unpinned(call.args);
    const dir = args[1] ?? '';
    const rest = args.slice(2).join(' ');
    const save = saves.get(dir);
    const saved = save?.run(call, args.slice(2));
    if (saved !== undefined) return saved;
    const repo = repoAt(dir);
    // As real git does: `git init` makes the folder the top of a work tree.
    if (args[2] === 'init') {
      if (fixture.noWorkTree?.includes(dir) !== true) {
        cloned.set(dir, {});
        if (/\/\.factory\.tmp-\d+$/.test(dir)) saves.set(dir, saveTranscript(fixture.saves?.[dir]?.files));
      }
      return exited(0);
    }
    if (rest === 'config --list --show-scope --includes -z') {
      const code = fixture.configListExit ?? 0;
      if (code !== 0) return exited(code, '', "error: unknown option `show-scope'");
      return exited(0, fixture.configList?.[dir] ?? PLAIN_CONFIG_LIST);
    }
    if (args[2] === 'config' && args[3] === '--' && args.length === 6) {
      written.set(`${dir}\0${args[4]}`, args[5] ?? '');
      return exited(0);
    }
    if (args[2] === 'config' && args[3] === '--unset' && args.length === 5) {
      const key = `${dir}\0${args[4]}`;
      const current = written.has(key) ? written.get(key) : fixture.hooksPath?.[dir];
      written.set(key, null);
      return exited(current === undefined || current === null ? 5 : 0);
    }
    // The fixture value counts as a local setting, so a read of the local file and a read of every level agree.
    if (rest === 'config core.hooksPath' || rest === 'config --local core.hooksPath') {
      const local = written.has(`${dir}\0core.hooksPath`) ? written.get(`${dir}\0core.hooksPath`) : fixture.hooksPath?.[dir];
      // A level other than the local file (global or system) shows only in a read of every level, and the local file wins.
      const value = local ?? (rest === 'config core.hooksPath' ? fixture.otherLevelHooksPath?.[dir] : undefined);
      return value === undefined || value === null ? exited(1) : exited(0, `${value}\n`);
    }
    if (rest === 'rev-parse --git-dir') return exited(0, '.git\n');
    if (rest === 'rev-parse --absolute-git-dir') return exited(0, `${fixture.gitDirs?.[dir] ?? `${dir}/.git`}\n`);
    if (rest === 'ls-files -z') {
      if (repo === undefined) return exited(128, '', 'fatal: not a git repository');
      if ((fixture.lsFilesExit ?? 0) !== 0) return exited(fixture.lsFilesExit ?? 0, '', 'fatal: ls-files failed');
      if (fixture.lsFilesOverflow === true) return failure('cannot run git: ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
      return exited(0, (fixture.tracked?.[dir] ?? []).map((path) => `${path}\0`).join(''));
    }
    if (args[2] === 'check-ignore') {
      if (repo === undefined) return exited(128, '', 'fatal: not a git repository');
      if (fixture.checkIgnoreExit !== undefined) return exited(fixture.checkIgnoreExit, '', 'fatal: check-ignore failed');
      const asked = args.slice(args.indexOf('--') + 1);
      if (asked.some((path) => fixture.checkIgnoreFailsFor?.includes(path) === true)) {
        return exited(128, '', 'fatal: check-ignore failed');
      }
      const rules = fixture.ignored?.[dir];
      const found = rules === undefined ? asked : asked.filter((path) => rules.includes(path));
      return found.length === 0 ? exited(1) : exited(0);
    }
    if (args[2] === 'fetch') {
      const remote = fixture.remotes?.[dir];
      if (remote?.fetchExit !== undefined && remote.fetchExit !== 0) {
        return exited(remote.fetchExit, '', 'fatal: unable to access the remote');
      }
      if (remote !== undefined) copiesOf(dir, remote).splice(0, Infinity, ...Object.entries(remote.now ?? remote.copies));
      return exited(0);
    }
    if (rest.startsWith(`rev-parse --verify --quiet ${REMOTE_REFS}`)) {
      const branch = rest.slice(`rev-parse --verify --quiet ${REMOTE_REFS}`.length);
      const remote = fixture.remotes?.[dir];
      const copy = remote === undefined ? undefined : copiesOf(dir, remote).find(([name]) => name === branch);
      return copy === undefined ? exited(1) : exited(0, `${copy[1]}\n`);
    }
    if (rest === 'symbolic-ref --quiet HEAD') {
      const branch = fixture.headBranches?.[dir];
      return branch === null ? exited(1) : exited(0, `refs/heads/${branch ?? `worker/${posix.basename(dir)}`}\n`);
    }
    if (args[2] === 'for-each-ref') {
      const commit = args[args.indexOf('--contains') + 1] ?? '';
      return exited(0, fixture.onBranches?.includes(commit) === true ? 'refs/heads/kept\n' : '');
    }
    if (args[2] === 'rev-list' && args[3] === '--count') {
      const [descendant = '', ancestor = ''] = (args[4] ?? '').split('..');
      return ancestor === descendant || fixture.ancestors?.[descendant]?.includes(ancestor) === true ? exited(0, '0\n') : exited(0, '1\n');
    }
    if (rest === 'stash list --format=%gd') {
      const count = fixture.stashes?.[dir] ?? 0;
      return exited(0, Array.from({ length: count }, (_, index) => `stash@{${index}}\n`).join(''));
    }
    if (rest === 'status --porcelain -z --ignored') {
      const refused = fixture.ignoredReadFails?.[dir];
      if (refused !== undefined) return exited(128, '', `${refused}\n`);
      const ignored = (fixture.ignoredFiles?.[dir] ?? []).map((path) => `!! ${path}\0`).join('');
      return exited(0, `${fixture.status?.[dir] ?? ''}${ignored}`);
    }
    if (args[2] === 'worktree' && args[3] === 'remove') {
      const failed = fixture.worktreeRemoveFails?.[dir];
      return failed === undefined ? exited(0) : exited(128, '', `${failed}\n`);
    }
    switch (rest) {
      case 'check-attr -z --stdin filter':
        return noGitFilters(call.input);
      case 'rev-parse -q --verify MERGE_HEAD':
        return exited(1);
      case 'status --porcelain -z --untracked-files=all':
      case 'status --porcelain -z --untracked-files=all --ignore-submodules=dirty':
      case 'status --porcelain -z --untracked-files=all --ignore-submodules=dirty --no-renames':
        return exited(0, fixture.status?.[dir] ?? '');
      case 'rev-parse --git-common-dir':
        return repo === undefined ? exited(128) : exited(0, `${repo.commonDir ?? '.git'}\n`);
      case 'config remote.origin.url':
        return repo?.origin === undefined ? exited(1) : exited(0, `${repo.origin}\n`);
      case 'rev-parse --is-inside-work-tree --show-prefix':
        return repo === undefined
          ? exited(128, '', fixture.noRepoText ?? 'fatal: not a git repository (or any of the parent directories): .git\n')
          : exited(0, repo.topLevel === false ? 'true\nsub/\n' : 'true\n\n');
      case 'rev-parse --show-toplevel': {
        const top = workTreeTopOf(repoAt, dir);
        return top === null ? exited(128) : exited(0, `${top}\n`);
      }
      case 'config user.name':
        return identity ? exited(0, `${fixture.userName ?? 'Git User'}\n`) : exited(1);
      case 'config user.email':
        return identity ? exited(0, 'git.user@example.com\n') : exited(1);
      case 'remote get-url origin':
        return repo?.origin === undefined ? exited(2) : exited(0, `${repo.origin}\n`);
      case 'symbolic-ref --short refs/remotes/origin/HEAD':
        return repo?.originHead === undefined ? exited(128) : exited(0, `${repo.originHead}\n`);
      case 'branch --show-current':
        return repo?.branch === undefined ? exited(0, '\n') : exited(0, `${repo.branch}\n`);
      // The state repo asks in the quiet form, and git exits with 1 for a repo with no commit. The other form exits with 128.
      case 'rev-parse -q --verify HEAD':
      case 'rev-parse --verify HEAD':
        if (fixture.heads?.[dir] !== undefined) return exited(0, `${fixture.heads[dir]}\n`);
        if (fixture.committed?.includes(dir) === true) return exited(0, `${COMMIT_ID}\n`);
        return exited(rest === 'rev-parse -q --verify HEAD' ? 1 : 128);
      default:
        return save === undefined ? exited(0) : failure(`unexpected Git save call: ${rest}`);
    }
  };
  return {
    handler,
    log: {
      calls,
      commands: () =>
        calls
          .filter((call) => call.command === 'git')
          .map((call) => (call.args[0] === '-C' ? withoutStateWords(call.args).slice(2) : call.args).join(' ')),
      rawCommands: () =>
        calls
          .filter((call) => call.command === 'git')
          .map((call) => (call.args[0] === '-C' ? call.args.slice(2) : call.args).join(' ')),
      clones: () => calls.filter((call) => call.command === 'git' && call.args[0] === 'clone').map((call) => call.args),
      saves: (dir) => saves.get(dir)?.snapshot(),
    },
  };
};

type SavedEntry = { readonly mode: string; readonly id: string };
type SavedTree = ReadonlyMap<string, SavedEntry>;
type SavedIndex = Map<string, SavedEntry>;

export interface SaveTranscript {
  readonly head: string | null;
  readonly commits: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly landedPaths: readonly (readonly string[])[];
}

const emptyTree: SavedTree = new Map();
const zeroId = '0'.repeat(40);
const savedChanges = (before: SavedTree, after: SavedTree): string[] => [...new Set([...before.keys(), ...after.keys()])]
  .filter((path) => before.get(path)?.mode !== after.get(path)?.mode || before.get(path)?.id !== after.get(path)?.id);

const saveTranscript = (files: Readonly<Record<string, string>> | undefined) => {
  let ordinal = 0;
  const id = () => (++ordinal).toString(16).padStart(40, '0');
  const blobIds = new Map<string, string>();
  const blobs = new Map<string, string>();
  const blobOf = (text: string, store = true) => {
    const found = blobIds.get(text) ?? id();
    blobIds.set(text, found);
    if (store) blobs.set(found, text);
    return found;
  };
  const trees = new Map<string, SavedTree>();
  const commits = new Map<string, SavedTree>();
  const landedPaths: string[][] = [];
  const index: SavedIndex = new Map(Object.entries(files ?? {}).map(([path, text]) => [path, { mode: '100644', id: blobOf(text) }]));
  let head = files === undefined ? null : id();
  if (head !== null) commits.set(head, new Map(index));
  const privateIndex = new Map<string, SavedIndex>();
  const snapshot = (): SaveTranscript => ({ head, landedPaths: [...landedPaths], commits: new Map([...commits].map(([rev, tree]) =>
    [rev, new Map([...tree].map(([path, entry]) => [path, blobs.get(entry.id) ?? '']))])) });

  const run = (call: RunCall, args: readonly string[]): ReturnType<RunHandler> | undefined => {
    const literal = args[0] === '--literal-pathspecs' || args[0] === '--no-literal-pathspecs';
    const words = literal ? args.slice(1) : args[0] === '-c' && args[1] === 'commit.gpgsign=false' ? args.slice(2) : args;
    const [command, first, second] = words;
    const picked = call.stateRepo?.indexFile;
    const target = picked === undefined ? index : privateIndex.get(picked);
    const afterDash = words.includes('--') ? words.slice(words.indexOf('--') + 1) : [];
    const contains = (path: string) => afterDash.length === 0 || afterDash.some((root) => path === root || path.startsWith(`${root}/`));
    const bad = () => failure(`unexpected Git save call: ${words.join(' ')}`);
    if (command === 'rev-parse' && words.at(-1) === 'HEAD') return head === null ? exited(first === '-q' ? 1 : 128) : exited(0, `${head}\n`);
    if (command === 'hash-object' && call.input !== undefined) {
      if (first === '-w' && second === '--stdin') return exited(0, `${blobOf(call.input)}\n`);
      if (first === '--stdin' && second === undefined) return exited(0, `${blobOf(call.input, false)}\n`);
    }
    if (command === 'cat-file' && first === 'blob' && second !== undefined) return blobs.has(second) ? exited(0, blobs.get(second)) : bad();
    if (command === 'read-tree' && first === '--no-sparse-checkout' && picked !== undefined && second !== undefined) {
      const tree = second === '--empty' ? emptyTree : commits.get(second);
      if (tree === undefined) return bad();
      privateIndex.set(picked, new Map(tree));
      return exited(0);
    }
    if (command === 'ls-files' && first === '--stage' && second === '-z' && target !== undefined) {
      return exited(0, [...target].filter(([path]) => contains(path)).map(([path, { mode, id }]) => `${mode} ${id} 0\t${path}\0`).join(''));
    }
    if (command === 'ls-files' && first === '-v' && second === '-z' && target !== undefined) {
      const roots = afterDash.map((spec) => spec.replace(':(icase,literal)', '').toLowerCase());
      const below = (path: string) => roots.some((root) => path.toLowerCase() === root || path.toLowerCase().startsWith(`${root}/`));
      const last = words.some((word) => word.startsWith('--with-tree=')) ? commits.get(head ?? '') ?? emptyTree : emptyTree;
      return exited(0, [...new Set([...target.keys(), ...last.keys()])].filter(below)
        .map((path) => `${target.has(path) ? 'H' : 'M'} ${path}\0`).join(''));
    }
    if (command === 'ls-tree' && words.includes('-z') && words.includes('-l')) {
      const rev = words.find((word, i) => i > 0 && !word.startsWith('-'));
      const tree = commits.get(rev === 'HEAD' ? head ?? '' : rev ?? '');
      if (tree === undefined) return bad();
      return exited(0, [...tree].filter(([path]) => contains(path)).map(([path, { mode, id }]) =>
        `${mode} blob ${id} ${Buffer.byteLength(blobs.get(id) ?? '')}\t${path}\0`).join(''));
    }
    if (command === 'update-index' && first === '-z' && second === '--index-info' && target !== undefined && call.input?.endsWith('\0')) {
      const rows = call.input.slice(0, -1).split('\0').map((row) => /^(0|\d{6}) ([0-9a-f]{40})\t([\s\S]+)$/.exec(row));
      for (const row of rows) {
        const [, mode, id, path] = row ?? [];
        if (mode === undefined || id === undefined || path === undefined) return bad();
        if (mode === '0') target.delete(path);
        else if (blobs.has(id)) target.set(path, { mode, id });
        else return bad();
      }
      return exited(0);
    }
    if (command === 'write-tree' && picked !== undefined && target !== undefined) {
      const tree = id();
      trees.set(tree, new Map(target));
      return exited(0, `${tree}\n`);
    }
    if (command === 'commit-tree' && first !== undefined && trees.has(first)) {
      const tree = trees.get(first) ?? emptyTree;
      const commit = id();
      commits.set(commit, tree);
      return exited(0, `${commit}\n`);
    }
    if (command === 'diff-tree') {
      const before = words.includes('--root') ? new Map<string, never>() : commits.get(words.at(-2) ?? '');
      const after = commits.get(words.at(-1) ?? '');
      if (before === undefined || after === undefined) return bad();
      return exited(0, savedChanges(before, after).map((path) => {
        const old = before.get(path), next = after.get(path);
        return `:${old?.mode ?? '000000'} ${next?.mode ?? '000000'} ${old?.id ?? zeroId} ${next?.id ?? zeroId} ${old === undefined ? 'A' : next === undefined ? 'D' : 'M'}\0${path}\0`;
      }).join(''));
    }
    if (command === 'update-ref' && first === '-m' && words[3] === 'HEAD') {
      const next = words[4];
      const tree = commits.get(next ?? '');
      if (next === undefined || tree === undefined || words[5] !== (head ?? '')) return bad();
      landedPaths.push(savedChanges(commits.get(head ?? '') ?? emptyTree, tree));
      head = next;
      return exited(0);
    }
    return undefined;
  };
  return { run, snapshot };
};
