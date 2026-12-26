import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok, type Result } from '../../src/core/result.js';
import { startedElsewhere } from '../../src/launch/tmux-run.js';
import {
  coordinatorFolderArgs,
  newWindowArgs,
  paneFolderArgs,
  respawnPaneArgs,
  runnerWindowArgs,
  splitWorkerPaneArgs,
  startSteps,
  type TmuxArgs,
} from '../../src/launch/tmux.js';
import { INPUT_BOX, makeSandbox, removeOpenSandboxes, tmuxSocketOf, type RunResult, type Sandbox } from './harness.js';
import { scaled } from './load.js';

const tmuxVersion = spawnSync('tmux', ['-V'], { encoding: 'utf8' }).stdout ?? '';
const [major = 0] = (/(\d+)\./.exec(tmuxVersion)?.slice(1) ?? []).map(Number);
const hasTmux = major >= 3;
if (!hasTmux) console.warn('tmux-folder.test.ts is skipped: tmux 3.0 or newer is not installed.');

const POLL_STEP_MS = 100;
const POLL_STEPS = scaled(50);
const PANE_PROGRAM = ['sleep', '300'] as const;
/** Folder names that the expansion of tmux changes, or that end a tmux command. */
const NAMES = ['C#Stuff', '#S', '#{x}', '#(date)', 'a#', '##', '###x', 'a#[b', 'x;', 'b\u00f6 #h'];

let box: Sandbox;
/** The real path of the folder of the test: tmux reports real paths. */
let root: string;
let work: string;
let tmuxEnv: Record<string, string>;
let deps: Deps;

/** A tmux client with no UTF-8 locale, on the server of this test only: TMUX_TMPDIR names its folder, and TMUX is not set. */
const tmux = (args: readonly string[]): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile('tmux', [...args], { env: tmuxEnv, cwd: work, encoding: 'utf8', timeout: scaled(20_000) }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr });
    });
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const argsOf = <T>(result: Result<T, string>): T => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

