import { execFile, spawnSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, opendir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { scaled } from './load.js';

export const DIST = join(__dirname, '..', '..', 'dist', 'factory.js');

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Sandbox {
  /** The throw-away root. It holds the home of the test, the node and the projects. */
  readonly root: string;
  readonly node: string;
  readonly env: Readonly<Record<string, string>>;
  /**
   * `input` is the text on the standard input of the program, and then the input ends. Without it, the input stays open.
   * `program` is a copy of the built program to run in its place.
   */
  run(
    args: readonly string[],
    options?: { cwd?: string; env?: Readonly<Record<string, string>>; input?: string; program?: string },
  ): Promise<RunResult>;
  git(cwd: string, args: readonly string[]): Promise<RunResult>;
  /**
   * Make a git work tree at `<root>/<name>`. With an origin, the work tree gets that remote, and a clone of the origin
   * (with or without the user part of the URL) works offline: it reads a bare repo of the sandbox.
   */
  makeProject(name: string, origin?: string): Promise<string>;
  read(path: string): Promise<string>;
  remove(): Promise<void>;
}

const exec = (
  command: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
  input?: string,
): Promise<RunResult> =>
  new Promise((resolve) => {
    const child = execFile(command, [...args], { cwd, env, encoding: 'utf8', timeout: scaled(60_000) }, (error, stdout, stderr) => {
      // A spawn error, a timeout or a signal has no numeric exit code. -1 is a value that no test expects.
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) {
      // A program that ends before it reads its input closes the pipe, and the write then fails. That is no fault of the test.
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input);
    }
  });

/** A step of the setup. The sandbox fails closed: a step that does not exit with 0 stops the setup of the test. */
const must = async (step: Promise<RunResult>, what: string): Promise<RunResult> => {
  const result = await step;
  if (result.code !== 0) throw new Error(`sandbox: ${what} failed (${result.code}): ${result.stderr}`);
  return result;
};

/** The variable that tells a program it runs inside tmux. A command of the sandbox never gets it. */
const TMUX_VARIABLE = 'TMUX';

export const withoutTmux = (values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([name]) => name !== TMUX_VARIABLE));

/**
 * The folder that holds the tmux socket of a sandbox. It is short, because a socket path has at most 103 bytes on macOS.
 * Every command of the sandbox gets it as TMUX_TMPDIR, so no command reaches the tmux server of the user.
 */
const tmuxDirOf = (root: string): string => join(root, 'tmux');

/** The socket of the tmux server of a sandbox. A tmux that gets TMUX_TMPDIR puts its socket below `tmux-<uid>`. */
export const tmuxSocketOf = (root: string): string => join(tmuxDirOf(root), `tmux-${process.getuid?.() ?? 0}`, 'default');

/** What the fake agent prints for `--version` in every sandbox: the oldest version that has the messages between sessions. */
export const FAKE_AGENT_VERSION = '2.1.224 (Claude Code)';

/**
 * Write a program `claude` that prints `version` and ends, in a new folder `name` of the sandbox, and return the folder. A
 * test puts the folder at the start of PATH to run `--version` against another version. No test runs the real program.
 */
export const writeFakeAgent = async (root: string, name: string, version: string): Promise<string> => {
  const folder = join(root, name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'claude'), `#!/bin/sh\necho '${version}'\n`);
  await chmod(join(folder, 'claude'), 0o755);
  return folder;
};

/** The notice that the yes flag prints: the change of the hook settings, with its target. */
const HOOK_NOTICE = /warning: This changes the settings of Claude Code in [^\n]*:\n(?: {2}[^\n]*\n)+/;

/** The text of stderr without the notice of the hook change. */
export const withoutHookNotice = (stderr: string): string => stderr.replace(HOOK_NOTICE, '');

export const homeTrustWarning = (home: string): string =>
  `warning: Run "claude" once in ${home} and choose "Yes, I trust this folder".\n`;

/** Init has no owner terminal channel in a piped sandbox. */
export const PREFIX_RECORD_NOTICE = 'warning: No owner prefix record was written. Run "factory guard confirm" in your terminal window to confirm the owner prefix.\n' +
  'warning: Every guard stays on. Run "factory guard set --all off" to turn the guards off.\n';

