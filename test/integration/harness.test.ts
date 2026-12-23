import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { makeSandbox, removeDeadSandboxes, removeOpenSandboxes, tmuxSocketOf, treeOf, withoutTmux } from './harness.js';

afterAll(removeOpenSandboxes);

/** The longest path that a socket can have on macOS: the field is 104 bytes, and the last byte is the end of the string. */
const MAX_SOCKET_PATH_BYTES = 103;

/** A tmux that records the two variables which decide the server, and then reports that no session runs. */
const probeTmux = (seen: string): string =>
  ['#!/bin/sh', `printf '%s|%s' "\${TMUX_TMPDIR-unset}" "\${TMUX-unset}" > '${seen}'`, 'exit 1', ''].join('\n');

describe('the sandbox of the integration tests', () => {
  it('records the owner process and removes its folder for remove()', async () => {
    const box = await makeSandbox();
    expect(await readFile(join(box.root, 'owner.pid'), 'utf8').catch(() => null)).toBe(`${process.pid}\n`);
    expect(existsSync(box.root)).toBe(true);
    await box.remove();
    expect(existsSync(box.root)).toBe(false);
  });

  it('removes every open sandbox for removeOpenSandboxes(), also when a test never called remove()', async () => {
    const first = await makeSandbox();
    const second = await makeSandbox();
    await second.remove();
    await removeOpenSandboxes();
    expect(existsSync(first.root)).toBe(false);
    expect(existsSync(second.root)).toBe(false);
  });

  it('does nothing when no sandbox is open', async () => {
    await removeOpenSandboxes();
    await expect(removeOpenSandboxes()).resolves.toBeUndefined();
  });

  it('keeps the home of the sandbox inside its root, so one removal clears the home and the folders below it', async () => {
    const box = await makeSandbox();
    expect(box.env['HOME']?.startsWith(box.root)).toBe(true);
    expect(box.node.startsWith(box.root)).toBe(true);
    await box.remove();
    expect(existsSync(box.env['HOME'] ?? '')).toBe(false);
  });
});

const tmuxAt = (socket: string, ...args: string[]) => spawnSync('tmux', ['-S', socket, ...args], {
  env: withoutTmux({ PATH: process.env['PATH'] ?? '', HOME: dirname(socket) }), timeout: 2_000, killSignal: 'SIGKILL',
});
const hasTmux = spawnSync('tmux', ['-V'], { timeout: 2_000, killSignal: 'SIGKILL' }).status === 0;
const endedPid = () => {
  const child = spawnSync('/usr/bin/true', [], { timeout: 2_000, killSignal: 'SIGKILL' });
  expect(child.status).toBe(0);
  return child.pid;
};

it.skipIf(!hasTmux).each(['dead', 'live', 'missing', 'EPERM', 'invalid', 'unreadable', 'pid link', 'root link', 'other owner', 'socket folder link'] as const)(
  'cleans up only a sandbox with a proven dead owner and an own socket: %s', async (owner) => {
    const parent = await mkdtemp(join(tmpdir(), 'h-'));
    const root = join(parent, owner === 'root link' ? 'actual' : 'factory-it-a');
    const socket = tmuxSocketOf(owner === 'socket folder link' ? join(parent, 'other') : root);
    const pidPath = join(root, 'owner.pid');
    try {
      expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(MAX_SOCKET_PATH_BYTES);
      await mkdir(dirname(socket), { recursive: true });
      if (owner === 'root link') await symlink(root, join(parent, 'factory-it-a'));
      if (owner === 'socket folder link') {
        await mkdir(root);
        await symlink(join(parent, 'other', 'tmux'), join(root, 'tmux'));
      }
      if (owner !== 'missing') {
        const pid = owner === 'live' || owner === 'EPERM' ? process.pid : endedPid();
        const path = owner === 'pid link' ? join(parent, 'pid') : pidPath;
        await writeFile(path, owner === 'invalid' ? 'not a pid' : `${pid}\n`, { mode: owner === 'unreadable' ? 0 : 0o600 });
        if (owner === 'pid link') await symlink(path, pidPath);
      }
      expect(tmuxAt(socket, '-f', '/dev/null', 'new-session', '-d').status).toBe(0);
      if (owner === 'EPERM') vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
      if (owner === 'other owner' && process.getuid !== undefined) vi.spyOn(process, 'getuid').mockReturnValue(process.getuid() + 1);
      await removeDeadSandboxes(parent);
      expect(existsSync(root)).toBe(owner !== 'dead');
      expect(tmuxAt(socket, 'has-session').status).toBe(owner === 'dead' ? 1 : 0);
    } finally {
      vi.restoreAllMocks();
      if (existsSync(socket)) expect(tmuxAt(socket, 'kill-server').status).toBe(0);
      await rm(parent, { recursive: true, force: true });
    }
  },
);

