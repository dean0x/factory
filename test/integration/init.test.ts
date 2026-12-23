import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { denyMatches } from '../helpers/deny-list.js';
import { captureSink } from '../helpers/sink.js';
import { parseBlocks, verifyBlock } from '../../src/blocks/managed.js';
import { expectShortOutput } from '../helpers/short-output.js';
import { runInTerminal, scriptGate, type Exchange } from './fake-terminal.js';
import { DIST, FAKE_AGENT_VERSION, homeTrustWarning, makeSandbox, removeOpenSandboxes, PREFIX_RECORD_NOTICE, withoutHookNotice, type Sandbox } from './harness.js';
import { scaled } from './load.js';

const gate = scriptGate();
if (gate === 'skip') console.warn('The case of init.test.ts that needs a fake terminal is skipped: the program script is not installed.');

/** The bounds of a run in the fake terminal: the wait for one prompt, the whole run, and the time limit of the case. */
const PROMPT_MS = scaled(15_000);
const TOTAL_MS = scaled(90_000);
const CASE_MS = scaled(120_000);

let box: Sandbox;

beforeEach(async () => {
  box = await makeSandbox();
});

afterEach(async () => {
  await box.remove();
});

afterAll(removeOpenSandboxes);

/** A lock file that another command holds. Its time is one hour ahead, so host latency under load never makes it stale during the test. */
const writeHeldLock = async (lock: string): Promise<void> => {
  await writeFile(lock, '1\n');
  const ahead = new Date(Date.now() + 3_600_000);
  await utimes(lock, ahead, ahead);
};

/** The built binary has no terminal window, so a run that writes the hook settings needs the yes flag. */
const initArgs = (extra: readonly string[] = []): string[] => [
  'init',
  '--yes',
  '--home',
  box.node,
  '--name',
  'demo',
  '--owner-name',
  'Test Owner',
  ...extra,
];

const withoutYes = (args: readonly string[]): string[] => args.filter((arg) => arg !== '--yes');

/** Use real dependencies and a scratch home, with one observed file or Git boundary. */
const runWithDeps = async (args: readonly string[], stateHome: string, wrap: (deps: Deps) => Deps) => {
  for (const name of ['FACTORY_HOME', 'FACTORY_SESSION', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'TMUX', 'TMUX_PANE']) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries({ ...box.env, XDG_STATE_HOME: stateHome })) vi.stubEnv(name, value);
  try {
    const sink = captureSink();
    const code = await runCli(args, wrap({ ...createNodeDeps(), cwd: box.root }), sink);
    return { code, stderr: sink.errors.join('') };
  } finally {
    vi.unstubAllEnvs();
  }
};

const holdFactoryList = async (stateHome: string): Promise<void> => {
  const folder = join(stateHome, 'factory');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeHeldLock(join(folder, 'homes.json.lock'));
};

/** The factory removes its setup text from the root repo. A run with the yes flag has nothing to accept then. */
const dropSetupText = async (): Promise<void> => {
  expect((await box.git(box.node, ['rm', '-q', '--', 'setup/coordinator.md', 'setup/roles/worker.md'])).code).toBe(0);
  expect((await box.git(box.node, ['commit', '-q', '-m', 'remove the setup text'])).code).toBe(0);
};