/** The exact own rules for the written sandbox paths and their real paths. */
export const ownDenyRules = async (box: Sandbox, folder: string): Promise<readonly string[]> => {
  const root = await realpath(box.root);
  const state = join(box.env['HOME'] ?? '', '.local', 'state', 'factory');
  const paths = [
    join(box.node, 'factory.yaml'),
    join(box.node, 'factory.local.yaml'),
    join(state, 'owner-records.json'),
    join(state, 'owner-decisions.json'),
    join(state, 'guard-records.json'),
    join(state, 'setup-acceptances.json'),
    join(state, 'apply-records.json'),
    join(folder, '.claude', 'settings.local.json'),
  ];
  return [...new Set(paths.flatMap((path) => [path, root + path.slice(box.root.length)]))].map((path) => `Edit(/${path})`);
};

const SANDBOX_PREFIX = 'factory-it-';
const OWNER_PID = 'owner.pid';
const SCAN_LIMIT = 65_536;
const SANDBOX_LIMIT = 1_024;
const openRoots = new Set<string>();

const hasCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code;

const removeRoot = async (root: string): Promise<void> => {
  const socket = tmuxSocketOf(root);
  let hasSocket = false;
  try {
    if (!(await lstat(root)).isDirectory() || !(await lstat(tmuxDirOf(root))).isDirectory() ||
        !(await lstat(dirname(socket))).isDirectory()) return;
    hasSocket = (await lstat(socket)).isSocket();
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) return;
  }
  if (hasSocket) {
    const result = spawnSync('tmux', ['-S', socket, 'kill-server'], {
      env: withoutTmux({ PATH: process.env['PATH'] ?? '', HOME: join(root, 'home'), LC_ALL: 'C', TMUX: process.env['TMUX'] ?? '' }),
      encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL',
    });
    if (result.status !== 0 && !(result.status === 1 && result.stderr?.trim() === `no server running on ${socket}`)) return;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  openRoots.delete(root);
};

export const removeOpenSandboxes = async (): Promise<void> => {
  await Promise.allSettled([...openRoots].map(removeRoot));
};

const deadOwner = async (root: string): Promise<boolean> => {
  const folder = await lstat(root);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.()) return false;
  const marker = await open(join(root, OWNER_PID), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let pid: number;
  try {
    const stat = await marker.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 11) return false;
    const { buffer, bytesRead } = await marker.read(Buffer.alloc(12), 0, 12, 0);
    const text = buffer.toString('latin1', 0, bytesRead);
    if (bytesRead !== stat.size || !/^[1-9]\d{0,9}\n?$/.test(text)) return false;
    pid = Number(text);
    if (pid > 0x7fffffff) return false;
  } finally {
    await marker.close();
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
};

/** Remove only sandboxes whose owners have stopped. Leave uncertain entries for a later run. */
export const removeDeadSandboxes = async (parent: string): Promise<void> => {
  try {
    const dir = await opendir(parent);
    const roots: string[] = [];
    try {
      for (let count = 0; count < SCAN_LIMIT && roots.length < SANDBOX_LIMIT; count++) {
        const entry = await dir.read();
        if (entry === null) break;
        if (entry.name.startsWith(SANDBOX_PREFIX) && entry.isDirectory()) roots.push(join(parent, entry.name));
      }
    } finally {
      await dir.close();
    }
    for (const root of roots) {
      if (await deadOwner(root).catch(() => false)) await removeRoot(root).catch(() => undefined);
    }
  } catch {
    // The tests can run without a sweep of the temporary folder.
  }
};

/**
 * True for a path below a folder `.git`. The entry `.git` itself is not below it, so a new work copy still shows.
 * A bare repo (a folder such as `web.git`) is not left out, so do not take the tree of a folder that holds one.
 */
const isInsideGit = (path: string): boolean => path.split(sep).slice(0, -1).includes('.git');

/**
 * Every path below a folder, as relative paths, without the paths below a folder `.git`. Git changes its own files at any
 * time (a background maintenance task makes and removes `objects/maintenance.lock`), so a tree with them is not stable.
 */
export const treeOf = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { recursive: true })).filter((path) => !isInsideGit(path)).sort();

/**
 * The places of the state repo that hold a text: its tracked files, its commits and the messages of its commits. A git step that
 * fails stops the test, so an empty list means that git searched each place.
 */
export const placesInStateRepo = async (box: Sandbox, text: string): Promise<readonly string[]> => {
  const git = (args: readonly string[]) => box.git(join(box.node, '.factory'), args);
  const holds = async (revisions: readonly string[]): Promise<boolean> => {
    const found = await git(['grep', '-q', '-F', '-e', text, ...revisions, '--']);
    if (found.code !== 0 && found.code !== 1) throw new Error(`git grep failed (${found.code}): ${found.stderr}`);
    return found.code === 0;
  };
  const commits = (await must(git(['rev-list', '--all']), 'git rev-list')).stdout.trim().split('\n');
  const messages = (await must(git(['log', '--all', '--format=%B']), 'git log')).stdout;
  return [
    ...(await holds([]) ? ['tracked files'] : []),
    ...(await holds(commits) ? ['commits'] : []),
    ...(messages.includes(text) ? ['messages'] : []),
  ];
};