it.skipIf(!hasTmux)('keeps a socket after a tmux timeout and cleans up the other sandbox', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'h-'));
  const root = join(parent, 'factory-it-a');
  const other = join(parent, 'factory-it-b');
  const socket = tmuxSocketOf(root);
  const seen = join(root, 'home', 'seen');
  try {
    const pid = `${endedPid()}\n`;
    await mkdir(dirname(socket), { recursive: true });
    await mkdir(dirname(seen));
    await mkdir(dirname(tmuxSocketOf(other)), { recursive: true });
    for (const folder of [root, other]) await writeFile(join(folder, 'owner.pid'), pid);
    await writeFile(tmuxSocketOf(other), 'not a socket');
    expect(tmuxAt(socket, '-f', '/dev/null', 'new-session', '-d').status).toBe(0);
    await writeFile(join(parent, 'tmux'), '#!/bin/sh\nprintf "%s\\n" "${TMUX-unset}" "$@" > "$HOME/seen"\nexec /bin/sleep 20\n', { mode: 0o700 });
    vi.stubEnv('PATH', parent);
    vi.stubEnv('TMUX', 'another-server');
    const start = Date.now();
    await removeDeadSandboxes(parent);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(await readFile(seen, 'utf8')).toBe(`unset\n-S\n${socket}\nkill-server\n`);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(socket)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    if (existsSync(socket)) expect(tmuxAt(socket, 'kill-server').status).toBe(0);
    await rm(parent, { recursive: true, force: true });
  }
});

it('removes a dead sandbox with no socket when tmux is absent', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'h-'));
  const root = join(parent, 'factory-it-a');
  try {
    await mkdir(root);
    await writeFile(join(root, 'owner.pid'), `${endedPid()}\n`);
    vi.stubEnv('PATH', parent);
    await removeDeadSandboxes(parent);
    expect(existsSync(root)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(parent, { recursive: true, force: true });
  }
});