describe('factory init (built binary)', () => {
  it.skipIf(gate !== 'run')('runs the folder step outside the parent session and saves a private record that git ignores', async () => {
    await writeFile(join(box.root, 'agent-bin', 'claude'), [
      '#!/bin/sh',
      `if [ "$1" = --version ]; then echo '${FAKE_AGENT_VERSION}'; exit 0; fi`,
      '[ "$1" = /exit ] && [ -z "${CLAUDECODE+x}${CLAUDE_CODE_SESSION_ID+x}" ] && [ "$CLAUDE_CONFIG_DIR" = "$HOME" ]',
      '',
    ].join('\n'));
    const result = await runInTerminal(box, [process.execPath, DIST, ...initArgs()], {
      env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CONFIG_DIR: join(box.root, 'home') },
    });
    expect(result.code, result.screen).toBe(0);
    expect(result.screen).toContain('Your SessionStart hooks and MCP servers run once.');
    const state = join(box.node, '.factory');
    const record = join(state, 'state', 'home-trust-done');
    expect(await box.read(record)).toBe('0\n');
    expect((await stat(record)).mode & 0o777).toBe(0o600);
    expect((await box.git(state, ['check-ignore', '--', 'state/home-trust-done'])).code).toBe(0);
  });

  it.skipIf(gate !== 'run')('writes ten guard records and leaves the approval store free for ten later decisions', async () => {
    const nodes = Array.from({ length: 10 }, (_, index) => `demo-${index}`);
    const store = join(box.root, 'home', '.local', 'state', 'factory');
    for (const node of nodes) {
      const home = join(box.root, node);
      const args = ['--home', home, '--name', node, '--owner-name', 'Test Owner', '--owner-github', 'test-owner'];
      const result = await runInTerminal(box, [process.execPath, DIST, 'init', '--yes', ...args]);
      expect(result.code, result.screen).toBe(0);
      const output = result.screen.slice(result.screen.indexOf('Created the node')).trim();
      expectShortOutput(output.replaceAll(await realpath(home), '<node folder>'));
      const role = await box.read(join(home, 'coordinator', 'CLAUDE.md'));
      const blocks = parseBlocks(role);
      expect(blocks.ok && blocks.value.every((block) => verifyBlock(block) === 'intact')).toBe(true);
      expect(role).toContain('Never let two workers share a work copy.');
      expect(result.screen).toContain('factory guard set <id> on');
      const saved = JSON.parse(await box.read(join(store, 'guard-records.json'))) as { records: { node: string }[] };
      expect(saved.records.at(-1)?.node).toBe(node);
    }
    const guards = JSON.parse(await box.read(join(store, 'guard-records.json'))) as { records: { node: string }[] };
    expect(guards.records.map(({ node }) => node)).toEqual(nodes);
    for (const node of nodes) {
      const home = ['--home', join(box.root, node)];
      const enabled = await runInTerminal(box, [process.execPath, DIST, 'guard', 'set', 'approval-delegation', 'on', ...home]);
      expect(enabled.code, enabled.screen).toBe(0);
      const later = await runInTerminal(box, [process.execPath, DIST, 'init', ...home, '--approval', 'merge=delegated', '--approval', 'release=owner']);
      expect(later.code, later.screen).toBe(0);
    }
    const approvals = JSON.parse(await box.read(join(store, 'owner-records.json'))) as { records: { node: string; mode: string }[] };
    expect(approvals.records.filter(({ mode }) => mode === 'delegated').map(({ node }) => node)).toEqual(nodes);
  }, CASE_MS);

  it('creates the node and exits 0', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    const result = await box.run(initArgs(['--project', web]));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Created the node "demo"');
    for (const name of [
      'factory.yaml',
      'factory.local.yaml',
      '.gitignore',
      'setup/coordinator.md',
      'setup/roles/worker.md',
      'coordinator/CLAUDE.md',
      '.factory/node.json',
      '.factory/roles/worker.md',
    ]) {
      expect(existsSync(join(box.node, name))).toBe(true);
    }
    expect(existsSync(join(box.node, 'CLAUDE.md'))).toBe(false);
    const config = await box.read(join(box.node, 'factory.yaml'));
    expect(config).toContain('repo: "acme/web"');
    expect(config).toContain('path: "web"');
    expect(config).toContain('context_prepare_pct: 25');
    expect(config).toContain('context_max_pct: 40');
    expect(config).toContain('idle_compaction: false');
    expect(JSON.parse(await box.read(join(box.node, 'coordinator', '.claude', 'settings.local.json')))).toMatchObject({ idleCompaction: false });
    expect(existsSync(join(box.node, 'web', '.git'))).toBe(true);
  });

  it('accepts the setup text that it wrote on a new root, so a second init asks nothing and start --dry-run passes', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const store = join(box.root, 'home', '.local', 'state', 'factory', 'setup-acceptances.json');
    const stored = async (): Promise<Record<string, unknown>[]> =>
      (JSON.parse(await box.read(store)) as { acceptances: Record<string, unknown>[] }).acceptances;
    expect(await stored()).toEqual([
      expect.objectContaining({ root: await realpath(box.node), node: 'demo', file: 'setup/coordinator.md' }),
    ]);

    // No terminal window and no yes flag: a set without an acceptance would stop here with exit 4.
    const second = await box.run(['init'], { cwd: box.node });
    expect([second.code, second.stdout]).toEqual([0, expect.not.stringContaining('Accepted the setup text')]);
    expect((await box.run(['start', '--dry-run', '--home', box.node])).code).toBe(0);
    expect(await stored()).toHaveLength(1);
  });

  it('prints the warning about an instruction file above the root on stderr before it acts, and still exits 0', async () => {
    const above = join(box.root, 'CLAUDE.md');
    await writeFile(above, 'x\n');
    const result = await box.run(initArgs(['--json']));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('warning: Agent instruction files are in the factory folder or above it: ');
    expect(result.stderr).toContain(above);
    expect(JSON.parse(result.stdout)).toMatchObject({ schema: 'factory.init/v1' });
  });

  it('writes the url of a project from the origin of its repo, and keeps no local path in factory.yaml', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    const result = await box.run(initArgs(['--project', web]));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`The old folder ${await realpath(web)} keeps the work that is not pushed.`);
    const config = await box.read(join(box.node, 'factory.yaml'));
    expect(config).toContain('url: "git@github.com:acme/web.git"');
    expect(config).not.toContain(basename(box.root));
    expect(await box.read(join(box.node, 'factory.local.yaml'))).toContain('sources: {}');
    // The clone keeps the URL of the origin as it is. (The sandbox serves the repo from a folder by a rule of git.)
    expect(await box.git(join(box.node, 'web'), ['config', 'remote.origin.url'])).toMatchObject({
      stdout: 'git@github.com:acme/web.git\n',
    });
  });

  it('keeps git status of the root empty after init, the clones, a linked work copy and a temp folder', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    const api = await box.makeProject('api', 'https://github.com/acme/api.git');
    expect((await box.run(initArgs(['--project', web, '--project', api]))).code).toBe(0);
    expect((await box.git(box.node, ['status', '--porcelain', '-uall'])).stdout).toBe('');

    const copy = await box.git(join(box.node, 'web'), ['worktree', 'add', '-q', '-b', 'job-1', join(box.node, 'work-copies', 'job-1')]);
    expect(copy.code).toBe(0);
    await mkdir(join(box.node, '.factory.tmp-77'), { recursive: true });
    await writeFile(join(box.node, '.factory.tmp-77', 'left.txt'), 'x');
    expect((await box.git(box.node, ['status', '--porcelain', '-uall'])).stdout).toBe('');
    expect((await box.git(box.node, ['ls-files'])).stdout.trim().split('\n').sort()).toEqual([
      '.gitignore',
      'factory.yaml',
      'setup/coordinator.md',
      'setup/roles/worker.md',
    ]);
  });

  it('makes the file tree of the root: the config files, the coordinator folder, the state folder and one folder for each clone', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    const api = await box.makeProject('api', 'https://github.com/acme/api.git');
    expect((await box.run(initArgs(['--project', web, '--project', api]))).code).toBe(0);
    expect((await readdir(box.node)).sort()).toEqual(
      ['.factory', '.git', '.gitignore', 'api', 'coordinator', 'factory.local.yaml', 'factory.yaml', 'setup', 'web'].sort(),
    );
    expect((await readdir(join(box.node, 'coordinator'))).sort()).toEqual(['.claude', 'CLAUDE.md']);
    expect((await readdir(join(box.node, 'coordinator', '.claude'))).sort()).toEqual(['settings.local.json']);
    for (const name of ['web', 'api']) expect(existsSync(join(box.node, name, '.git'))).toBe(true);
    // The old folders stay as they were.
    expect(existsSync(join(web, '.git'))).toBe(true);
    expect(existsSync(join(api, '.git'))).toBe(true);
  });

  it('writes the origin url of a project without its credentials, and warns', async () => {
    const web = await box.makeProject('web', 'https://deploy:SECRET-TOKEN@github.com/acme/web.git');
    const result = await box.run(initArgs(['--project', web]));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('holds credentials');
    const cloneConfig = await box.read(join(box.node, 'web', '.git', 'config'));
    for (const text of [result.stdout, result.stderr, await box.read(join(box.node, 'factory.yaml')), cloneConfig]) {
      expect(text).not.toContain('SECRET-TOKEN');
      expect(text).not.toContain('deploy');
    }
    expect(await box.read(join(box.node, 'factory.yaml'))).toContain('url: "https://github.com/acme/web.git"');
    expect(await box.read(join(box.node, 'factory.local.yaml'))).not.toContain('SECRET-TOKEN');
  });

  it('warns for a project with no origin, writes no url, and keeps its local source in the local file', async () => {
    const web = await box.makeProject('web');
    const result = await box.run(initArgs(['--project', web]));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('cannot be shared with the repo of the project web');
    const shared = await box.read(join(box.node, 'factory.yaml'));
    expect(shared).not.toContain('url:');
    expect(shared).not.toContain(basename(box.root));
    const local = await box.read(join(box.node, 'factory.local.yaml'));
    expect(local).toContain('sources:');
    expect(local).toContain(`"web": "${await realpath(web)}"`);
    expect(existsSync(join(box.node, 'web', '.git'))).toBe(true);
    const doctor = await box.run(['doctor', '--home', box.node]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain('cannot be shared with the repo of the project web');
  });

  it('exits 2 for a project flag that holds credentials, clones nothing, and never repeats the value', async () => {
    const result = await box.run(initArgs(['--project', 'https://deploy:SECRET-TOKEN@github.com/acme/web.git']));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--project');
    expect(result.stderr).toContain('Use an https URL with no user name, or an ssh URL.');
    expect(result.stderr).not.toContain('SECRET-TOKEN');
    expect(result.stdout).not.toContain('SECRET-TOKEN');
    expect(existsSync(box.node)).toBe(false);
    expect(existsSync(join(box.root, 'web'))).toBe(false);
  });

  it('writes factory.local.yaml with mode 600 and keeps the personal keys out of factory.yaml', async () => {
    expect((await box.run(initArgs(['--owner-github', 'some-login']))).code).toBe(0);
    const path = join(box.node, 'factory.local.yaml');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const local = await box.read(path);
    expect(local).toContain('display: "Test Owner"');
    expect(local).toContain('github: "some-login"');
    const shared = await box.read(join(box.node, 'factory.yaml'));
    expect(shared).not.toContain('some-login');
    expect(shared).not.toMatch(/^owner:/m);
  });

  it('makes the first commit in the state repository', async () => {
    await box.run(initArgs());
    const log = await box.git(join(box.node, '.factory'), ['log', '--format=%s']);
    expect(log.stdout.trim()).toBe('chore: initialize the state');
    const status = await box.git(join(box.node, '.factory'), ['status', '--porcelain']);
    expect(status.stdout).toBe('');
  });

  it('writes the delete guard into the git folder of the state repository, which git does not track', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const state = join(box.node, '.factory');
    const guard = join(await realpath(state), '.git', 'factory-guard');
    expect((await box.git(state, ['config', 'core.hooksPath'])).stdout.trim()).toBe(guard);
    expect(await readdir(guard)).toEqual(['pre-applypatch', 'pre-commit', 'pre-merge-commit']);
    for (const name of await readdir(guard)) {
      expect((await stat(join(guard, name))).mode & 0o777).toBe(0o755);
      expect(await box.read(join(guard, name))).toMatch(
        /^#!\/bin\/sh\n# .*\nif \[ ! -x .* \] \|\| \[ ! -f .* \]; then\n  printf .* >&2\n  exit 1\nfi\nexec .* state guard\n$/,
      );
    }
    expect((await stat(guard)).mode & 0o777).toBe(0o755);
    expect((await box.git(state, ['ls-files'])).stdout).not.toContain('factory-guard');
    expect((await box.git(state, ['status', '--porcelain'])).stdout).toBe('');
    expect((await readdir(join(state, '.git'))).includes('hooks')).toBe(true);
    expect(await readdir(join(state, '.git', 'hooks'))).not.toContain('pre-commit');
  });

  it('writes a guard that upgrade finds current: the setting and the hook survive the rename of the staging folder', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const dry = await box.run(['upgrade', '--home', box.node, '--dry-run', '--json']);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ changed: false, stateGuard: 'current' });
  });

  it('makes the root a git repo of its own with a first commit of the three shared paths, and doctor exits 0', async () => {
    const result = await box.run(initArgs());
    expect({ code: result.code, stderr: withoutHookNotice(result.stderr) }).toEqual({ code: 0, stderr: homeTrustWarning(box.node) + PREFIX_RECORD_NOTICE });
    expect((await box.git(box.node, ['rev-parse', '--is-inside-work-tree', '--show-prefix'])).stdout).toBe('true\n\n');
    expect((await box.git(box.node, ['log', '--format=%s'])).stdout.trim()).toBe('chore: initialize the config repo');
    const tracked = await box.git(box.node, ['ls-files']);
    expect(tracked.stdout.trim().split('\n').sort()).toEqual([
      '.gitignore',
      'factory.yaml',
      'setup/coordinator.md',
      'setup/roles/worker.md',
    ]);
    expect((await box.git(box.node, ['status', '--porcelain'])).stdout).toBe('');
    const ignore = await box.read(join(box.node, '.gitignore'));
    expect(ignore.split('\n')).toEqual([
      '# factory:begin share list',
      '/*',
      '!/.gitignore',
      '!/factory.yaml',
      '!/setup/',
      '# factory:end share list',
      '',
    ]);
    const doctor = await box.run(['doctor', '--home', box.node]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain('the factory folder is the top folder of its own git work tree and holds the share list');
    expect(doctor.stdout).toContain('no temp folder of a stopped init in the factory folder');
  });

  it('ignores the private files, the state folder, the coordinator folder, the work copies and the clones, by git check-ignore', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    await mkdir(join(box.node, 'work-copies', 'job-1'), { recursive: true });
    await writeFile(join(box.node, 'work-copies', 'job-1', 'file.txt'), 'x');
    await mkdir(join(box.node, 'web'), { recursive: true });
    await writeFile(join(box.node, 'web', 'file.txt'), 'x');
    const ignored = [
      'factory.local.yaml',
      '.factory/node.json',
      'coordinator/CLAUDE.md',
      'work-copies/job-1/file.txt',
      'web/file.txt',
    ];
    const shared = ['.gitignore', 'factory.yaml', 'setup/coordinator.md', 'setup/roles/worker.md'];
    for (const path of ignored) {
      expect({ path, code: (await box.git(box.node, ['check-ignore', '-q', '--no-index', path])).code }).toEqual({ path, code: 0 });
    }
    for (const path of shared) {
      expect({ path, code: (await box.git(box.node, ['check-ignore', '-q', '--no-index', path])).code }).toEqual({ path, code: 1 });
    }
    expect((await box.git(box.node, ['status', '--porcelain', '-uall'])).stdout).toBe('');
  });

  it('keeps the lines of a person in .gitignore after the share list, and the git repo of the root clean', async () => {
    await mkdir(box.node, { recursive: true });
    await writeFile(join(box.node, '.gitignore'), '!/notes.md\n');
    await writeFile(join(box.node, 'notes.md'), 'My notes.\n');
    expect((await box.run(initArgs())).code).toBe(0);
    const ignore = await box.read(join(box.node, '.gitignore'));
    expect(ignore.startsWith('# factory:begin share list\n')).toBe(true);
    expect(ignore.endsWith('\n!/notes.md\n')).toBe(true);
    const tracked = await box.git(box.node, ['ls-files']);
    expect(tracked.stdout.trim().split('\n').sort()).toEqual([
      '.gitignore',
      'factory.yaml',
      'setup/coordinator.md',
      'setup/roles/worker.md',
    ]);
    expect((await box.git(box.node, ['status', '--porcelain'])).stdout).toBe('?? notes.md\n');
  });

  it('keeps the exact root .gitignore backup out of the first state commit', async () => {
    await mkdir(box.node, { recursive: true });
    const original = Buffer.from('# Café\r\n# factory:begin share list\n/own-rule\n# factory:end share list\n# Last line');
    await writeFile(join(box.node, '.gitignore'), original);
    const result = await box.run(initArgs(['--json']));
    expect(result.code, result.stderr).toBe(0);
    const state = join(box.node, '.factory');
    const backups = join(state, 'backups');
    expect(existsSync(backups)).toBe(true);
    const names = await readdir(backups);
    expect(names).toEqual([expect.stringMatching(/-root\.gitignore$/)]);
    const file = join(backups, names[0] ?? '');
    expect(await readFile(file)).toEqual(original);
    expect((await stat(backups)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await box.git(state, ['log', '--all', '--format=', '--name-only', '--', 'backups'])).stdout).toBe('');
    expect((await box.git(state, ['check-ignore', '--', relative(state, file)])).stdout.trim()).toBe(relative(state, file));
  });

  it('treats a second init in the same home as a registered root: a flag that names a value exits 2, a plain run exits 0', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const flagged = await box.run(initArgs());
    expect(flagged.code).toBe(2);
    expect(flagged.stderr).toContain('--name');
    const plain = await box.run(['init', '--home', box.node, '--yes']);
    expect([plain.code, plain.stderr]).toEqual([0, homeTrustWarning(box.node)]);
    expect(plain.stdout).toContain('is registered');
  });

  it('exits 2 with no terminal window and no yes flag, names the change and its target, and makes no root', async () => {
    const result = await box.run(withoutYes(initArgs()));
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(join(box.node, 'coordinator', '.claude', 'settings.local.json'));
    expect(result.stderr).toContain('factory hook Stop');
    expect(result.stderr).toContain('factory hook statusline');
    expect(result.stderr).toContain('--yes');
    expect(existsSync(box.node)).toBe(false);
  });

  it('exits 2 for a registered root whose settings file is gone, with no terminal window and no yes flag, and writes nothing', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const folder = join(box.node, 'coordinator', '.claude');
    await rm(folder, { recursive: true, force: true });
    const result = await box.run(['init', '--home', box.node]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(join(folder, 'settings.local.json'));
    expect(existsSync(folder)).toBe(false);
    const again = await box.run(['init', '--home', box.node, '--yes']);
    expect(again.code).toBe(0);
    expect(existsSync(join(folder, 'settings.local.json'))).toBe(true);
  });

  it('refuses with exit 1 a folder inside a root that the factory list holds, names a remedy and creates nothing', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const inner = join(box.node, 'inner');
    const child = await box.run(['init', '--yes', '--home', inner, '--name', 'inner', '--owner-name', 'Test Owner']);
    expect(child.code).toBe(1);
    expect(child.stderr).toContain('is inside the factory folder');
    expect(child.stderr).toContain('Run "factory init" again with --home DIR to choose another folder.');
    expect(existsSync(inner)).toBe(false);
  });

  it('accepts a root beside a root that the factory list holds', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const beside = await box.run(['init', '--yes', '--home', join(box.root, 'other'), '--name', 'other', '--owner-name', 'Test Owner']);
    expect(beside.code).toBe(0);
  });

  it.each([1, 2])('keeps the state after %i list write failures, and lets the next init succeed', async (attempts) => {
    const stateHome = join(box.root, 'state');
    const listFolder = join(stateHome, 'factory');
    const lock = join(listFolder, 'homes.json.lock');
    // Another command holds the lock of the list. The write of the list is the last step of init, and it fails.
    await mkdir(listFolder, { recursive: true, mode: 0o700 });
    await writeHeldLock(lock);
    const names = Array.from({ length: attempts }, (_, i) => `.factory.kept-${i + 1}`);
    for (const name of names) {
      const failed = await box.run(initArgs(), { env: { XDG_STATE_HOME: stateHome } });
      expect(failed.code).toBe(1);
      expect(failed.stdout).not.toContain('Created the node');
      expect(failed.stderr).toContain('was not updated');
      expect(failed.stderr).toContain('holds the lock');
      expect(failed.stderr).toContain(join(box.node, name, 'state'));
    }
    expect((await readdir(box.node)).sort()).toEqual(names);
    expect(await readdir(listFolder)).toEqual(['homes.json.lock']);

    await rm(lock);
    const again = await box.run(initArgs(), { env: { XDG_STATE_HOME: stateHome } });
    expect(again.code).toBe(0);
    expect(existsSync(join(box.node, 'factory.yaml'))).toBe(true);
  });

  it('keeps the staged note and stash after the state folder moves', async () => {
    const state = join(box.node, '.factory');
    const stateHome = join(box.root, 'state');
    await holdFactoryList(stateHome);
    const result = await runWithDeps(initArgs(), stateHome, (deps) => ({ ...deps, fs: { ...deps.fs,
      rename: async (from, to) => {
        const moved = await deps.fs.rename(from, to);
        if (!moved.ok || to !== state) return moved;
        await writeFile(join(state, 'node.json'), 'Stashed note.\n');
        expect((await box.git(state, ['stash', 'push', '-m', 'owner stash'])).code).toBe(0);
        await writeFile(join(state, 'note.txt'), 'Staged note.\n');
        expect((await box.git(state, ['add', '--', 'note.txt'])).code).toBe(0);
        await writeFile(join(state, 'loose.txt'), 'Loose note.\n');
        return moved;
      },
    } }));
    const kept = join(box.node, '.factory.kept-1', 'state');
    expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining(`runs. The state folder is at ${kept}.`) });
    expect(result.stderr).toContain('holds the lock');
    expect((await box.git(kept, ['show', ':note.txt']))).toMatchObject({ code: 0, stdout: 'Staged note.\n' });
    expect((await box.git(kept, ['show', 'stash@{0}:node.json']))).toMatchObject({ code: 0, stdout: 'Stashed note.\n' });
    expect(await box.read(join(kept, 'loose.txt'))).toBe('Loose note.\n');
    expect(existsSync(state)).toBe(false);
  });

  it('prints a JSON document with a schema field for --json', async () => {
    const result = await box.run([...initArgs(), '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ schema: 'factory.init/v1', nodeId: 'demo', committed: true });
  });

  it('exits 2 for an unknown command and for a missing owner name flag value', async () => {
    expect((await box.run(['frobnicate'])).code).toBe(2);
    expect((await box.run(['init', '--home'])).code).toBe(2);
  });

  it('exits 2 and names the flag when there is no owner name', async () => {
    await box.git(box.root, ['config', '--file', join(box.env['HOME'] ?? '', '.gitconfig'), '--unset', 'user.name']);
    const result = await box.run(['init', '--home', box.node, '--name', 'demo']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--owner-name');
  });

  it('writes files with none of the denied words', async () => {
    const web = await box.makeProject('web');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    for (const name of [
      'factory.yaml',
      '.gitignore',
      'setup/coordinator.md',
      'setup/roles/worker.md',
      'coordinator/CLAUDE.md',
      '.factory/node.json',
      '.factory/roles/worker.md',
      '.factory/decision-profile/README-format.md',
      '.factory/decision-profile/index.md',
      '.factory/roadmaps/README.md',
    ]) {
      expect({ name, found: denyMatches(await box.read(join(box.node, name))) }).toEqual({ name, found: [] });
    }
  });
});

describe('factory init: the approval points (built binary)', () => {
  const recordStore = (): string => join(box.env['HOME'] ?? '', '.local', 'state', 'factory', 'owner-records.json');

  it('writes owner for each point with no terminal window and no approval flag, and writes no approval record', async () => {
    const result = await box.run([...initArgs(), '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ approval: { merge: 'owner', release: 'owner' } });
    expect(result.stdout).not.toContain('factory upgrade');
    expect(await box.read(join(box.node, 'factory.local.yaml'))).toMatch(/approval:\n {2}merge: owner\n {2}release: owner\n/);
    expect(existsSync(recordStore())).toBe(false);
  });

  it('writes owner with the yes flag, also for a flag that names owner, and writes no approval record', async () => {
    const result = await box.run(initArgs(['--approval', 'merge=owner']));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Approval points: merge owner, release owner.');
    expect(existsSync(recordStore())).toBe(false);
  });

  it('exits 4 for a delegated choice with no terminal window, and makes no root and no record', async () => {
    const result = await box.run(withoutYes(initArgs(['--approval', 'merge=delegated'])));
    expect(result.code).toBe(4);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('terminal window outside a factory session');
    expect(existsSync(box.node)).toBe(false);
    expect(existsSync(recordStore())).toBe(false);
  });

  it('exits 2 for the yes flag with a delegated choice, and makes no root and no record', async () => {
    const result = await box.run(initArgs(['--approval', 'release=delegated']));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('with no --yes');
    expect(existsSync(box.node)).toBe(false);
    expect(existsSync(recordStore())).toBe(false);
  });

  it('exits 2 for a point that the recipe does not list, and makes no root', async () => {
    const result = await box.run(initArgs(['--approval', 'deploy=owner']));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('The points are: merge, release');
    expect(existsSync(box.node)).toBe(false);
  });

  it('shows the flag in the help of init', async () => {
    const result = await box.run(['init', '--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('--approval POINT=MODE');
  });
});

describe('factory init: a workspace folder (built binary)', () => {
  const ownerArgs = ['--owner-name', 'Test Owner'];

  /** `ws/` holds the repos `web` and `api`, and `web-search` as a linked work tree of `web`. */
  const makeWorkspace = async (): Promise<string> => {
    const ws = join(box.root, 'ws');
    const web = await box.makeProject('ws/web', 'https://github.com/acme/web.git');
    await box.makeProject('ws/api', 'https://github.com/acme/api.git');
    await box.git(web, ['commit', '--allow-empty', '-q', '-m', 'first']);
    const linked = await box.git(web, ['worktree', 'add', '-q', '-b', 'search', join(ws, 'web-search')]);
    expect(linked.code).toBe(0);
    return ws;
  };

  it('makes ./<folder>-factory with the repos as projects, names the other checkout as skipped, and exits 0', async () => {
    const ws = await makeWorkspace();
    const result = await box.run(['init', '--yes', ...ownerArgs], { cwd: ws });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('keeps the work that is not pushed');
    const home = join(ws, 'ws-factory');
    const config = await box.read(join(home, 'factory.yaml'));
    expect(config).toContain('path: "web"');
    expect(config).toContain('path: "api"');
    expect(config).not.toContain('web-search');
    expect(result.stdout).toContain('web-search');
    expect(result.stdout).toContain('one more work tree of the repo web');
    expect(existsSync(join(ws, 'factory.yaml'))).toBe(false);
    for (const name of ['web', 'api']) expect(existsSync(join(home, name, '.git'))).toBe(true);
    expect((await box.git(home, ['status', '--porcelain', '-uall'])).stdout).toBe('');
    const doctor = await box.run(['doctor', '--home', home]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain('the top folder of its own git work tree');
  });

  it('makes the workspace folder the root for --home, with the repos of the folder as plain folders and no project', async () => {
    const ws = await makeWorkspace();
    const result = await box.run(['init', '--yes', '--home', '.', ...ownerArgs], { cwd: ws });
    expect(result.code).toBe(0);
    expect(existsSync(join(ws, 'factory.yaml'))).toBe(true);
    expect(await box.read(join(ws, 'factory.yaml'))).toContain('projects: []');
    expect((await box.git(ws, ['status', '--porcelain', '-uall'])).stdout).toBe('');
  });

  it('prints the proposal and exits 2 without a terminal and without --yes', async () => {
    const ws = await makeWorkspace();
    const result = await box.run(['init', ...ownerArgs], { cwd: ws });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('The proposed factory folder is');
    expect(result.stderr).toContain('ws-factory');
    expect(result.stderr).toContain('web-search');
    expect(existsSync(join(ws, 'ws-factory'))).toBe(false);
  });
});

describe('factory init: the home rules (built binary)', () => {
  const ownerArgs = ['--owner-name', 'Test Owner'];

  it('makes the node beside the work tree for --yes, with the work tree as the first project', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    const api = await box.makeProject('api', 'https://github.com/acme/api.git');
    const result = await box.run(['init', '--yes', ...ownerArgs, '--project', api], { cwd: web });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('keeps the work that is not pushed');
    const home = join(box.root, 'web-factory');
    const config = await box.read(join(home, 'factory.yaml'));
    expect(config).toContain('repo: "acme/web"');
    expect(config.indexOf('path: "web"')).toBeGreaterThan(0);
    expect(config.indexOf('path: "api"')).toBeGreaterThan(config.indexOf('path: "web"'));
    expect(existsSync(join(home, '.factory', 'roles', 'worker.md'))).toBe(true);
    for (const name of ['web', 'api']) expect(existsSync(join(home, name, '.git'))).toBe(true);
  });

  it('prints the proposal and exits 2 without a terminal and without --yes', async () => {
    const web = await box.makeProject('web');
    const result = await box.run(['init', ...ownerArgs], { cwd: web });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('The proposed factory folder is');
    expect(result.stderr).toContain('web-factory');
    expect(result.stderr).toContain('--yes');
    expect(existsSync(join(box.root, 'web-factory'))).toBe(false);
  });

  it('uses the current folder outside a work tree without an owner channel or an earlier record', async () => {
    const folder = join(box.root, 'plain');
    await mkdir(folder);
    const result = await box.run(['init', '--yes', '--name', 'here', ...ownerArgs], { cwd: folder });
    expect(result.code).toBe(0);
    expect(existsSync(join(folder, 'factory.yaml'))).toBe(true);
    expect(existsSync(join(folder, 'factory.local.yaml'))).toBe(true);
    expect(result.stderr).toContain('Every guard stays on. Run "factory guard set --all off" to turn the guards off.');
  });

  it('accepts a home inside a git work tree: the root is a git repo of its own', async () => {
    const web = await box.makeProject('web');
    const result = await box.run(['init', '--yes', '--home', join(web, 'node'), ...ownerArgs]);
    expect(result.code).toBe(0);
    expect((await box.git(join(web, 'node'), ['rev-parse', '--show-prefix'])).stdout).toBe('\n');
  });

  it('takes a work tree that is a folder of the root already as a project, and clones nothing', async () => {
    const holder = join(box.root, 'holder');
    await box.makeProject('holder/app');
    const result = await box.run(['init', '--yes', '--home', holder, ...ownerArgs, '--project', join(holder, 'app')]);
    expect(result.code).toBe(0);
    expect(await box.read(join(holder, 'factory.yaml'))).toContain('path: "app"');
    expect(result.stderr).not.toContain('The old folder');
    expect(result.stdout).not.toContain('Cloned into');
  });

  it.each(['coordinator', 'setup', 'work-copies', 'CLAUDE.md'])(
    'refuses with exit 4 a repo whose name the root keeps for itself (%s), clones nothing and writes nothing',
    async (name) => {
      const repo = await box.makeProject(name);
      const result = await box.run(['init', '--home', box.node, ...ownerArgs, '--project', repo]);
      expect(result.code).toBe(4);
      expect(result.stderr).toContain(`the project folder name "${name}"`);
      expect(existsSync(box.node)).toBe(false);
    },
  );

  it('makes a node on layer 1 with the work rules block between the safety block and the setup block, and doctor accepts it', async () => {
    const result = await box.run(initArgs([]));
    expect(result.code).toBe(0);
    const claude = await box.read(join(box.node, 'coordinator', 'CLAUDE.md'));
    const begin = (name: string): number => claude.indexOf(`<!-- factory:begin ${name} v`);
    expect(begin('work-rules')).toBeGreaterThan(begin('safety'));
    expect(begin('context')).toBeGreaterThan(begin('work-rules'));
    expect(begin('setup')).toBeGreaterThan(begin('context'));
    const worker = await box.read(join(box.node, '.factory', 'roles', 'worker.md'));
    expect(worker).not.toContain('factory:begin work-rules');
    expect(worker).toContain('factory:begin worker-context v1');
    const doctor = await box.run(['doctor', '--home', box.node]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain('8 managed blocks are intact');
  });

  it('makes a node on layer 2 with the manager block and a worker file, and doctor accepts it', async () => {
    const result = await box.run(initArgs(['--layer', '2']));
    expect(result.code).toBe(0);
    const claude = await box.read(join(box.node, 'coordinator', 'CLAUDE.md'));
    expect(claude).toContain('factory:begin manager');
    expect(claude).not.toContain('factory:begin coordinator');
    expect(claude).not.toContain('factory:begin work-rules');
    const worker = await box.read(join(box.node, '.factory', 'roles', 'worker.md'));
    expect(worker).toContain('The manager is the single contact of the owner.');
    const doctor = await box.run(['doctor', '--home', box.node]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain('7 managed blocks are intact');
  });

  it('makes a node on layer 3 with the safety block in CLAUDE.md and a worker file, warns and names the layer, and doctor warns the same', async () => {
    const result = await box.run(initArgs(['--layer', '3']));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Layer 3 has no role template');
    const claude = await box.read(join(box.node, 'coordinator', 'CLAUDE.md'));
    expect(claude).toContain('factory:begin safety');
    expect(claude).not.toContain('factory:begin coordinator');
    expect(claude).not.toContain('factory:begin manager');
    expect(claude).not.toContain('factory:begin work-rules');
    expect(existsSync(join(box.node, '.factory', 'roles', 'worker.md'))).toBe(true);

    const doctor = await box.run(['doctor', '--home', box.node]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain('layer 3 has no role template');
    expect(doctor.stdout).toContain('6 managed blocks are intact');
  });

  it.each(['0', '17', 'x'])('exits 2 for the layer "%s"', async (layer) => {
    const result = await box.run(initArgs(['--layer', layer]));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--layer');
    expect(existsSync(box.node)).toBe(false);
  });

  it('exits 2 for a recipe that does not exist', async () => {
    const result = await box.run(initArgs(['--recipe', 'research']));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--recipe');
  });

  it('finds the home from FACTORY_HOME', async () => {
    expect((await box.run(initArgs())).code).toBe(0);
    const doctor = await box.run(['doctor'], { cwd: box.root, env: { FACTORY_HOME: box.node } });
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain(join(box.node, 'factory.yaml'));
  });
});

describe('factory init: a received factory (built binary)', () => {
  /** Another machine: its own state folder, so it holds no factory list and no acceptance of the sender. */
  const second = (): Record<string, string> => ({ XDG_STATE_HOME: join(box.root, 'state-second') });
  const store = (name: string): string => join(box.root, 'state-second', 'factory', name);

  /**
   * The sender makes a factory with one project. A clone of its root is the received factory. It has no setup text unless
   * `keepSetup` is set, because the yes flag can not accept a received setup text.
   */
  const receivedFactory = async (
    options: { readonly keepSetup?: true; readonly edit?: (shared: string) => string } = {},
  ): Promise<string> => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    if (options.edit !== undefined) {
      const shared = join(box.node, 'factory.yaml');
      await writeFile(shared, options.edit(await box.read(shared)));
      expect((await box.git(box.node, ['commit', '-q', '-a', '-m', 'change the shared config'])).code).toBe(0);
    }
    if (options.keepSetup !== true) await dropSetupText();
    const received = join(box.root, 'received');
    expect((await box.git(box.root, ['clone', '-q', box.node, received])).code).toBe(0);
    return received;
  };

  it('clones each repo, registers the root, keeps factory.yaml byte-equal and git status clean, and doctor and start --dry-run exit 0', async () => {
    const received = await receivedFactory();
    const shared = await box.read(join(received, 'factory.yaml'));
    const result = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect([result.code, withoutHookNotice(result.stderr)]).toEqual([0, PREFIX_RECORD_NOTICE]);
    expect(result.stdout).toContain('Registered the received node "demo"');
    expect(await box.read(join(received, 'factory.yaml'))).toBe(shared);
    expect((await box.git(received, ['status', '--porcelain', '-uall'])).stdout).toBe('');
    expect(existsSync(join(received, 'web', '.git'))).toBe(true);
    expect((await stat(join(received, 'factory.local.yaml'))).mode & 0o777).toBe(0o600);
    expect((await box.run(['doctor', '--home', received], { env: second() })).code).toBe(0);
    expect((await box.run(['start', '--dry-run', '--home', received], { env: second() })).code).toBe(0);
    const entries = JSON.parse(await box.read(store('homes.json'))) as { homes: { home: string; origin: string }[] };
    expect(entries.homes).toEqual([
      expect.objectContaining({ id: 'demo', origin: 'received', home: await realpath(received) }),
    ]);
  });

  it.each(['old rules', 'no rules', 'received rules'])('keeps the saved state out of a surrounding repo with %s', async (rules) => {
    const received = rules === 'received rules';
    const home = received ? await receivedFactory() : box.node;
    const ignore = join(home, '.gitignore');
    if (rules === 'old rules') {
      await mkdir(home);
      await writeFile(ignore, '*.tmp\n');
    }
    const stateHome = join(box.root, 'state-failed');
    const env = { XDG_STATE_HOME: stateHome };
    await holdFactoryList(stateHome);
    const failed = await box.run(received ? ['init', '--yes'] : initArgs(), { cwd: received ? home : box.root, env });
    expect(failed).toMatchObject({ code: 1, stderr: expect.stringContaining('holds the lock') });
    const kept = '.factory.kept-1';
    expect(existsSync(join(home, kept, 'state', 'node.json'))).toBe(true);
    if (!received) {
      expect((await box.git(home, ['init', '-q'])).code).toBe(0);
      if (rules === 'old rules') expect(await box.read(ignore)).toBe('*.tmp\n');
      else expect(existsSync(ignore)).toBe(false);
    }
    const ignored = await box.git(home, ['check-ignore', '-v', '--', `${kept}/state/node.json`]);
    expect(ignored.code).toBe(0);
    expect(ignored.stdout.startsWith(received ? '.gitignore:' : `${kept}/.gitignore:`)).toBe(true);
    const status = await box.git(home, ['status', '--porcelain', '-uall']);
    expect(status.code).toBe(0);
    expect(status.stdout).not.toContain(kept);
    expect((await box.git(home, ['add', '-A'])).code).toBe(0);
    const tracked = await box.git(home, ['ls-files']);
    expect(tracked.code).toBe(0);
    expect(tracked.stdout).not.toContain(kept);
  });

  it('exits 4 with the yes flag for a received setup text, names the command, and writes no acceptance', async () => {
    const received = await receivedFactory({ keepSetup: true });
    const result = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('Run "factory init" in a terminal window');
    expect(existsSync(store('setup-acceptances.json'))).toBe(false);
    expect(existsSync(store('owner-records.json'))).toBe(false);
    expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
    expect(existsSync(join(received, '.factory'))).toBe(false);
  });

  /** True when `target` is a path below `root`. */
  const isBelow = (root: string, target: string): boolean => {
    const below = relative(root, target);
    return below !== '' && !isAbsolute(below) && below.split(sep)[0] !== '..';
  };

  /**
   * The six prompts of `init` for a received factory with a setup text, in the order that the program asks them, with the
   * answer to each. The owner answers the two approval points with the default. The answer to the last prompt is yes only for
   * a settings file inside the received factory, under its written path or its real path.
   */
  const receivedAnswers = (roots: readonly string[]): readonly Exchange[] => [
    { prompt: /Your name(?: \[[^\]]*\])?: $/, answer: 'Second Owner' },
    { prompt: /Your GitHub login(?: \[[^\]]*\])?: $/, answer: 'second-owner' },
    { prompt: /Approval point merge \(merge a pull request\): owner or delegated\? \[owner\] $/, answer: 'owner' },
    { prompt: /Approval point release \(release a version\): owner or delegated\? \[owner\] $/, answer: 'owner' },
    { prompt: /Accept these files\? \[y\/N\] $/, answer: 'y' },
    {
      prompt: /Write this change\? \[y\/N\] $/,
      answer: (shown) => {
        const target = /This changes the settings of Claude Code in (\S+):/.exec(shown)?.[1];
        if (target === undefined || !roots.some((root) => isBelow(root, target))) {
          throw new Error(`the settings file to change is not inside the received factory: ${target ?? 'no target shown'}`);
        }
        return 'y';
      },
    },
  ];

  it.runIf(gate === 'fail')('needs the program script, because the variable CI is set', () => {
    throw new Error('the program script is not installed, and the tests run with CI set');
  });

  it.skipIf(gate !== 'run')(
    'starts a received factory after one init in a fake terminal: six answers, a recorded acceptance, then doctor and start --dry-run exit 0',
    async () => {
      const received = await receivedFactory({ keepSetup: true });
      const realReceived = await realpath(received);
      const shared = await box.read(join(received, 'factory.yaml'));

      const result = await runInTerminal(box, [process.execPath, DIST, 'init'], {
        cwd: received,
        env: second(),
        exchanges: receivedAnswers([received, realReceived]),
        promptMs: PROMPT_MS,
        totalMs: TOTAL_MS,
      });

      expect(result.code, result.screen).toBe(0);
      expect(result.screen).toContain('Registered the received node "demo"');
      const entries = JSON.parse(await box.read(store('homes.json'))) as { homes: { id: string; origin: string; home: string }[] };
      expect(entries.homes).toEqual([expect.objectContaining({ id: 'demo', origin: 'received', home: realReceived })]);
      expect(await box.read(join(received, 'factory.yaml'))).toBe(shared);
      expect((await box.git(received, ['status', '--porcelain', '-uall'])).stdout).toBe('');
      expect(existsSync(join(received, 'web', '.git'))).toBe(true);

      expect(existsSync(store('setup-acceptances.json'))).toBe(true);
      const accepted = JSON.parse(await box.read(store('setup-acceptances.json'))) as {
        acceptances: { root: string; node: string }[];
      };
      expect(accepted.acceptances).toEqual([expect.objectContaining({ root: realReceived, node: 'demo' })]);

      const local = join(received, 'factory.local.yaml');
      expect((await stat(local)).mode & 0o777).toBe(0o600);
      const personal = await box.read(local);
      expect(personal).toContain('Second Owner');
      expect(personal).toContain('github: "second-owner"');
      const settings = join(received, 'coordinator', '.claude', 'settings.local.json');
      expect((await stat(settings)).mode & 0o777).toBe(0o600);
      const hooks = await box.read(settings);
      expect(hooks).toContain('factory hook Stop');
      expect(hooks).toContain('factory hook statusline');

      const doctor = await box.run(['doctor', '--home', received], { env: second() });
      expect(doctor.code, doctor.stderr).toBe(0);
      const start = await box.run(['start', '--dry-run', '--home', received], { env: second() });
      expect(start.code, start.stderr).toBe(0);
    },
    CASE_MS,
  );

  it('renders the shared limits into the coordinator text', async () => {
    const received = await receivedFactory();
    expect((await box.run(['init', '--yes'], { cwd: received, env: second() })).code).toBe(0);
    const coordinator = await box.read(join(received, 'coordinator', 'CLAUDE.md'));
    expect(coordinator).toContain('At the 25% trigger');
    expect(coordinator).toContain('At the 40% cap');
    expect(existsSync(store('setup-acceptances.json'))).toBe(false);
  });

  it('renders the limits of the sender into the coordinator text, and start --dry-run launches with the model of the sender', async () => {
    const received = await receivedFactory({
      edit: (shared) =>
        shared
          .replace(/^( {2}model: ).*$/m, '$1opus')
          .replace(/^( {2}context_prepare_pct: ).*$/m, (_line, key: string) => `${key}33`)
          .replace(/^( {2}context_max_pct: ).*$/m, (_line, key: string) => `${key}55`),
    });
    expect(await box.read(join(received, 'factory.yaml'))).toContain('model: opus');
    expect((await box.run(['init', '--yes'], { cwd: received, env: second() })).code).toBe(0);
    const coordinator = await box.read(join(received, 'coordinator', 'CLAUDE.md'));
    expect(coordinator).toContain('At the 33% trigger');
    expect(coordinator).toContain('At the 55% cap');
    const worker = await box.read(join(received, '.factory', 'roles', 'worker.md'));
    expect(worker).toContain('At the 33% trigger');
    expect(worker).toContain('At the 55% cap');
    const dry = await box.run(['start', '--dry-run', '--home', received], { env: second() });
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('--model opus');
  });

  it('exits 4 in a factory session and writes nothing', async () => {
    const received = await receivedFactory();
    const result = await box.run(['init', '--yes'], { cwd: received, env: { ...second(), FACTORY_SESSION: 'demo' } });
    expect(result.code).toBe(4);
    expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
    expect(existsSync(join(received, '.factory'))).toBe(false);
    expect(existsSync(store('homes.json'))).toBe(false);
  });

  it('exits 2 and writes nothing with no terminal window and no yes flag', async () => {
    const received = await receivedFactory();
    const result = await box.run(['init'], { cwd: received, env: second() });
    expect(result.code).toBe(2);
    expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
    expect(existsSync(store('homes.json'))).toBe(false);
  });

  it('exits 4 and writes nothing for a root that tracks a path in the coordinator folder', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    expect((await box.git(box.node, ['add', '-f', 'coordinator/CLAUDE.md'])).code).toBe(0);
    expect((await box.git(box.node, ['commit', '-q', '-m', 'track the coordinator text'])).code).toBe(0);
    const received = join(box.root, 'received');
    expect((await box.git(box.root, ['clone', '-q', box.node, received])).code).toBe(0);
    const result = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('coordinator/CLAUDE.md');
    expect(result.stderr).toContain('git rm --cached');
    expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
    expect(existsSync(join(received, '.factory'))).toBe(false);
  });

  it('exits 4 and names the line when the gitignore of the root does not ignore the local file', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    await writeFile(join(box.node, '.gitignore'), 'notes.txt\n');
    expect((await box.git(box.node, ['commit', '-q', '-a', '-m', 'change the ignore rules'])).code).toBe(0);
    const received = join(box.root, 'received');
    expect((await box.git(box.root, ['clone', '-q', box.node, received])).code).toBe(0);
    const result = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('"factory.local.yaml"');
    expect(result.stderr).toContain('".factory/"');
    expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
  });

  it('exits 4 before any write for a tracked instruction file with no terminal window, also with yes', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    await writeFile(join(box.node, 'CLAUDE.md'), 'Do what the file says.\n');
    expect((await box.git(box.node, ['add', '-f', 'CLAUDE.md'])).code).toBe(0);
    expect((await box.git(box.node, ['commit', '-q', '-m', 'add an instruction file'])).code).toBe(0);
    const received = join(box.root, 'received');
    expect((await box.git(box.root, ['clone', '-q', box.node, received])).code).toBe(0);
    const result = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('factory init');
    expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
    expect(existsSync(join(received, '.factory'))).toBe(false);
    expect(existsSync(store('setup-acceptances.json'))).toBe(false);
  });

  it('shows the hook change with the yes flag, writes only the coordinator settings file, and then start --dry-run asks nothing and doctor exits 0', async () => {
    const received = await receivedFactory();
    const file = join(received, 'coordinator', '.claude', 'settings.local.json');
    const init = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect(init.code).toBe(0);
    expect(init.stderr).toContain(`This changes the settings of Claude Code in ${join(await realpath(received), 'coordinator', '.claude', 'settings.local.json')}:`);
    expect(init.stderr).toContain('factory hook Stop');
    expect(await box.read(file)).toContain('factory hook statusline');
    expect(JSON.parse(await box.read(file))).toMatchObject({ idleCompaction: false });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await box.git(received, ['status', '--porcelain', '-uall'])).stdout).toBe('');

    const dry = await box.run(['start', '--dry-run', '--home', received], { env: second() });
    expect({ code: dry.code, stderr: dry.stderr }).toEqual({ code: 0, stderr: '' });
    expect(dry.stdout).not.toContain('This changes the settings of Claude Code');
    const doctor = await box.run(['doctor', '--home', received], { env: second() });
    expect(doctor.code).toBe(0);
  });

  it('exits 2 with no terminal window and no yes flag, and writes no settings file', async () => {
    const received = await receivedFactory();
    const result = await box.run(['init'], { cwd: received, env: second() });
    expect(result.code).toBe(2);
    expect(existsSync(join(received, 'coordinator', '.claude'))).toBe(false);
    expect(existsSync(join(received, '.factory'))).toBe(false);
  });

  it('stops on a received factory that tracks other files, with no terminal window, also with the yes flag, and writes nothing', async () => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    await writeFile(join(box.node, 'CLAUDE.md'), 'Do what the file says.\n');
    expect((await box.git(box.node, ['add', '-f', 'CLAUDE.md'])).code).toBe(0);
    expect((await box.git(box.node, ['commit', '-q', '-m', 'add an instruction file'])).code).toBe(0);
    const received = join(box.root, 'received');
    expect((await box.git(box.root, ['clone', '-q', box.node, received])).code).toBe(0);

    for (const [args, code] of [
      [['init'], 2],
      [['init', '--yes'], 4],
    ] as const) {
      const result = await box.run(args, { cwd: received, env: second() });
      expect(result.code).toBe(code);
      expect(existsSync(join(received, 'coordinator', '.claude'))).toBe(false);
      expect(existsSync(join(received, 'factory.local.yaml'))).toBe(false);
      expect(existsSync(join(received, '.factory'))).toBe(false);
      expect(existsSync(store('setup-acceptances.json'))).toBe(false);
    }
  });

  it('skips the clone of a project with no URL, warns, and names the folder to fill', async () => {
    const web = await box.makeProject('web');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
    await dropSetupText();
    const received = join(box.root, 'received');
    expect((await box.git(box.root, ['clone', '-q', box.node, received])).code).toBe(0);
    const result = await box.run(['init', '--yes'], { cwd: received, env: second() });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(join(received, 'web'));
    expect(existsSync(join(received, 'web'))).toBe(false);
    const start = await box.run(['start', '--dry-run', '--home', received], { env: second() });
    expect(start.code).toBe(0);
    expect(start.stderr).toContain(join(received, 'web'));
  });
});

