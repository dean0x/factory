import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../src/core/deps.js';
import {
  currentCommonDir, currentConfigValue, currentWorkTreeTop, gitInit, requireNoReservedFilterNames,
  requireStateRepoReady, requireWorkTreeTop, stateStatusOf, type StateRepoReady,
} from '../../src/core/git.js';
import { saveState } from '../../src/state/save.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { commands } from '../../src/names.js';
import { makeSandbox, removeOpenSandboxes, type RunResult, type Sandbox } from './harness.js';
import { scaled } from './load.js';

/**
 * The checks that run before a step changes the state repo, with real git in a scratch folder with its own HOME and git identity:
 * the names of the filter drivers in the git config, and the ready check (no conflict, no filter on a file of the save).
 * The calls run in the test process, with the git of the scratch HOME.
 */

let box: Sandbox;
let stateDir: string;
let deps: Deps;

/** The time that the start of a test may take: the sandbox, the state repo and the first commit. */
const SETUP_TIMEOUT_MS = scaled(30_000);

/** The names of the environment that make git read the scratch HOME and nothing else. The in-process calls need them. */
const GIT_ENV_NAMES = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT'] as const;

const BOARD = 'board.json';

const git = (args: readonly string[]): Promise<RunResult> => box.git(stateDir, args);

const mustGit = async (args: readonly string[]): Promise<RunResult> => {
  const result = await git(args);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed (${result.code}): ${result.stderr}`);
  return result;
};

beforeEach(async () => {
  box = await makeSandbox();
  for (const name of GIT_ENV_NAMES) vi.stubEnv(name, box.env[name]);
  stateDir = join(box.root, 'node', '.factory');
  await mkdir(stateDir, { recursive: true });
  await mustGit(['init', '-q', '-b', 'main']);
  await writeFile(join(stateDir, BOARD), '{}\n');
  await mustGit(['add', '-A']);
  await mustGit(['commit', '-q', '-m', 'first']);
  deps = { ...createNodeDeps(), cwd: stateDir };
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  vi.unstubAllEnvs();
  await box.remove();
});

afterAll(removeOpenSandboxes);

describe('the ready check of the state repo', () => {
  const stageGitlink = async (): Promise<void> => {
    const head = (await mustGit(['rev-parse', 'HEAD'])).stdout.trim();
    await mustGit(['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
  };

  it('goes on with a submodule pointer that the owner staged, and the save leaves it staged', async () => {
    await stageGitlink();
    const checked = await ready();
    if (!checked.ok) throw new Error(checked.error.message);
    expect(await saveBoard(checked.value)).toMatchObject({ kind: 'saved', committed: true });
    expect((await mustGit(['show', '--format=', '--name-only', 'HEAD'])).stdout).toBe(`${BOARD}\n`);
    expect((await mustGit(['status', '--porcelain', '--ignore-submodules=dirty'])).stdout).toBe('AD sub\n');
  });

  it('returns the checked HEAD and old entry of a clean path', async () => {
    const head = (await mustGit(['rev-parse', 'HEAD'])).stdout.trim();
    const id = (await mustGit(['rev-parse', `HEAD:${BOARD}`])).stdout.trim();
    expect(await requireStateRepoReady(deps, stateDir, [BOARD], commands.upgrade)).toEqual({
      ok: true, value: { head, paths: [BOARD], oldEntries: new Map([[BOARD, { mode: '100644', kind: 'blob', id, size: 3, path: BOARD }]]) },
    });
  });
});

/**
 * A program that git runs for a filter, a hook or a file monitor: it writes the marker file. A filter also passes its input on,
 * and a hook or a file monitor reads none.
 */
const writeProgram = async (name: string, passInput = false): Promise<{ readonly program: string; readonly marker: string }> => {
  const program = join(box.root, `${name}.sh`);
  const marker = join(box.root, `${name}.marker`);
  await writeFile(program, `#!/bin/sh\n: > '${marker}'\n${passInput ? 'cat\n' : ''}`);
  await chmod(program, 0o755);
  return { program, marker };
};

const appendToLocalConfig = (text: string): Promise<void> => appendFile(join(stateDir, '.git', 'config'), text);

const configSources = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'] as const;

const setCommandConfig = (source: typeof configSources[number], key: string, value: string): void => {
  if (source === 'GIT_CONFIG_PARAMETERS') {
    vi.stubEnv(source, `'${key}=${value}'`);
  } else {
    vi.stubEnv(source, '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', key);
    vi.stubEnv('GIT_CONFIG_VALUE_0', value);
  }
};

