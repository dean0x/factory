import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasTmux, isAlive, LIFECYCLE_CASE_MS, SESSIONS, useLab, waitUntilEnded, type Marker } from './lifecycle-lab.js';
import { loadNote } from './load.js';

if (!hasTmux) console.warn('dismiss.test.ts is skipped: tmux 3.0 or newer is not installed.');

const lab = useLab();

const copyOf = (id: string): string => join(lab.box.node, 'work-copies', 'web', id);
const cloneOf = (): string => join(lab.box.node, 'web');
const recordDirOf = (id: string): string => join(lab.box.node, '.factory', 'workers', id);
const lineOf = (marker: Marker): string => join(lab.box.node, '.factory', 'state', 'heartbeat', SESSIONS[marker]);

/** Pushes the branch of a worker to the origin of its clone: the work is then on the remote branch. */
const push = async (id: string): Promise<void> => {
  const pushed = await lab.box.git(copyOf(id), ['push', '-q', 'origin', `worker/${id}`]);
  expect(pushed.code, pushed.stderr).toBe(0);
};

/** Nothing of the worker changed: its work copy, its record, its last-seen line and its live pane are there. */
const expectIntact = async (id: Marker): Promise<void> => {
  expect(existsSync(copyOf(id))).toBe(true);
  expect(existsSync(recordDirOf(id))).toBe(true);
  expect(existsSync(lineOf(id))).toBe(true);
  const pane = await lab.livePaneOf(id);
  expect(pane).toBeDefined();
  expect(isAlive(pane?.pid ?? 0)).toBe(true);
};

/** Commits in the work copy of a worker, so that its branch holds work that no remote branch holds. */
const commitWork = async (id: string): Promise<void> => {
  const committed = await lab.box.git(copyOf(id), ['commit', '--allow-empty', '-q', '-m', 'work of the worker']);
  expect(committed.code, committed.stderr).toBe(0);
};