/** A throw-away folder tree with its own HOME and git identity. The real HOME is never used. */
export const makeSandbox = async (): Promise<Sandbox> => {
  if (!existsSync(DIST)) throw new Error('dist/factory.js is missing: run "npm run build" first');
  const root = await mkdtemp(join(tmpdir(), SANDBOX_PREFIX));
  try {
    await writeFile(join(root, OWNER_PID), `${process.pid}\n`, { mode: 0o600 });
    openRoots.add(root);
    return await buildSandbox(root);
  } catch (cause) {
    await removeRoot(root);
    throw cause;
  }
};

/** The URL of a repo without the user part: `https://user:token@host/path` is `https://host/path`. */
const withoutUser = (url: string): string => url.replace(/^([a-z+]+:\/\/)[^@/]*@/, '$1');

/**
 * Serve the origin of a project from the disk. A bare repo with one commit takes the place of the host, and git
 * reads it for the URL of the origin and for the same URL without its user part. No test needs a network.
 */
const serveOrigin = async (
  root: string,
  env: Readonly<Record<string, string>>,
  name: string,
  origin: string,
): Promise<void> => {
  const flat = name.replace(/[^A-Za-z0-9_.-]/g, '-');
  const bare = join(root, 'origins', `${flat}.git`);
  const seed = join(root, 'origin-seeds', flat);
  await mkdir(bare, { recursive: true });
  await mkdir(seed, { recursive: true });
  await must(exec('git', ['init', '-q', '--bare', '-b', 'main'], bare, env), 'git init --bare');
  await must(exec('git', ['init', '-q', '-b', 'main'], seed, env), 'git init (origin seed)');
  await must(exec('git', ['commit', '--allow-empty', '-q', '-m', 'first'], seed, env), 'git commit (origin seed)');
  await must(exec('git', ['push', '-q', bare, 'main'], seed, env), 'git push (origin seed)');
  for (const url of new Set([origin, withoutUser(origin)])) {
    await must(exec('git', ['config', '--global', '--add', `url.${bare}.insteadOf`, url], root, env), 'git config insteadOf');
  }
};

const buildSandbox = async (root: string): Promise<Sandbox> => {
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  await mkdir(tmuxDirOf(root), { recursive: true });
  await writeFile(
    join(home, '.gitconfig'),
    '[user]\n\tname = Test Owner\n\temail = test.owner@example.com\n[init]\n\tdefaultBranch = main\n',
  );
  const agentFolder = await writeFakeAgent(root, 'agent-bin', FAKE_AGENT_VERSION);
  const env: Record<string, string> = {
    PATH: `${agentFolder}:${process.env['PATH'] ?? ''}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GH_CONFIG_DIR: join(home, 'gh'),
    LANG: 'C',
    NO_COLOR: '1',
    npm_config_cache: join(home, 'npm-cache'),
    TMUX_TMPDIR: tmuxDirOf(root),
    // Git reads a local path only. A served origin is a local path after its insteadOf rewrite, which runs before this check.
    GIT_ALLOW_PROTOCOL: 'file',
    // Even when the protocol check is off, git starts no ssh, because ssh reads the keys of the real home folder.
    GIT_SSH_COMMAND: 'false',
    GIT_TERMINAL_PROMPT: '0',
  };
  return {
    root,
    node: join(root, 'node'),
    env,
    // Caller tests can set TMUX_PANE, but cannot select a different server.
    run: (args, options) =>
      exec('node', [options?.program ?? DIST, ...args], options?.cwd ?? root,
        withoutTmux({ ...env, ...options?.env, TMUX_TMPDIR: tmuxDirOf(root) }), options?.input),
    git: (cwd, args) => exec('git', args, cwd, env),
    makeProject: async (name, origin) => {
      const path = join(root, name);
      await mkdir(path, { recursive: true });
      await must(exec('git', ['init', '-q', '-b', 'main'], path, env), 'git init');
      if (origin !== undefined) {
        await must(exec('git', ['remote', 'add', 'origin', origin], path, env), 'git remote add');
        await serveOrigin(root, env, name, origin);
      }
      return path;
    },
    read: (path) => readFile(path, 'utf8'),
    remove: () => removeRoot(root),
  };
};