const saveBoard = async (checked: StateRepoReady) => {
  await mkdir(join(stateDir, 'locks'));
  return saveState(deps, { stateDir, ready: checked, message: 'save the board', command: commands.upgrade,
    files: [{ path: BOARD, expected: '{}\n', text: '{"new":true}\n' }] });
};
const ready = (target = deps) => requireStateRepoReady(target, stateDir, [BOARD], commands.upgrade);
const expectReady = async () => expect(await ready()).toMatchObject({ ok: true });

const selectStateRepo = (): void => {
  const dir = join(stateDir, '.git');
  vi.stubEnv('GIT_DIR', dir);
  vi.stubEnv('GIT_WORK_TREE', stateDir);
  vi.stubEnv('GIT_INDEX_FILE', join(dir, 'index'));
  vi.stubEnv('GIT_OBJECT_DIRECTORY', join(dir, 'objects'));
  vi.stubEnv('GIT_COMMON_DIR', dir);
};

it('uses the repository that the parent command selects for the current folder', async () => {
  const current = { ...deps, cwd: await box.makeProject('source') };
  await mustGit(['config', 'user.name', 'Current Owner']);
  selectStateRepo();
  expect(await currentWorkTreeTop(current)).toBe(await realpath(stateDir));
  expect(await currentCommonDir(current)).toBe(join(stateDir, '.git'));
  expect(await currentConfigValue(current, 'user.name')).toBe('Current Owner');
});

describe('the state repo of a Git child', () => {
  it('commits in the state folder and leaves the other repo as it was', async () => {
    const oldHead = (await mustGit(['rev-parse', 'HEAD'])).stdout;
    const fresh = join(box.root, 'fresh-state');
    await mkdir(join(fresh, 'locks'), { recursive: true });
    selectStateRepo();

    expect(await gitInit(deps, fresh)).toMatchObject({ ok: true });
    expect(await requireWorkTreeTop(deps, fresh, '.factory')).toMatchObject({ ok: true });
    const ready = await requireStateRepoReady(deps, fresh, ['note'], commands.init);
    if (!ready.ok) throw new Error(ready.error.message);
    expect(await saveState(deps, { stateDir: fresh, ready: ready.value, message: 'first state', command: commands.init,
      files: [{ path: 'note', expected: null, text: 'new state\n' }],
    })).toMatchObject({ kind: 'saved', committed: true });
    expect(await box.git(fresh, ['show', 'HEAD:note'])).toMatchObject({ code: 0, stdout: 'new state\n' });
    expect((await mustGit(['rev-parse', 'HEAD'])).stdout).toBe(oldHead);
    expect((await mustGit(['status', '--porcelain'])).stdout).toBe('');
  });

  it('reads a state worktree whose Git entry is a file', async () => {
    const linked = join(box.root, 'linked');
    await mustGit(['worktree', 'add', '-q', '-b', 'linked', linked]);
    expect(await stateStatusOf(deps, linked)).toEqual({ ok: true, value: [] });
  });
});

describe('the git steps of the state repo start no file monitor program', () => {
  it('reads the status without the program that the local config names for the file monitor, where git itself starts it', async () => {
    const { program, marker } = await writeProgram('monitor');
    await appendToLocalConfig(`[core]\n\tfsmonitor = ${program}\n`);

    const status = await stateStatusOf(deps, stateDir);

    expect(status).toEqual({ ok: true, value: [] });
    expect(existsSync(marker), 'the file monitor program ran').toBe(false);
    // Control: a plain status of git starts that program, so the marker proves the state step kept it from running.
    await mustGit(['status', '--porcelain']);
    expect(existsSync(marker), 'the control did not start the file monitor program').toBe(true);
  });
});

describe('the state config from the parent command', () => {
  it.each(configSources.flatMap((source) => ['filter.x.clean', 'hook.x.command'].map((key) => [source, key] as const)))(
    'goes on for %s with %s when no file of the save has the filter, without a program start', async (source, key) => {
      await expectReady();
      const { program, marker } = await writeProgram('command', true);
      setCommandConfig(source, key, program);

      const checked = await ready();
      if (!checked.ok) throw new Error(checked.error.message);
      expect(await saveBoard(checked.value)).toMatchObject({ kind: 'saved', committed: true });
      expect(existsSync(marker)).toBe(false);
    },
  );
});

const reservedScopes = ['local', 'worktree', 'global', 'system', 'command'] as const;