/** Run one tmux call that must work, and give its output without the line end. */
const run = async (args: TmuxArgs): Promise<string> => {
  const result = await tmux(args);
  expect(result.code, `${args.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout.trimEnd();
};

/** The folder of the program of a pane, after tmux moved the program into it. */
const folderOf = async (target: string): Promise<string> => run(['-u', 'display-message', '-p', '-t', target, '#{pane_current_path}']);

const expectStartedIn = async (paneId: string, folder: string): Promise<void> => {
  expect(await startedElsewhere(deps, argsOf(paneFolderArgs(paneId)), folder)).toBe(false);
  expect(await folderOf(paneId)).toBe(folder);
};

const folderNamed = async (name: string): Promise<string> => {
  const folder = join(work, name);
  await mkdir(folder, { recursive: true });
  return folder;
};

const splitIn = (folder: string): Promise<string> =>
  run(argsOf(splitWorkerPaneArgs({ id: 'demo', cwd: folder, command: PANE_PROGRAM })));

/** The names of all entries below the folder of the test. */
const entries = async (): Promise<string[]> => (await readdir(root, { recursive: true })).map((path) => basename(path));

beforeEach(async () => {
  box = await makeSandbox();
  root = await realpath(box.root);
  work = join(root, 'work');
  await mkdir(work, { recursive: true });
  tmuxEnv = { ...box.env, LANG: 'C', LC_ALL: 'C', SHELL: '/bin/sh' };
  deps = {
    ...createNodeDeps(),
    run: async (_command, args) => {
      const result = await tmux(args);
      return ok({ exitCode: result.code, stdout: result.stdout, stderr: result.stderr });
    },
  };
});

afterEach(async () => {
  try {
    // Stop the server of this test only: the socket is below the folder of the sandbox.
    if (hasTmux) await tmux(['-S', tmuxSocketOf(box.root), 'kill-server']);
  } finally {
    await box.remove();
  }
});

afterAll(removeOpenSandboxes);

const startServer = async (): Promise<void> => {
  await run(['new-session', '-d', '-s', 'demo', '-n', 'view', '-c', work, '--', ...PANE_PROGRAM]);
  await run(argsOf(newWindowArgs('demo', 'workers', work)));
};

describe.skipIf(!hasTmux)('the folder of a pane in a real tmux', () => {
  it.each(NAMES)('starts a worker pane in exactly the folder %j', async (name) => {
    await startServer();
    const folder = await folderNamed(name);
    await expectStartedIn(await splitIn(folder), folder);
  });

  it('starts a new window, a runner window and a respawned pane in exactly the folder', async () => {
    await startServer();
    const folder = await folderNamed('C#Stuff #{x} b\u00f6');
    await run(argsOf(newWindowArgs('demo', 'second', folder)));
    await expectStartedIn(await run(['list-panes', '-t', '=demo:second', '-F', '#{pane_id}']), folder);
    const runner = await run(argsOf(runnerWindowArgs({ id: 'demo', cwd: folder, path: tmuxEnv['PATH'] ?? '', command: PANE_PROGRAM })));
    await expectStartedIn(runner, folder);
    const pane = await splitIn(work);
    await run(['set-option', '-p', '-t', pane, 'remain-on-exit', 'on']);
    await run(['respawn-pane', '-k', '-t', pane, '--', 'true', 'ends']);
    for (let step = 0; step < POLL_STEPS; step += 1) {
      if (await run(['display-message', '-p', '-t', pane, '#{pane_dead}']) === '1') break;
      await sleep(POLL_STEP_MS);
    }
    await run(argsOf(respawnPaneArgs(pane, folder, PANE_PROGRAM)));
    await expectStartedIn(pane, folder);
  });

  it('starts every window of a session in exactly the coordinator folder below a folder with a hash sign', async () => {
    const coordinatorDir = await folderNamed('C#S #(x)/coordinator');
    const board = ['/bin/sh', '-c', 'exec sleep 300', 'board'] as const;
    const steps = argsOf(startSteps({ id: 'demo', home: join(coordinatorDir, '..'), coordinatorDir, launch: PANE_PROGRAM, program: board }));
    for (const step of steps) await run(step);
    expect(await startedElsewhere(deps, coordinatorFolderArgs('demo'), coordinatorDir)).toBe(false);
    const panes = (await run(['list-panes', '-s', '-t', '=demo:', '-F', '#{pane_id}'])).split('\n');
    expect(panes).toHaveLength(3);
    for (const pane of panes) await expectStartedIn(pane, coordinatorDir);
  });

  it('runs no command that a folder name holds', async () => {
    await startServer();
    // The client stays for a second, which gives a command of a format the time to run.
    const wait = [';', 'run-shell', 'sleep 1'];
    const folder = await folderNamed('#(touch made)');
    await run([...argsOf(splitWorkerPaneArgs({ id: 'demo', cwd: folder, command: PANE_PROGRAM })), ...wait]);
    expect(await entries()).not.toContain('made');
    // The same wait with the name as it is shows that this test sees such a command.
    const raw = await folderNamed('#(touch seen)');
    await run(['split-window', '-d', '-t', '=demo:view', '-c', raw, '--', ...PANE_PROGRAM, ...wait]);
    expect(await entries()).toContain('seen');
  });

  it('sees a pane that tmux started in another folder than the asked one', async () => {
    await startServer();
    const folder = await folderNamed('C#Stuff');
    const pane = await run(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', '=demo:workers', '-c', folder, '--', ...PANE_PROGRAM]);
    expect(await startedElsewhere(deps, argsOf(paneFolderArgs(pane)), folder)).toBe(true);
  });
});

/** The fake claude adds the folder where it runs, and the factory folder of its environment, to two lists. Then it sleeps. */
const fakeClaude = (dir: string): string =>
  [
    '#!/bin/sh',
    `printf '%s\\n' "$FACTORY_HOME" >> '${join(dir, 'homes')}'`,
    `pwd -P >> '${join(dir, 'folders')}'`,
    INPUT_BOX,
    'exec sleep 300',
    '',
  ].join('\n');

/** Wait until the fake claude ran this many times, and give the folders in order. The wait has an upper bound. */
const launchFolders = async (dir: string, count: number): Promise<string[]> => {
  for (let step = 0; step < POLL_STEPS; step += 1) {
    const lines = (await readFile(join(dir, 'folders'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
    if (lines.length >= count) return lines;
    await sleep(POLL_STEP_MS);
  }
  throw new Error(`the fake claude did not run ${count} times`);
};

describe.skipIf(!hasTmux)('factory with a hash sign in its folder names (built binary, no UTF-8 locale)', () => {
  it('starts the coordinator, a worker with a folder and a worker with a copy each in its own folder', async () => {
    const bin = join(root, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'claude'), fakeClaude(root));
    await chmod(join(bin, 'claude'), 0o755);
    const env = { ...tmuxEnv, PATH: `${bin}:${tmuxEnv['PATH'] ?? ''}` };
    const home = join(root, 'C#S #{x} home', 'node');
    const source = await box.makeProject('web');
    expect((await box.git(source, ['commit', '--allow-empty', '-q', '-m', 'first'])).code).toBe(0);
    const folder = await folderNamed('C#Stuff #(y) b\u00f6');
    const factory = async (...args: string[]): Promise<void> => {
      const result = await box.run([...args, '--home', home], { env });
      expect(result.code, result.stderr).toBe(0);
    };

    await factory('init', '--yes', '--name', 'demo', '--owner-name', 'Test Owner', '--project', source);
    await factory('start');
    await launchFolders(root, 1);
    await factory('worker', 'new', 'alpha', '--in', folder);
    await launchFolders(root, 2);
    await factory('worker', 'new', 'beta', '--project', 'web', '--yes');

    expect(await launchFolders(root, 3)).toEqual([join(home, 'coordinator'), folder, join(home, 'work-copies', 'web', 'beta')]);
    // The words of the program and the home option of the session keep the name as it is.
    expect(await readFile(join(root, 'homes'), 'utf8')).toBe(`${home}\n`.repeat(3));
    expect((await run(['-u', 'show-options', '-q', '-v', '-t', '=demo:', '@factory_home']))).toBe(home);
  });
});