it('limits the number of entries in one sweep', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'h-'));
  try {
    const pid = `${endedPid()}\n`;
    for (let n = 0; n < 1_025; n++) {
      const root = join(parent, `factory-it-${n}`);
      await mkdir(root);
      await writeFile(join(root, 'owner.pid'), pid);
    }
    await removeDeadSandboxes(parent);
    expect((await readdir(parent)).length).toBe(1);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

it.skipIf(!hasTmux).each([false, true])('removes an open sandbox after its server ends (already stopped: %s)', async (stopped) => {
  const box = await makeSandbox();
  const socket = tmuxSocketOf(box.root);
  let serverStopped = false;
  try {
    await mkdir(dirname(socket), { recursive: true });
    expect(tmuxAt(socket, '-f', '/dev/null', 'new-session', '-d').status).toBe(0);
    vi.stubEnv('PATH', box.root);
    await removeOpenSandboxes();
    expect(existsSync(socket)).toBe(true);
    vi.unstubAllEnvs();
    if (stopped) {
      await link(socket, `${socket}-copy`);
      expect(tmuxAt(socket, 'kill-server').status).toBe(0);
      serverStopped = true;
      await rename(`${socket}-copy`, socket);
    }
    await removeOpenSandboxes();
    expect(existsSync(box.root)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    if (!serverStopped && existsSync(socket)) tmuxAt(socket, 'kill-server');
    await box.remove();
  }
});

describe('the folder tree of a test', () => {
  // Issue 64: background git maintenance makes and removes .git/objects/maintenance.lock at any time. The tree must not show it.
  it('stays the same when git makes or removes a file below a .git folder', async () => {
    const box = await makeSandbox();
    // No commit here: a commit can start a background maintenance task that uses the same lock file as this test.
    const web = await box.makeProject('web');
    const before = await treeOf(box.root);

    await writeFile(join(web, '.git', 'objects', 'maintenance.lock'), '');
    expect(await treeOf(box.root)).toEqual(before);
    await rm(join(web, '.git', 'objects', 'maintenance.lock'), { force: true });
    expect(await treeOf(box.root)).toEqual(before);
    await box.remove();
  });

  it('shows a new file or folder outside a .git folder, and the .git entry of a new work copy', async () => {
    const box = await makeSandbox();
    const web = await box.makeProject('web');
    expect((await box.git(web, ['commit', '--allow-empty', '-q', '-m', 'first'])).code).toBe(0);
    const before = await treeOf(box.root);

    await writeFile(join(web, 'notes.txt'), 'new\n');
    const copy = join(box.root, 'copies', 'alpha');
    expect((await box.git(web, ['worktree', 'add', '-q', '-b', 'worker/alpha', copy])).code).toBe(0);
    const added = (await treeOf(box.root)).filter((path) => !before.includes(path));
    expect(added).toEqual(['copies', 'copies/alpha', 'copies/alpha/.git', 'web/notes.txt']);
    await box.remove();
  });
});

describe('the offline origins of the sandbox', () => {
  it('serves the origin of a project from the disk, with and without the user part of the URL', async () => {
    const box = await makeSandbox();
    await box.makeProject('web', 'git@github.com:acme/web.git');
    await box.makeProject('api', 'https://deploy@github.com/acme/api.git');

    const scp = await box.git(box.root, ['clone', '-q', 'git@github.com:acme/web.git', join(box.root, 'clone-web')]);
    const withUser = await box.git(box.root, ['clone', '-q', 'https://deploy@github.com/acme/api.git', join(box.root, 'clone-api')]);
    const withoutUser = await box.git(box.root, ['clone', '-q', 'https://github.com/acme/api.git', join(box.root, 'clone-api-bare')]);

    expect({ scp: scp.code, withUser: withUser.code, withoutUser: withoutUser.code }).toEqual({ scp: 0, withUser: 0, withoutUser: 0 });
    await box.remove();
  });

  it('refuses a clone of an https URL that the sandbox does not serve, with no network', async () => {
    const box = await makeSandbox();
    const result = await box.git(box.root, ['clone', '-q', 'https://host.invalid/acme/other.git', join(box.root, 'clone-other')]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("transport 'https' not allowed");
    expect(existsSync(join(box.root, 'clone-other'))).toBe(false);
    await box.remove();
  });

  it('refuses a clone of an ssh URL that the sandbox does not serve, so no key of the real home is used', async () => {
    const box = await makeSandbox();
    const result = await box.git(box.root, ['clone', '-q', 'git@host.invalid:acme/other.git', join(box.root, 'clone-other')]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("transport 'ssh' not allowed");
    await box.remove();
  });

  it('stops the setup when a git step fails', async () => {
    const box = await makeSandbox();
    const locked = join(box.root, 'locked');
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o500);
    await expect(box.makeProject('locked')).rejects.toThrow(/sandbox: git init failed/);
    await chmod(locked, 0o700);
    await box.remove();
  });
});

describe('the tmux isolation of the sandbox', () => {
  it('gives every command a tmux folder inside the sandbox that exists, and no TMUX variable', async () => {
    const box = await makeSandbox();
    expect(box.env['TMUX_TMPDIR']?.startsWith(`${box.root}/`)).toBe(true);
    expect(existsSync(box.env['TMUX_TMPDIR'] ?? '')).toBe(true);
    expect(box.env['TMUX']).toBeUndefined();
    await box.remove();
  });

  it('keeps the socket path of the tmux server below the limit of macOS', async () => {
    const box = await makeSandbox();
    const socket = tmuxSocketOf(box.root);
    expect(socket.startsWith(`${box.env['TMUX_TMPDIR']}/`)).toBe(true);
    expect({ socket, bytes: Buffer.byteLength(socket) <= MAX_SOCKET_PATH_BYTES }).toEqual({ socket, bytes: true });
    await box.remove();
  });

  it('reaches tmux with the folder of the sandbox, also when the caller sets TMUX', async () => {
    const box = await makeSandbox();
    const bin = join(box.root, 'bin');
    const seen = join(box.root, 'seen');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'tmux'), probeTmux(seen));
    await chmod(join(bin, 'tmux'), 0o755);
    expect((await box.run(['init', '--yes', '--home', box.node, '--name', 'demo', '--owner-name', 'Test Owner'])).code).toBe(0);

    const dry = await box.run(['start', '--home', box.node, '--dry-run'], {
      env: { PATH: `${bin}:${box.env['PATH'] ?? ''}`, TMUX: '/somewhere/else,1,0' },
    });
    expect(dry.code).toBe(0);
    expect(await box.read(seen)).toBe(`${box.env['TMUX_TMPDIR']}|unset`);
    await box.remove();
  });
});