const setReservedFilter = async (scope: typeof reservedScopes[number], name: string, program: string): Promise<void> => {
  if (scope === 'command') return setCommandConfig('GIT_CONFIG_COUNT', `filter.${name}.clean`, program);
  const text = `[filter "${name}"]\n\tclean = ${program}\n`;
  if (scope === 'local') return appendToLocalConfig(text);
  if (scope === 'global') return appendFile(box.env['GIT_CONFIG_GLOBAL'] ?? '', text);
  if (scope === 'worktree') {
    await appendToLocalConfig('[extensions]\n\tworktreeConfig = true\n');
    return writeFile(join(stateDir, '.git', 'config.worktree'), text);
  }
  const system = join(box.root, 'gitconfig-system');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  vi.stubEnv('GIT_CONFIG_SYSTEM', system);
  return writeFile(system, text);
};

const enableGlobalFilter = async () => {
  const filter = await writeProgram('attr-filter', true);
  await appendFile(box.env['GIT_CONFIG_GLOBAL'] ?? '', `[filter "checked"]\n\tclean = ${filter.program}\n`);
  return filter.marker;
};

describe('attributes of state save paths', () => {
  it.each(['.gitattributes', '.git/info/attributes'])(
    'refuses a filter before status with %s', async (file) => {
      const marker = await enableGlobalFilter();
      await expectReady();
      await writeFile(join(stateDir, file), `${BOARD} filter=checked\n`);
      const run = vi.fn(deps.run);
      expect(await ready({ ...deps, run })).toMatchObject({ ok: false, error: {
        kind: 'safety', message: expect.stringMatching(/board\.json.*filter.*checked/),
        hint: expect.stringContaining('use "git status", "git diff" and "git diff --cached" to check the files before you commit.'),
      } });
      expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
      expect(existsSync(marker)).toBe(false);
      await mustGit(['add', '--renormalize', BOARD]);
      expect(existsSync(marker), 'the control did not start the filter').toBe(true);
    },
  );

  it.each([true, false].flatMap((committed) => ['briefs', 'notes'].map((folder) => [committed, folder] as const)))(
    'checks a moved file (committed: %s) for a filter at %s', async (committed, folder) => {
      const marker = await enableGlobalFilter();
      const path = 'briefs/a note.md';
      await mkdir(join(stateDir, 'briefs'));
      await writeFile(join(stateDir, path), 'owner text\n');
      await mustGit(['add', path]);
      if (committed) await mustGit(['commit', '-qm', 'add note']);
      const run = vi.fn(deps.run);
      const check = () => requireStateRepoReady({ ...deps, run }, stateDir, [BOARD], commands.upgrade, {
        folderMoves: [{ from: 'briefs', to: 'notes' }],
      });
      const control = await check();
      expect(control).toMatchObject({ ok: true, value: { paths: committed
        ? [BOARD, 'briefs', 'notes', path, 'notes/a note.md'] : [BOARD, 'briefs', 'notes'] } });
      expect(control.ok && control.value.oldEntries.has(path)).toBe(committed);
      run.mockClear();
      await writeFile(join(stateDir, '.git', 'info', 'attributes'), `"${folder}/a note.md" filter=checked\n`);
      expect(await check()).toMatchObject({ ok: false, error: {
        kind: 'safety', message: expect.stringContaining(`${folder}/a note.md`),
      } });
      expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
      expect(existsSync(marker)).toBe(false);
    },
  );
});

describe('an unfinished state merge', () => {
  it('refuses a conflict left in the index after Git forgets the merge', async () => {
    await expectReady();
    await mustGit(['switch', '-qc', 'side']);
    await writeFile(join(stateDir, BOARD), '{"side":true}\n');
    await mustGit(['commit', '-qam', 'edit on side']);
    await mustGit(['switch', '-q', 'main']);
    await writeFile(join(stateDir, BOARD), '{"main":true}\n');
    await mustGit(['commit', '-qam', 'edit on main']);
    expect(await git(['merge', 'side'])).toMatchObject({ code: 1 });
    await mustGit(['merge', '--quit']);
    const status = (await mustGit(['status', '--porcelain'])).stdout;
    expect(status).toContain(`UU ${BOARD}`);

    for (const result of [await ready(), await requireStateRepoReady(deps, stateDir, [BOARD.toUpperCase()], commands.upgrade)]) {
      expect(result).toMatchObject({ ok: false, error: {
        message: expect.stringContaining(BOARD), hint: expect.stringMatching(/^Finish the (merge|open change)(?!.*git -C)/),
      } });
    }
    expect((await mustGit(['status', '--porcelain'])).stdout).toBe(status);
  });

  it.each([false, true])('refuses with a staged change: %s', async (staged) => {
    await expectReady();
    if (staged) {
      await writeFile(join(stateDir, BOARD), '{"resolved":true}\n');
      await mustGit(['add', BOARD]);
    }
    const head = (await mustGit(['rev-parse', 'HEAD'])).stdout;
    await writeFile(join(stateDir, '.git', 'MERGE_HEAD'), head);
    const run = vi.fn(deps.run);
    expect(await ready({ ...deps, run })).toMatchObject({ ok: false, error: {
      message: expect.stringContaining('merge'), hint: expect.stringContaining('Finish the merge'),
    } });
    expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
  });
});