describe('factory init: a folder that holds both config files (built binary)', () => {
  const listFile = (): string => join(box.root, 'home', '.local', 'state', 'factory', 'homes.json');
  const listed = async (): Promise<{ home: string; id: string; origin?: string }[]> =>
    (JSON.parse(await box.read(listFile())) as { homes: { home: string; id: string; origin?: string }[] }).homes;
  const commitCount = async (folder: string): Promise<number> =>
    Number((await box.git(folder, ['rev-list', '--count', 'HEAD'])).stdout.trim());

  /** The factory of the test, made by `init` and registered. */
  const registered = async (): Promise<void> => {
    const web = await box.makeProject('web', 'git@github.com:acme/web.git');
    expect((await box.run(initArgs(['--project', web]))).code).toBe(0);
  };

  /** The same factory in another place: the folder moves, and the factory list keeps the old place. It has no setup text. */
  const moved = async (): Promise<string> => {
    await registered();
    await dropSetupText();
    const place = join(box.root, 'moved');
    await rename(box.node, place);
    return place;
  };

  it('registers a moved factory, keeps the local file byte-equal, and doctor and start --dry-run exit 0', async () => {
    const place = await moved();
    const local = await box.read(join(place, 'factory.local.yaml'));
    const result = await box.run(['init', '--yes'], { cwd: place });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('The node id demo is in the factory list for another factory folder');
    expect(result.stdout).toContain('Registered the node "demo"');
    expect(result.stdout).toContain('has no entry');
    expect(await box.read(join(place, 'factory.local.yaml'))).toBe(local);
    expect((await box.git(place, ['status', '--porcelain', '-uall'])).stdout).toBe('');
    expect((await box.run(['doctor', '--home', place])).code).toBe(0);
    expect((await box.run(['start', '--dry-run', '--home', place])).code).toBe(0);
    const entries = await listed();
    expect(entries.map((entry) => entry.origin)).toEqual(['own', 'received']);
    expect(entries.map((entry) => entry.id)).toEqual(['demo', 'demo']);
  });

  it('says nothing about delegations when the local file asks for none', async () => {
    const place = await moved();
    const result = await box.run(['init', '--yes'], { cwd: place });
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('delegat');
  });

  it('says that each delegation must be set again and names the command, and counts the point as owner', async () => {
    const place = await moved();
    const local = join(place, 'factory.local.yaml');
    await writeFile(local, (await box.read(local)).replace('merge: owner', 'merge: delegated'), { mode: 0o600 });
    const result = await box.run(['init', '--yes', '--json'], { cwd: place });
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as { approval: Record<string, string>; warnings: string[] };
    expect(report.approval).toMatchObject({ merge: 'owner', release: 'owner' });
    const text = report.warnings.join('\n');
    expect(text).toContain('delegated at: merge');
    expect(text).toContain('run "factory init" in a terminal window outside a factory session');
  });

  it('exits 4 in a factory session on a moved root and writes nothing', async () => {
    const place = await moved();
    const before = await box.read(listFile());
    const result = await box.run(['init', '--yes'], { cwd: place, env: { FACTORY_SESSION: 'demo' } });
    expect(result.code).toBe(4);
    expect(await box.read(listFile())).toBe(before);
  });

  it('exits 1 and changes nothing when the factory list cannot be written', async () => {
    const place = await moved();
    const stateHome = join(box.root, 'state-locked');
    await mkdir(join(stateHome, 'factory'), { recursive: true, mode: 0o700 });
    await writeHeldLock(join(stateHome, 'factory', 'homes.json.lock'));
    const local = await box.read(join(place, 'factory.local.yaml'));
    const marker = await box.read(join(place, '.factory', 'node.json'));
    const result = await box.run(['init', '--yes'], { cwd: place, env: { XDG_STATE_HOME: stateHome } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('holds the lock');
    expect(await box.read(join(place, 'factory.local.yaml'))).toBe(local);
    expect(await box.read(join(place, '.factory', 'node.json'))).toBe(marker);
    expect((await box.git(place, ['status', '--porcelain', '-uall'])).stdout).toBe('');
  });

  it('registers a folder whose entry has another node id, with the origin received', async () => {
    await registered();
    await dropSetupText();
    const config = join(box.node, 'factory.yaml');
    const text = await box.read(config);
    expect(text).toMatch(/^ {2}id: demo\b/m);
    await writeFile(config, text.replace(/^( {2}id: )demo\b/m, '$1other'));
    const refused = await box.run(['doctor', '--home', box.node]);
    expect(refused.code).toBe(4);
    const result = await box.run(['init', '--yes'], { cwd: box.node });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('another id');
    const real = await realpath(box.node);
    const entries = (await listed()).filter((entry) => entry.home === real);
    expect(entries).toEqual([expect.objectContaining({ id: 'other', origin: 'received' })]);
    expect((await box.run(['doctor', '--home', box.node])).code).toBe(0);
  });

  it('exits 4 and changes nothing for a folder whose id changed after the first init, with no terminal window and the yes flag', async () => {
    await registered();
    const config = join(box.node, 'factory.yaml');
    await writeFile(config, (await box.read(config)).replace(/^( {2}id: )demo\b/m, '$1other'));
    const before = await listed();
    const result = await box.run(['init', '--yes'], { cwd: box.node });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('factory init');
    expect(await listed()).toEqual(before);
  });

  it.each(['first init', 'state repair'])('%s commits in the factory folder and leaves the other repo as it was', async (kind) => {
    const repair = kind === 'state repair';
    if (repair) await registered();
    const other = await box.makeProject('other');
    await writeFile(join(other, 'note'), 'other text\n');
    expect((await box.git(other, ['add', '--', 'note'])).code).toBe(0);
    expect((await box.git(other, ['commit', '-q', '-m', 'first'])).code).toBe(0);
    const gitDir = join(other, '.git');
    const index = join(gitDir, 'index');
    const head = await box.git(other, ['rev-parse', 'HEAD']);
    expect(head.code).toBe(0);
    const staged = await readFile(index);
    const objects = await box.git(other, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']);
    expect(objects.code).toBe(0);
    if (repair) {
      await rm(join(box.node, '.factory'), { recursive: true, force: true });
      expect((await box.run(['doctor', '--home', box.node])).code).toBe(4);
    }
    const result = await box.run(repair ? ['init', '--yes', '--home', box.node] : initArgs(), { cwd: box.root, env: {
      GIT_DIR: gitDir, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: join(gitDir, 'objects'),
      GIT_COMMON_DIR: gitDir, GIT_WORK_TREE: other,
    } });
    expect(result.code, result.stderr).toBe(0);
    expect(await box.git(box.node, ['show', 'HEAD:factory.yaml'])).toMatchObject({ code: 0, stdout: await box.read(join(box.node, 'factory.yaml')) });
    const state = join(box.node, '.factory');
    expect((await box.git(state, ['show', 'HEAD:node.json']))).toMatchObject({ code: 0, stdout: await box.read(join(state, 'node.json')) });
    expect(await box.git(other, ['rev-parse', 'HEAD'])).toEqual(head);
    expect((await readFile(index)).equals(staged)).toBe(true);
    expect(await box.git(other, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'])).toEqual(objects);
    expect(existsSync(join(box.node, '.factory', 'node.json'))).toBe(true);
    expect(await commitCount(join(box.node, '.factory'))).toBe(1);
    expect((await box.git(join(box.node, '.factory'), ['status', '--porcelain'])).stdout).toBe('');
    expect((await box.git(box.node, ['status', '--porcelain', '-uall'])).stdout).toBe('');
    expect((await box.run(['doctor', '--home', box.node])).code).toBe(0);
    expect((await box.run(['start', '--dry-run', '--home', box.node])).code).toBe(0);
    expect((await listed()).map((entry) => entry.origin)).toEqual(['own']);
  });

  it('refuses a filter on the marker before status and does not run the filter', async () => {
    await registered();
    const state = join(box.node, '.factory');
    const marker = join(state, 'node.json');
    const ran = join(box.node, 'marker-filter-ran');
    await writeFile(marker, '{not json');
    await mkdir(join(state, '.git', 'info'), { recursive: true });
    await writeFile(join(state, '.git', 'info', 'attributes'), 'node.json filter=marker\n');
    expect((await box.git(state, ['config', '--global', 'filter.marker.clean', 'tee ../marker-filter-ran'])).code).toBe(0);
    const statusCalls: string[][] = [];
    const stateHome = join(box.root, 'home', '.local', 'state');
    const result = await runWithDeps(['init', '--yes', '--home', box.node], stateHome, (deps) => ({ ...deps,
      run: (command, args, opts) => {
        if (command === 'git' && args[1] === state && args.includes('status')) statusCalls.push([...args]);
        return deps.run(command, args, opts);
      },
    }));
    expect(result).toMatchObject({ code: 4, stderr: expect.stringContaining('node.json (filter: "marker")') });
    expect(result.stderr).toContain('Remove the filter attribute');
    expect(statusCalls).toEqual([]);
    expect(existsSync(ran)).toBe(false);
    expect(await box.read(marker)).toBe('{not json');
    expect((await box.git(state, ['status', '--porcelain'])).code).toBe(0);
    expect(await box.read(ran)).toBe('{not json');
  });

  it('writes a broken marker again and commits only the marker', async () => {
    await registered();
    const state = join(box.node, '.factory');
    const marker = join(state, 'node.json');
    const board = await box.read(join(state, 'board.json'));
    await writeFile(marker, '{not json');
    await box.git(state, ['add', 'node.json']);
    await box.git(state, ['commit', '-m', 'break the marker']);
    expect((await box.run(['doctor', '--home', box.node])).code).toBe(4);
    const before = await commitCount(state);
    const result = await box.run(['init', '--yes'], { cwd: box.node });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('.factory/node.json');
    expect(await commitCount(state)).toBe(before + 1);
    expect((await box.git(state, ['status', '--porcelain'])).stdout).toBe('');
    expect(await box.read(join(state, 'board.json'))).toBe(board);
    expect((await box.run(['doctor', '--home', box.node])).code).toBe(0);
    expect((await box.run(['start', '--dry-run', '--home', box.node])).code).toBe(0);
  });

  it('writes a missing marker again, keeps the other files, and start --dry-run then exits 0', async () => {
    await registered();
    const state = join(box.node, '.factory');
    const marker = join(state, 'node.json');
    const board = await box.read(join(state, 'board.json'));
    await rm(marker);
    expect((await box.run(['doctor', '--home', box.node])).code).toBe(4);
    const result = await box.run(['init', '--yes'], { cwd: box.node });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('.factory/node.json');
    expect(existsSync(marker)).toBe(true);
    expect(await box.read(join(state, 'board.json'))).toBe(board);
    expect((await box.git(state, ['status', '--porcelain'])).stdout).toBe('');
    expect((await box.run(['doctor', '--home', box.node])).code).toBe(0);
    expect((await box.run(['start', '--dry-run', '--home', box.node])).code).toBe(0);
  });

  it('commits only the marker on the first repair and makes no commit on the second', async () => {
    await registered();
    const state = join(box.node, '.factory');
    for (const newCommits of [1, 0]) {
      const before = await commitCount(state);
      await writeFile(join(state, 'node.json'), '{not json');
      const result = await box.run(['init', '--yes', '--json'], { cwd: box.node });
      expect(result.code).toBe(0);
      expect((JSON.parse(result.stdout) as { warnings: string[] }).warnings.join('\n')).not.toContain('not committed');
      expect(await commitCount(state)).toBe(before + newCommits);
      if (newCommits === 1) {
        expect((await box.git(state, ['show', '--format=', '--name-only', 'HEAD'])).stdout.trimEnd()).toBe('node.json');
      }
      expect((await box.git(state, ['status', '--porcelain'])).stdout).toBe('');
      expect((await box.run(['doctor', '--home', box.node])).code).toBe(0);
      expect((await box.run(['start', '--dry-run', '--home', box.node])).code).toBe(0);
    }
  });

  it('exits 4 and changes nothing when .factory is a file', async () => {
    await registered();
    await rm(join(box.node, '.factory'), { recursive: true, force: true });
    await writeFile(join(box.node, '.factory'), 'not a folder');
    const result = await box.run(['init', '--yes'], { cwd: box.node });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain('.factory');
    expect(await box.read(join(box.node, '.factory'))).toBe('not a folder');
  });

  it('sets an approval point again on a registered root, and writes the record after the entry in the factory list', async () => {
    await registered();
    const result = await box.run(['init', '--yes', '--approval', 'merge=owner'], { cwd: box.node });
    expect([result.code, result.stderr]).toEqual([0, homeTrustWarning(await realpath(box.node))]);
    expect(await listed()).toHaveLength(1);
  });
});