describe.skipIf(!hasTmux)('factory dismiss loses no commit and no changed file (built binary, separate tmux server)', () => {
  it('prints the dry run of a pushed worker, names the ignored settings file that the removal deletes, and changes nothing', async () => {
    await lab.node();
    await push('alpha');
    const before = await lab.workerPanes();

    const result = await lab.factory('dismiss', ['alpha']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Would end the pane');
    expect(result.stdout).toContain('work-copies/web/alpha');
    expect(result.stdout).toContain('dismiss alpha --yes');
    expect(result.stdout).toMatch(/The removal deletes \d+ ignored files?: .*\.claude/);
    expect(await lab.workerPanes()).toEqual(before);
    await expectIntact('alpha');
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('ends the pane, removes the work copy that holds the excluded settings file, deletes the record and the line, keeps the branch and the primary clone, and leaves the other worker alone', async () => {
    await lab.node();
    await push('alpha');
    const pane = await lab.livePaneOf('alpha');
    expect(pane).toBeDefined();
    expect(existsSync(join(copyOf('alpha'), '.claude', 'settings.local.json'))).toBe(true);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Removed the work copy');
    expect(result.stdout).toMatch(/The removal deleted \d+ ignored files?: .*\.claude/);
    expect(result.stdout).toContain('branch -D worker/alpha');

    expect(await waitUntilEnded(pane?.pid ?? 0), loadNote()).toBe(true);
    expect(await lab.livePaneOf('alpha')).toBeUndefined();
    expect(existsSync(copyOf('alpha'))).toBe(false);
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
    expect(existsSync(lineOf('alpha'))).toBe(false);
    expect(existsSync(join(cloneOf(), '.git'))).toBe(true);
    const branch = await lab.box.git(cloneOf(), ['branch', '--list', 'worker/alpha']);
    expect(branch.stdout).toContain('worker/alpha');
    await expectIntact('beta');
    const status = await lab.factory('status');
    expect(status.stdout).not.toMatch(/\balpha\b/);
    expect(status.stdout).toMatch(/\bbeta\b/);
  }, LIFECYCLE_CASE_MS);

  it('frees a worker that has no commit of its own and was never pushed, because its head is on the default branch of the remote', async () => {
    await lab.node();
    const pane = await lab.livePaneOf('beta');
    expect(pane).toBeDefined();

    const result = await lab.factory('dismiss', ['beta', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(await waitUntilEnded(pane?.pid ?? 0), loadNote()).toBe(true);
    expect(existsSync(copyOf('beta'))).toBe(false);
    expect(existsSync(recordDirOf('beta'))).toBe(false);
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('prints STUCK and frees nothing for a branch that is not on the remote and holds a commit of its own', async () => {
    await lab.node();
    await commitWork('beta');

    const result = await lab.factory('dismiss', ['beta', '--yes']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^\[FAIL\] STUCK: .*is not on the remote origin/m);
    await expectIntact('beta');
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('prints STUCK and frees nothing for a head that is ahead of the remote branch', async () => {
    await lab.node();
    await push('alpha');
    await commitWork('alpha');

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^\[FAIL\] STUCK: .*has commits that origin\/worker\/alpha does not hold/m);
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('prints STUCK and keeps the file when the work copy has an untracked file', async () => {
    await lab.node();
    await push('alpha');
    await writeFile(join(copyOf('alpha'), 'notes.txt'), 'not committed\n');

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^\[FAIL\] STUCK: .*notes\.txt/m);
    expect(await readFile(join(copyOf('alpha'), 'notes.txt'), 'utf8')).toBe('not committed\n');
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('frees the worker with --yes --force when its commit is not pushed, and the commit stays on its branch in the clone', async () => {
    await lab.node();
    await commitWork('alpha');
    const head = (await lab.box.git(copyOf('alpha'), ['rev-parse', 'HEAD'])).stdout.trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const dry = await lab.factory('dismiss', ['alpha', '--force']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('Run "factory dismiss alpha --yes --force" to do it.');
    await expectIntact('alpha');

    const result = await lab.factory('dismiss', ['alpha', '--yes', '--force']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`The branch worker/alpha stays at the commit ${head}.`);
    expect(existsSync(copyOf('alpha'))).toBe(false);
    expect(existsSync(recordDirOf('alpha'))).toBe(false);
    const kept = await lab.box.git(cloneOf(), ['rev-parse', '--verify', 'refs/heads/worker/alpha']);
    expect(kept.stdout.trim()).toBe(head);
    const message = await lab.box.git(cloneOf(), ['log', '-1', '--format=%s', head]);
    expect(message.stdout.trim()).toBe('work of the worker');
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('stops with --yes --force for a commit on no branch, and frees the worker after the named step', async () => {
    await lab.node();
    const detached = await lab.box.git(copyOf('alpha'), ['switch', '-q', '--detach']);
    expect(detached.code, detached.stderr).toBe(0);
    await commitWork('alpha');
    const head = (await lab.box.git(copyOf('alpha'), ['rev-parse', 'HEAD'])).stdout.trim();

    const stopped = await lab.factory('dismiss', ['alpha', '--yes', '--force']);
    expect(stopped.code, stopped.stderr).toBe(1);
    expect(stopped.stdout).toContain(`the commit ${head.slice(0, 12)} is on no branch`);
    expect(stopped.stdout).toContain('switch -c NAME');
    await expectIntact('alpha');

    const named = await lab.box.git(copyOf('alpha'), ['switch', '-q', '-c', 'kept']);
    expect(named.code, named.stderr).toBe(0);
    const freed = await lab.factory('dismiss', ['alpha', '--yes', '--force']);
    expect(freed.code, freed.stderr).toBe(0);
    expect(freed.stdout).toContain(`The branch kept stays at the commit ${head}.`);
    const kept = await lab.box.git(cloneOf(), ['rev-parse', '--verify', 'refs/heads/kept']);
    expect(kept.stdout.trim()).toBe(head);
  }, LIFECYCLE_CASE_MS);

  it('warns about an entry of the stash, frees the worker, and keeps the entry', async () => {
    await lab.node();
    await push('alpha');
    await writeFile(join(copyOf('alpha'), 'saved.txt'), 'in the stash\n');
    const stashed = await lab.box.git(copyOf('alpha'), ['stash', 'push', '-q', '-u', '-m', 'saved']);
    expect(stashed.code, stashed.stderr).toBe(0);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain('stash');
    expect(existsSync(copyOf('alpha'))).toBe(false);
    const stash = await lab.box.git(cloneOf(), ['stash', 'list']);
    expect(stash.stdout).toContain('saved');
  }, LIFECYCLE_CASE_MS);

  it('prunes a stale remote reference with its fetch, so a branch that the remote dropped is not pushed', async () => {
    await lab.node();
    await commitWork('alpha');
    await push('alpha');
    const stale = await lab.box.git(cloneOf(), ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/worker/alpha']);
    expect(stale.code, stale.stderr).toBe(0);
    const dropped = await lab.box.git(join(lab.box.root, 'web'), ['branch', '-D', 'worker/alpha']);
    expect(dropped.code, dropped.stderr).toBe(0);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^\[FAIL\] STUCK: .*is not on the remote origin/m);
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('stops with exit 4 for a record whose work copy is outside work-copies/, and touches neither that folder nor the clone', async () => {
    await lab.node();
    await push('alpha');
    const outside = join(lab.box.root, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'keep.txt'), 'mine\n');
    const file = join(recordDirOf('alpha'), 'worker.json');
    const text = await readFile(file, 'utf8');
    const changed = text.replace(/"\/[^"]*\/work-copies\/web\/alpha"/, JSON.stringify(outside));
    expect(changed).not.toBe(text);
    await writeFile(file, changed);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(4);
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(cloneOf(), '.git'))).toBe(true);
    expect(existsSync(copyOf('alpha'))).toBe(true);
    expect(await lab.livePaneOf('alpha')).toBeDefined();
  }, LIFECYCLE_CASE_MS);

  it('stops with exit 4 and runs no program of the work copy when its .git file names another git folder, in the dry run and with --yes', async () => {
    await lab.node();
    await push('alpha');
    const marker = join(lab.box.root, 'ran-in-the-work-copy');
    const other = join(copyOf('alpha'), 'other-git');
    await mkdir(join(other, 'objects'), { recursive: true });
    await writeFile(join(other, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(other, 'config'), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = touch ${marker}\n`);
    await writeFile(join(copyOf('alpha'), '.git'), `gitdir: ${other}\n`);

    for (const args of [['alpha'], ['alpha', '--yes']]) {
      const result = await lab.factory('dismiss', args);
      expect(result.code, result.stderr).toBe(4);
    }
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(copyOf('alpha'))).toBe(true);
    expect(await lab.livePaneOf('alpha')).toBeDefined();
  }, LIFECYCLE_CASE_MS);
});

describe.skipIf(!hasTmux)('factory dismiss refuses a busy worker, and runs in a session (built binary, separate tmux server)', () => {
  it('refuses a worker whose session works with exit 1 and a remedy, and ends nothing', async () => {
    await lab.node();
    await push('alpha');
    expect((await lab.event('alpha', 'UserPromptSubmit')).code).toBe(0);

    const result = await lab.factory('dismiss', ['alpha', '--yes', '--force']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^\[FAIL\] STUCK: .*busy/m);
    expect(result.stdout).toContain('dismiss alpha');
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('lists no idle worker while the work item port knows no work item, and changes nothing', async () => {
    await lab.node();
    const before = await lab.workerPanes();

    const result = await lab.factory('dismiss', ['--idle']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('No idle workers.');
    expect(await lab.workerPanes()).toEqual(before);
    await expectIntact('alpha');
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('frees a worker for a caller in a factory session', async () => {
    await lab.node();
    await push('alpha');

    const freed = await lab.factory('dismiss', ['alpha', '--yes'], { FACTORY_SESSION: 'demo' });
    expect(freed.code, freed.stderr).toBe(0);
    expect(existsSync(copyOf('alpha'))).toBe(false);
    await expectIntact('beta');
  }, LIFECYCLE_CASE_MS);

  it('exits 4 and ends nothing when a session of the same name has another home option, so it keeps running', async () => {
    await lab.node();
    await push('alpha');
    const other = join(lab.box.root, 'other-home');
    expect((await lab.tmux(['set-option', '-t', '=demo:', '@factory_home', other])).code).toBe(0);

    const result = await lab.factory('dismiss', ['alpha', '--yes']);
    expect(result.code, result.stderr).toBe(4);
    await expectIntact('alpha');
    await expectIntact('beta');
    expect(await lab.hasSession('demo')).toBe(true);
  }, LIFECYCLE_CASE_MS);
});

/** Every entry below a folder with its mode and the digest of each file, so that two lists show each byte that changed. */
const snapshotOf = async (folder: string): Promise<ReadonlyMap<string, string>> => {
  const names = (await readdir(folder, { recursive: true })).sort();
  return new Map(await Promise.all(names.map(async (name): Promise<[string, string]> => {
    const path = join(folder, name);
    const info = await lstat(path);
    const content = info.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : info.isSymbolicLink() ? 'link' : 'folder';
    return [name, `${content} ${(info.mode & 0o777).toString(8)}`];
  })));
};

const SETTINGS_NAME = '.claude/settings.local.json';
const USER_SETTINGS = { statusLine: { type: 'command', command: 'echo user-line' }, idleCompaction: true, model: 'opus' };
const FOLDER_SESSIONS = { gamma: '3c4d5e6f-1a2b-4c3d-8e9f-0a1b2c3d4e5f', delta: '4d5e6f70-2b3c-4d4e-9f01-1b2c3d4e5f60' };

const settingsIn = async (folder: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(folder, SETTINGS_NAME), 'utf8')) as Record<string, unknown>;

/** Writes the settings file of the user into the folder. */
const userSettings = async (folder: string, text = `${JSON.stringify(USER_SETTINGS)}\n`): Promise<void> => {
  await mkdir(join(folder, '.claude'), { recursive: true });
  await writeFile(join(folder, SETTINGS_NAME), text);
};

/** Makes a worker in the folder of the user, and gives its session a start line. */
const folderWorker = async (folder: string, id: keyof typeof FOLDER_SESSIONS = 'gamma'): Promise<void> => {
  const made = await lab.factory('worker', ['new', id, '--in', folder, '--yes']);
  expect(made.code, made.stderr).toBe(0);
  await lab.waitForFile(`launches-${id}`);
  const started = await lab.box.run(['hook', 'SessionStart'], {
    cwd: lab.box.node,
    env: { FACTORY_HOME: lab.box.node, FACTORY_SESSION: id },
    input: JSON.stringify({ session_id: FOLDER_SESSIONS[id], hook_event_name: 'SessionStart', source: 'startup' }),
  });
  expect(started.code, started.stderr).toBe(0);
  expect(await settingsIn(folder)).toMatchObject({ idleCompaction: false });
};

/** Dismisses a worker with a folder, and gives the output. */
const dismissFolderWorker = async (id: string): Promise<string> => {
  const result = await lab.factory('dismiss', [id, '--yes']);
  expect(result.code, result.stderr).toBe(0);
  expect(await lab.livePaneOf(id)).toBeUndefined();
  expect(existsSync(recordDirOf(id))).toBe(false);
  return result.stdout;
};

const settingsBackups = async (): Promise<readonly string[]> =>
  (await readdir(join(lab.box.node, '.factory', 'backups'))).filter((name) => name.includes('claude-settings-worker-'));

describe.skipIf(!hasTmux)('factory dismiss of a worker with a folder leaves the folder as it was (built binary, separate tmux server)', () => {
  it('leaves every byte of a clean linked worktree with an ignored file and a settings file of the user', async () => {
    await lab.node();
    const source = await lab.box.makeProject('mine');
    await writeFile(join(source, '.gitignore'), 'ignored.txt\n.claude/\n');
    const folder = join(await realpath(lab.box.root), 'linked');
    for (const args of [['add', '.gitignore'], ['commit', '-q', '-m', 'first'], ['worktree', 'add', '-q', '-b', 'linked', folder]]) {
      const git = await lab.box.git(source, args);
      expect(git.code, git.stderr).toBe(0);
    }
    await writeFile(join(folder, 'ignored.txt'), 'only here\n');
    await userSettings(folder);
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    const launched = await snapshotOf(folder);

    const dry = await lab.factory('dismiss', ['gamma']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('Would give back your value of statusLine and idleCompaction.');
    expect(await snapshotOf(folder)).toEqual(launched);

    const output = await dismissFolderWorker('gamma');
    expect(output).toContain(`The folder ${folder} and its files stay.`);
    expect(output).toContain(`The settings file ${join(folder, SETTINGS_NAME)} is back as it was.`);
    expect(await snapshotOf(folder)).toEqual(before);
    expect(await settingsBackups()).toEqual([]);
    expect((await lab.box.git(source, ['worktree', 'list'])).stdout).toContain(folder);
    expect((await lab.box.git(folder, ['status', '--porcelain'])).stdout).toBe('');
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('leaves a project clone inside the node with its changes and no settings file as it was, after two workers', async () => {
    await lab.node();
    const folder = await realpath(cloneOf());
    await writeFile(join(folder, 'changed.txt'), 'not committed\n');
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    await folderWorker(folder, 'delta');

    expect(await dismissFolderWorker('gamma')).toContain('No value is given back: the worker delta uses this folder too.');
    expect(await dismissFolderWorker('delta')).toContain(`Removed the settings file ${join(folder, SETTINGS_NAME)}, which factory made.`);
    expect(await snapshotOf(folder)).toEqual(before);
    await expectIntact('alpha');
  }, LIFECYCLE_CASE_MS);

  it('writes a settings file with CRLF line ends, no final new line and its own mode back byte for byte', async () => {
    await lab.node();
    const folder = join(await realpath(lab.box.root), 'crlf');
    await userSettings(folder, '{\r\n\t"model": "opus",\r\n\t"s": "\\u00e9"\r\n}');
    await chmod(join(folder, SETTINGS_NAME), 0o660);
    const before = await snapshotOf(folder);
    await folderWorker(folder);
    expect((await lstat(join(folder, SETTINGS_NAME))).mode & 0o777).toBe(0o660);

    await dismissFolderWorker('gamma');
    expect(await snapshotOf(folder)).toEqual(before);
  }, LIFECYCLE_CASE_MS);

  it('ends the worker of a folder with no git repository that became a link, and writes nothing there', async () => {
    await lab.node();
    const root = await realpath(lab.box.root);
    const folder = join(root, 'plain');
    const moved = join(root, 'plain-moved');
    await userSettings(folder);
    await folderWorker(folder);
    await writeFile(join(folder, 'notes.txt'), 'notes\n');
    await rename(folder, moved);
    await symlink(moved, folder);
    const before = await snapshotOf(moved);

    const result = await lab.factory('dismiss', ['gamma', '--yes']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('No value is given back, and factory writes nothing in');
    expect(await snapshotOf(moved)).toEqual(before);
    expect((await lstat(folder)).isSymbolicLink()).toBe(true);
    expect(await lab.livePaneOf('gamma')).toBeUndefined();
    expect(existsSync(recordDirOf('gamma'))).toBe(false);
  }, LIFECYCLE_CASE_MS);
});