describe('filter names that Git cannot distinguish from an attribute state', () => {
  it.each(reservedScopes.flatMap((scope) => ['unset', 'unspecified'].map((name) => [scope, name] as const)))(
    'refuses a %s filter named %s', async (scope, name) => {
      await expectReady();
      const { program, marker } = await writeProgram('reserved', true);
      await setReservedFilter(scope, name, program);

      expect(await ready()).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringContaining(`filter.${name}.clean`) } });
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('finds a reserved name in a file that the local config includes', async () => {
    const included = join(box.root, 'filter.cfg');
    await writeFile(included, '[filter "unset"]\n\tclean = cat\n');
    await appendToLocalConfig(`[include]\n\tpath = ${included}\n`);
    expect(await requireNoReservedFilterNames(deps, stateDir, commands.upgrade)).toMatchObject({
      ok: false, error: { kind: 'failure', message: expect.stringContaining('filter.unset.clean') },
    });
  });
});

describe('a state repo whose local config names a program', () => {
  it('saves with a filter that no file of the save has, and stops with exit 4 when a file of the save has it', async () => {
    const { program, marker } = await writeProgram('filter', true);
    const included = join(box.root, 'filter.cfg');
    await writeFile(included, `[filter "x"]\n\tclean = ${program}\n\tsmudge = ${program}\n`);
    await appendToLocalConfig(`[include]\n\tpath = ${included}\n`);
    await writeFile(join(stateDir, '.gitattributes'), '*.txt filter=x\n');
    await writeFile(join(stateDir, 'notes.txt'), 'one\n');

    const checked = await ready();
    if (!checked.ok) throw new Error(checked.error.message);
    expect(await saveBoard(checked.value)).toMatchObject({ kind: 'saved', committed: true });
    await writeFile(join(stateDir, '.gitattributes'), '* filter=x\n');
    expect(await ready()).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringMatching(/board\.json.*filter.*x/) } });
    expect(existsSync(marker), 'the filter program ran').toBe(false);

    // Control: git itself starts that program when a file matches the filter.
    await mustGit(['add', 'notes.txt']);
    expect(existsSync(marker), 'the control did not start the filter program').toBe(true);
  });

  it('saves and starts no hook that the local config or the folder names', async () => {
    const { program, marker } = await writeProgram('hook');
    const named = await writeProgram('named-hook');
    // Git accepts no hook with the name of an event.
    await appendToLocalConfig(['reference-transaction', 'post-index-change', 'pre-commit', 'post-commit']
      .map((event) => `[hook "own-${event}"]\n\tevent = ${event}\n\tcommand = ${named.program}\n`).join(''));
    const hook = join(stateDir, '.git', 'hooks', 'reference-transaction');
    await mkdir(join(stateDir, '.git', 'hooks'), { recursive: true });
    await writeFile(hook, `#!/bin/sh\nexec '${program}'\n`);
    await chmod(hook, 0o755);

    const checked = await ready();
    if (!checked.ok) throw new Error(checked.error.message);
    expect(await saveBoard(checked.value)).toMatchObject({ kind: 'saved', committed: true });
    expect(existsSync(marker), 'the hook program ran').toBe(false);
    const [major = 0, minor = 0] = ((await mustGit(['--version'])).stdout.match(/\d+/g) ?? []).map(Number);
    // Git 2.54 can still start a hook that the config names.
    if (major !== 2 || minor !== 54) expect(existsSync(named.marker), 'the hook program of the config ran').toBe(false);

    // Control: git itself starts the hook of the folder, and from git 2.54 also the hook of the config.
    await rm(named.marker, { force: true });
    await mustGit(['commit', '-q', '--allow-empty', '-m', 'control']);
    expect(existsSync(marker), 'the control did not start the hook program').toBe(true);
    const readsNamedHooks = major > 2 || (major === 2 && minor >= 54);
    expect(existsSync(named.marker), 'the control and the hook of the config').toBe(readsNamedHooks);
  });
});
