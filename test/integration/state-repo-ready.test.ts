import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../../src/core/deps.js';
import {
  addWorkTree, branchExists, currentCommonDir, currentConfigValue, currentWorkTreeTop, fetchBranches, gitInit,
  remoteBranchHeadOf, requireCleanStatePath, requireStateConfigSafe, requireStateRepoReady, requireWorkTreeTop, stateStatusOf, trackedFilesOf,
} from '../../src/core/git.js';
import { guardSourceOf } from '../../src/guards/effective.js';
import { guardStateOf, installGuard } from '../../src/state/guard.js';
import { saveState } from '../../src/state/save.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { commands } from '../../src/names.js';
import { makeSandbox, removeOpenSandboxes, type RunResult, type Sandbox } from './harness.js';
import { scaled } from './load.js';

/**
 * The checks that run before a step changes the state repo, with real git in a scratch folder with its own HOME and git identity:
 * the git config check (a program that the config names must not start) and the ready check (the index holds no staged change).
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

const mustGit = async (args: readonly string[], dir = stateDir): Promise<RunResult> => {
  const result = await box.git(dir, args);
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

describe('the ready check of the state repo with a staged submodule pointer', () => {
  const stageGitlink = async (): Promise<void> => {
    const head = (await mustGit(['rev-parse', 'HEAD'])).stdout.trim();
    await mustGit(['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
  };

  it('stops, and names the staged path, when the index holds a submodule pointer that the owner staged', async () => {
    await stageGitlink();
    const ready = await requireStateRepoReady(deps, stateDir, [BOARD], 'the upgrade', commands.upgrade);
    expect(ready).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringContaining('has staged changes: sub') } });
  });

  it('returns the checked HEAD and old entry of a clean path', async () => {
    const head = (await mustGit(['rev-parse', 'HEAD'])).stdout.trim();
    const id = (await mustGit(['rev-parse', `HEAD:${BOARD}`])).stdout.trim();
    expect(await requireStateRepoReady(deps, stateDir, [BOARD], 'the upgrade', commands.upgrade)).toEqual({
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

const ready = (target = deps) => requireStateRepoReady(target, stateDir, [BOARD], 'the upgrade', commands.upgrade);
const expectReady = async () => expect(await ready()).toMatchObject({ ok: true });

const selectStateRepo = (): void => {
  const dir = join(stateDir, '.git');
  vi.stubEnv('GIT_DIR', dir);
  vi.stubEnv('GIT_WORK_TREE', stateDir);
  vi.stubEnv('GIT_INDEX_FILE', join(dir, 'index'));
  vi.stubEnv('GIT_OBJECT_DIRECTORY', join(dir, 'objects'));
  vi.stubEnv('GIT_COMMON_DIR', dir);
};

describe('the repository of the selected folder', () => {
  it.each(['work copy', 'fetch and branch reads', 'tracked files', 'current folder'] as const)(
    'uses the repository for %s', async (step) => {
      const source = await box.makeProject('source');
      const clone = join(box.root, 'project');
      await writeFile(join(source, 'factory.yaml'), 'name: demo\n');
      await mustGit(['add', 'factory.yaml'], source);
      await mustGit(['commit', '-q', '-m', 'first'], source);
      await mustGit(['clone', '-q', source, clone], box.root);
      await mustGit(['branch', 'topic'], source);
      await mustGit(['branch', 'local'], clone);
      await mustGit(['config', 'user.name', 'Current Owner']);
      const head = (await mustGit(['rev-parse', 'HEAD'], source)).stdout.trim();
      const otherState = async () => ({
        head: (await mustGit(['rev-parse', 'HEAD'])).stdout,
        refs: (await mustGit(['for-each-ref'])).stdout,
        index: await readFile(join(stateDir, '.git', 'index')),
        objects: (await mustGit(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'])).stdout,
      });
      const before = await otherState();
      selectStateRepo();

      switch (step) {
        case 'work copy': {
          const copy = join(box.root, 'copy');
          expect(await addWorkTree(deps, clone, 'copy', copy)).toMatchObject({ ok: true });
          expect(await box.read(join(copy, 'factory.yaml'))).toBe('name: demo\n');
          expect((await mustGit(['worktree', 'list', '--porcelain'], clone)).stdout).toContain(await realpath(copy));
          break;
        }
        case 'fetch and branch reads':
          expect(await fetchBranches(deps, clone, 'origin', 'worker', ['topic'])).toMatchObject({ ok: true });
          expect(await remoteBranchHeadOf(deps, clone, 'origin', 'topic')).toEqual({ ok: true, value: head });
          expect(await branchExists(deps, clone, 'local')).toEqual({ ok: true, value: true });
          break;
        case 'tracked files':
          expect(await trackedFilesOf(deps, clone)).toEqual({ ok: true, value: { paths: ['factory.yaml'], reachedCap: false } });
          break;
        case 'current folder': {
          const current = { ...deps, cwd: clone };
          expect(await currentWorkTreeTop(current)).toBe(await realpath(stateDir));
          expect(await currentCommonDir(current)).toBe(join(stateDir, '.git'));
          expect(await currentConfigValue(current, 'user.name')).toBe('Current Owner');
          break;
        }
      }
      expect(await otherState()).toEqual(before);
    },
  );
});

describe('the state repo of a Git child', () => {
  it('commits in the state folder and leaves the other repo as it was', async () => {
    const oldHead = (await mustGit(['rev-parse', 'HEAD'])).stdout;
    const fresh = join(box.root, 'fresh-state');
    await mkdir(join(fresh, 'locks'), { recursive: true });
    selectStateRepo();

    expect(await gitInit(deps, fresh)).toMatchObject({ ok: true });
    expect(await requireWorkTreeTop(deps, fresh, '.factory')).toMatchObject({ ok: true });
    const ready = await requireStateRepoReady(deps, fresh, ['note'], 'the save', commands.init);
    if (!ready.ok) throw new Error(ready.error.message);
    expect(await saveState(deps, { stateDir: fresh, ready: ready.value, message: 'first state', command: commands.init,
      files: [{ path: 'note', expected: null, text: 'new state\n' }],
    })).toMatchObject({ kind: 'saved', committed: true });
    expect(await box.git(fresh, ['show', 'HEAD:note'])).toMatchObject({ code: 0, stdout: 'new state\n' });
    expect((await mustGit(['rev-parse', 'HEAD'])).stdout).toBe(oldHead);
    expect((await mustGit(['status', '--porcelain'])).stdout).toBe('');
  });

  it.each(configSources)('uses the named work tree even when %s sets core.worktree', async (source) => {
    await expectReady();
    setCommandConfig(source, 'core.worktree', box.root);
    await expectReady();
  });

  it.each(configSources)('uses the named work tree even when %s sets core.bare', async (source) => {
    await expectReady();
    setCommandConfig(source, 'core.bare', 'true');
    await expectReady();
  });

  it('reads a state worktree whose Git entry is a file', async () => {
    const linked = join(box.root, 'linked');
    await mustGit(['worktree', 'add', '-q', '-b', 'linked', linked]);
    expect(await stateStatusOf(deps, linked)).toEqual({ ok: true, value: [] });
  });

  it.each(configSources)('reports the delete guard off before and after an install when %s sets another hook path', async (source) => {
    expect(await installGuard(deps, stateDir, stateDir)).toMatchObject({ ok: true });
    expect(await guardStateOf(deps, stateDir)).toEqual({ ok: true, value: { on: true } });
    setCommandConfig(source, 'core.hooksPath', join(box.root, 'other-hooks'));

    const off = { ok: true, value: { on: false, kind: 'hooks-path' } };
    expect(await guardStateOf(deps, stateDir)).toMatchObject(off);
    expect(await installGuard(deps, stateDir, stateDir)).toMatchObject({ ok: true });
    expect(await guardStateOf(deps, stateDir)).toMatchObject(off);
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
    'refuses %s with %s before status, without a program start', async (source, key) => {
      await expectReady();
      const { program, marker } = await writeProgram('command', true);
      const run = vi.fn(deps.run);
      setCommandConfig(source, key, program);

      expect(await ready({ ...deps, run })).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining(key) } });
      expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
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

const withoutGitSafety = (): Deps => ({ ...deps, guards: guardSourceOf({
  home: dirname(stateDir), values: { 'git-safety': 'off' }, state: null,
}) });

const enableGlobalFilter = async () => {
  const filter = await writeProgram('attr-filter', true);
  await appendFile(box.env['GIT_CONFIG_GLOBAL'] ?? '', `[filter "checked"]\n\tclean = ${filter.program}\n`);
  return filter.marker;
};

describe('attributes of state save paths', () => {
  it.each([true, false].flatMap((on) => ['.gitattributes', '.git/info/attributes'].map((file) => [on, file] as const)))(
    'refuses a filter before status with git-safety %s and %s', async (on, file) => {
      const marker = await enableGlobalFilter();
      const target = on ? deps : withoutGitSafety();
      expect(await ready(target)).toMatchObject({ ok: true });
      await writeFile(join(stateDir, file), `${BOARD} filter=checked\n`);
      const run = vi.fn(target.run);
      expect(await ready({ ...target, run })).toMatchObject({ ok: false, error: {
        kind: 'safety', message: expect.stringMatching(/board\.json.*filter.*checked/),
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
      const target = withoutGitSafety();
      const run = vi.fn(target.run);
      const check = () => requireStateRepoReady({ ...target, run }, stateDir, [BOARD], 'the upgrade', commands.upgrade, {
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

  it('checks the marker even when it can be dirty', async () => {
    const marker = await enableGlobalFilter();
    const path = 'node.json';
    await writeFile(join(stateDir, path), 'invalid marker\n');
    const run = vi.fn(deps.run);
    const check = () => requireStateRepoReady({ ...deps, run }, stateDir, [path], 'init', commands.init, { allowDirty: [path] });
    expect(await check()).toMatchObject({ ok: true });
    run.mockClear();
    await writeFile(join(stateDir, '.git', 'info', 'attributes'), `${path} filter=checked\n`);
    expect(await check()).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining(path) } });
    expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('checks the render paths before status in the strict ignore check', async () => {
    const marker = await enableGlobalFilter();
    const run = vi.fn(deps.run);
    const check = () => requireCleanStatePath({ ...deps, run }, stateDir, '.gitignore', commands.start, [BOARD]);
    expect(await check()).toMatchObject({ ok: true, value: { paths: ['.gitignore'], oldEntries: new Map() } });
    run.mockClear();
    await writeFile(join(stateDir, '.git', 'info', 'attributes'), `${BOARD} filter=checked\n`);
    expect(await check()).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining(BOARD) } });
    expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('an unfinished state merge', () => {
  it('refuses a conflict left in the index after Git forgets the merge', async () => {
    const target = withoutGitSafety();
    expect(await ready(target)).toMatchObject({ ok: true });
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

    expect(await ready(target)).toMatchObject({ ok: false, error: {
      message: expect.stringContaining(BOARD), hint: expect.stringContaining('Finish the merge'),
    } });
    expect((await mustGit(['status', '--porcelain'])).stdout).toBe(status);
  });

  it.each([true, false].flatMap((on) => [false, true].map((staged) => [on, staged] as const)))(
    'refuses with git-safety %s and a staged change: %s', async (on, staged) => {
      const target = on ? deps : withoutGitSafety();
      expect(await ready(target)).toMatchObject({ ok: true });
      if (staged) {
        await writeFile(join(stateDir, BOARD), '{"resolved":true}\n');
        await mustGit(['add', BOARD]);
      }
      const head = (await mustGit(['rev-parse', 'HEAD'])).stdout;
      await writeFile(join(stateDir, '.git', 'MERGE_HEAD'), head);
      const run = vi.fn(target.run);
      expect(await ready({ ...target, run })).toMatchObject({ ok: false, error: {
        message: expect.stringContaining('merge'), hint: expect.stringContaining('Finish the merge'),
      } });
      expect(run.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
    },
  );
});

describe('filter names that Git cannot distinguish from an attribute state', () => {
  it.each(reservedScopes.flatMap((scope) => ['unset', 'unspecified'].map((name) => [scope, name] as const)))(
    'refuses a %s filter named %s even with the Git guard off', async (scope, name) => {
      const target = withoutGitSafety();
      expect(await ready(target)).toMatchObject({ ok: true });
      const { program, marker } = await writeProgram('reserved', true);
      await setReservedFilter(scope, name, program);

      expect(await ready(target)).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining(`filter.${name}.clean`) } });
      expect(existsSync(marker)).toBe(false);
    },
  );
});

describe('the git config check of a state repo whose config names a program', () => {
  const FILTER_FILE = 'attributes-filter.cfg';

  it('stops with exit 4, names the key, and starts no program, for a filter in a file that the local config includes', async () => {
    const { program, marker } = await writeProgram('filter', true);
    const included = join(box.root, FILTER_FILE);
    await writeFile(included, `[filter "x"]\n\tclean = ${program}\n`);
    await appendToLocalConfig(`[include]\n\tpath = ${included}\n`);

    const checked = await requireStateConfigSafe(deps, stateDir, commands.upgrade);

    expect(checked).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining('filter.x.clean') } });
    expect(existsSync(marker), 'the filter program ran').toBe(false);

    // Control: git itself starts that program when a file matches the filter, so the marker proves the check kept it from running.
    await writeFile(join(stateDir, '.gitattributes'), '* filter=x\n');
    await writeFile(join(stateDir, 'notes.txt'), 'one\n');
    await mustGit(['add', 'notes.txt']);
    expect(existsSync(marker), 'the control did not start the filter program').toBe(true);
  });

  it('stops requireStateRepoReady with exit 4 before it reads the status, for a filter in an included file', async () => {
    const { program, marker } = await writeProgram('filter-ready', true);
    const included = join(box.root, FILTER_FILE);
    await writeFile(included, `[filter "x"]\n\tsmudge = ${program}\n`);
    await appendToLocalConfig(`[include]\n\tpath = ${included}\n`);
    await writeFile(join(stateDir, '.gitattributes'), '* filter=x\n');
    await writeFile(join(stateDir, 'notes.txt'), 'one\n');

    const ready = await requireStateRepoReady(deps, stateDir, [BOARD], 'the upgrade', commands.upgrade);

    expect(ready).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining('filter.x.smudge') } });
    expect(existsSync(marker), 'the filter program ran').toBe(false);
  });

  it('stops with exit 4, names the key, and starts no program, for a config hook in the local config', async () => {
    const { program, marker } = await writeProgram('hook');
    await appendToLocalConfig(`[hook "x"]\n\tevent = pre-commit\n\tcommand = ${program}\n`);

    const checked = await requireStateConfigSafe(deps, stateDir, commands.upgrade);

    expect(checked).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining('hook.x.command') } });
    expect(existsSync(marker), 'the hook program ran').toBe(false);
  });
});
