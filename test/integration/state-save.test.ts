import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { notOwnLocalFile } from '../../src/core/own-local.js';
import type { Deps } from '../../src/core/deps.js';
import { hasStateIdentity, requireStateRepoReady } from '../../src/core/git.js';
import { landSave, prepareSave, saveState, undoSave, writeSave, type SaveJournal } from '../../src/state/save.js';
import { ok } from '../../src/core/result.js';
import { commands, stateLock } from '../../src/names.js';
import { withStateLock } from '../../src/state/state-lock.js';
import { expectPartSaveOutput } from '../helpers/part-save-output.js';
import { makeSandbox, removeOpenSandboxes, type Sandbox } from './harness.js';

let box: Sandbox;
let deps: Deps;
let stateDir: string;
let locksDir: string;

beforeEach(async () => {
  box = await makeSandbox();
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']) {
    vi.stubEnv(name, box.env[name]);
  }
  stateDir = join(box.root, '.factory');
  locksDir = join(stateDir, 'locks');
  await mkdir(stateDir);
  await mkdir(locksDir);
  deps = createNodeDeps();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await box.remove();
});
afterAll(removeOpenSandboxes);

it('proves the state lock until another command takes it', async () => {
  const lockPath = join(locksDir, stateLock.name + stateLock.lock.suffix);
  await withStateLock(deps, { stateDir, locksDir }, async (check) => {
    expect(await check()).toEqual(ok(undefined));
    await writeFile(lockPath, 'another token\n');
    expect(await check()).toMatchObject({ ok: false, error: {
      message: expect.stringMatching(/Another factory command.*Wait for the other command to finish\.$/),
    } });
    return ok(undefined);
  });
  expect(await readFile(lockPath, 'utf8')).toBe('another token\n');
});

const git = async (...args: string[]): Promise<string> => {
  const result = await box.git(stateDir, args);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
};
const get = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const file = (path: string, expected = 'old\n', text = 'new\n') => ({ path, expected, text });
const init = async (files = [file('note')]) => {
  await git('init', '-qb', 'main');
  for (const { path, expected } of files) await writeFile(join(stateDir, path), expected);
  await git('add', '-A');
  await git('commit', '-qm', 'first');
};
const ready = (paths: string[], target = deps) => requireStateRepoReady(target, stateDir, paths, commands.upgrade);
const prepare = async (files: ReturnType<typeof file>[], target = deps) => {
  const checked = get(await ready(files.map(({ path }) => path), target));
  const input = { stateDir, ready: checked, files, message: 'save notes', command: commands.upgrade };
  return prepareSave(target, input);
};

it.each(['lock', 'HEAD'] as const)('keeps the new parent after a failed move loses its %s check', async (fault) => {
  await init([file('note'), file('second')]);
  const moves = [{ from: 'note', to: 'first/note' }, { from: 'second', to: 'next/second' }];
  const checked = get(await requireStateRepoReady(deps, stateDir, [], commands.upgrade, { folderMoves: moves }));
  let failed = false;
  let refused = false;
  const target: Deps = { ...deps, fs: { ...deps.fs, rename: async (from, to) => {
    if (from !== join(stateDir, 'second')) return deps.fs.rename(from, to);
    failed = true;
    if (fault === 'HEAD') await git('commit', '--allow-empty', '-qm', 'owner');
    return failure('move refused');
  } } };
  const result = await saveState(target, { stateDir, ready: checked, files: [], moves, message: 'move notes', command: commands.upgrade }, async () => {
    if (!failed || fault !== 'lock' || refused) return ok(undefined);
    refused = true;
    return failure('The lock cannot be checked.');
  });
  expect(result).toMatchObject({ kind: 'part', kept: expect.arrayContaining([expect.stringContaining('.factory/next')]),
    error: { kind: 'failure', hint: expect.stringContaining('Do not commit yet.') } });
  expect(await readFile(join(stateDir, 'first/note'), 'utf8')).toBe('old\n');
  expect(await readFile(join(stateDir, 'second'), 'utf8')).toBe('old\n');
  expect((await lstat(join(stateDir, 'next'))).isDirectory()).toBe(true);
  expect(await git('show', 'HEAD:note')).toBe('old\n');
});

it('makes no commit and preserves a staged file when no path is named', async () => {
  await init();
  await writeFile(join(stateDir, 'note'), 'owner\n');
  await git('add', 'note');
  const head = await git('rev-parse', 'HEAD');
  const checked = get(await ready([]));
  expect(await saveState(deps, { stateDir, ready: checked, files: [], message: 'save notes', command: commands.upgrade }))
    .toMatchObject({ kind: 'saved', committed: false });
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await git('show', ':note')).toBe('owner\n');
});

it('builds a commit from the requested text without changing HEAD, files or the real index', async () => {
  const name = 'note\nupdate-ref';
  await init([file(name), file('keep')]);
  for (const path of ['save-index', 'save-index.lock']) await writeFile(join(locksDir, path), 'left behind');
  const head = (await git('rev-parse', 'HEAD')).trim();
  const result = await prepare([file(name)]);
  expect(result).toMatchObject({ ok: true, value: { commit: expect.any(String) } });
  if (!result?.ok) return;
  expect(await git('show', `${result.value.commit}:${name}`)).toBe('new\n');
  expect(await git('show', `${result.value.commit}:keep`)).toBe('old\n');
  expect(await git('rev-parse', `${result.value.commit}^`)).toBe(`${head}\n`);
  expect(await git('rev-parse', 'HEAD')).toBe(`${head}\n`);
  expect(await git('status', '--porcelain')).toBe('');
  await expect(readFile(join(locksDir, 'save-index'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(locksDir, 'save-index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  const written = journal();
  get(await writeSave(deps, result.value, written));
  expect(await landSave(deps, result.value, written)).toMatchObject({ kind: 'saved' });
  expect(await git('show', `HEAD:${name}`)).toBe('new\n');
});

it('refuses a text over the size cap before it changes the repo', async () => {
  const old = '{"items":[]}\n';
  await init([file('board.json', old)]);
  const head = await git('rev-parse', 'HEAD');
  expect(await prepare([file('board.json', old, 'x'.repeat(1024 * 1024 + 1))])).toMatchObject({ ok: false, error: { message: expect.stringContaining('larger than') } });
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await git('status', '--porcelain')).toBe('');
});

const CHECK_FIRST = 'In .factory, use "git status", "git diff" and "git diff --cached" to check the files before you commit.';
const BOARD_TEXT = '{"items":[{"id":"keep"}]}\n';
it.each([
  ['in the index and the last commit', [], [['mv', '--', 'Board.json', 'board.json']], []],
  ['only in the last commit', [['rm', '-q', '--cached', 'Board.json']], [], [['update-index', '--add', '--cacheinfo', '100644,ID,board.json']]],
  ['next to the expected name', [['update-index', '--add', '--cacheinfo', '100644,ID,board.json']], [['rm', '-q', '--cached', '--', 'Board.json']], []],
  ['before the commit of the new name', [['mv', 'Board.json', 'board.json']], [], []],
] as const)('A save stops if Git tracks a state file under another letter case: %s', async (_case, setup, steps, ownerSteps) => {
  await init([file('Board.json', BOARD_TEXT)]);
  const id = (await git('rev-parse', 'HEAD:Board.json')).trim();
  for (const words of setup) await git(...words.map((word) => word.replace('ID', id)));
  const state = async () => [await git('rev-parse', 'HEAD'), await git('ls-files', '--stage'), await readdir(stateDir)];
  const before = await state();
  const result = await ready(['board.json']);
  expect(result).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringContaining('Board.json (expected: board.json)') } });
  const hint = result.ok ? '' : result.error.hint ?? '';
  expect(hint.match(/git -C \.factory [^"]+/g) ?? []).toEqual(steps.map((words) => `git -C .factory ${words.join(' ')}`));
  expect(hint).not.toContain('reset');
  expect(hint).toContain(`${CHECK_FIRST} Then run "factory upgrade" again.`);
  expect(await state()).toEqual(before);

  for (const words of [...steps, ...ownerSteps]) await git(...words.map((word) => word.replace('ID', id)));
  await git('commit', '-qm', 'use the expected name');
  await writeFile(join(stateDir, 'board.json'), BOARD_TEXT);
  const next = '{"items":[{"id":"keep"},{"id":"new"}]}\n';
  expect(await saveState(deps, await inputFor([file('board.json', BOARD_TEXT, next)]))).toMatchObject({ kind: 'saved', committed: true });
  expect(await git('ls-tree', '--name-only', 'HEAD')).toBe('board.json\n');
  expect(await git('show', 'HEAD:board.json')).toBe(next);
});

it('A save stops if Git tracks a state file under another letter case below a moved folder', async () => {
  vi.stubEnv('GIT_LITERAL_PATHSPECS', '1');
  await mkdir(join(stateDir, 'Briefs'));
  await init([file('Briefs/first.md')]);
  const head = await git('rev-parse', 'HEAD');
  const folderMoves = [{ from: 'briefs', to: 'orders' }];
  expect(await requireStateRepoReady(deps, stateDir, [], commands.upgrade, { folderMoves })).toMatchObject({
    ok: false, error: { kind: 'failure', message: expect.stringContaining('Briefs/first.md (expected: briefs/first.md)') },
  });
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await git('status', '--porcelain')).toBe('');
});

it.each([undefined, '1'])('finds a tracked local config under another letter case (GIT_LITERAL_PATHSPECS: %s)', async (literal) => {
  vi.stubEnv('GIT_LITERAL_PATHSPECS', literal);
  await init([file('Factory.local.yaml')]);
  expect(await notOwnLocalFile(deps, stateDir)).toContain('Git tracks factory.local.yaml.');
  await git('rm', '-q', '--cached', '--', 'Factory.local.yaml');
  expect(await notOwnLocalFile(deps, stateDir)).toBeNull();
});

it.each([
  ['assume-unchanged', ['--assume-unchanged'], ['--no-assume-unchanged']],
  ['skip-worktree', ['--skip-worktree'], ['--no-skip-worktree']],
  ['both marks', ['--assume-unchanged', '--skip-worktree'], ['--no-assume-unchanged', '--no-skip-worktree']],
] as const)('stops a save of a file whose edits an index mark hides: %s', async (_case, marks, remedies) => {
  await init([file('note'), file('keep')]);
  await writeFile(join(stateDir, 'note'), 'owner\n');
  for (const mark of marks) await git('update-index', mark, 'note');
  expect(await git('status', '--porcelain')).toBe('');
  const state = async () => [await git('rev-parse', 'HEAD'), await git('ls-files', '--stage'), await git('ls-files', '-v')];
  const before = await state();
  const result = await ready(['note']);
  expect(result).toMatchObject({ ok: false, error: {
    kind: 'failure', message: 'an index mark in .factory hides the edits of these files: note', hint: expect.stringContaining(CHECK_FIRST),
  } });
  expect((result.ok ? '' : result.error.hint ?? '').match(/git -C \.factory [^"]+/g))
    .toEqual(remedies.map((option) => `git -C .factory update-index ${option} note`));
  expect(await state()).toEqual(before);
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('owner\n');
  expect(await ready(['keep'])).toMatchObject({ ok: true });

  for (const option of remedies) await git('update-index', option, 'note');
  expect(await ready(['note'])).toMatchObject({ ok: true });
});

it('refuses a commit with an extra changed path', async () => {
  await init([file('note'), file('keep')]);
  const extra = await git('rev-parse', 'HEAD:keep');
  const target: Deps = { ...deps, run: (cmd, args, options) => {
    if (args.includes('--index-info')) {
      return deps.run(cmd, args, { ...options, input: `${options?.input}100755 ${extra.trim()}\tkeep\0` });
    }
    return deps.run(cmd, args, options);
  } };
  expect(await prepare([file('note')], target)).toMatchObject({ ok: false, error: { message: expect.stringContaining('does not match') } });
  expect(await git('status', '--porcelain')).toBe('');
});

it('lands only checked text and warns when the owner edits the file after the write', async () => {
  await init();
  await git('checkout', '--detach', '-q');
  const plan = get(await prepare([file('note')]));
  const journal: SaveJournal = { written: [], moved: [] };
  expect(await writeSave(deps, plan, journal)).toMatchObject({ ok: true });
  await writeFile(join(stateDir, 'note'), 'owner edit\n');
  expect(await landSave(deps, plan, journal)).toMatchObject({ kind: 'saved', warnings: [expect.stringContaining('note')] });
  expect(await git('show', 'main:note')).toBe('old\n');
  expect(await git('show', 'HEAD:note')).toBe('new\n');
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('owner edit\n');
});

const journal = (): SaveJournal => ({ written: [], moved: [] });
const runAt = (word: string, step: (options: Parameters<Deps['run']>[2]) => ReturnType<Deps['run']> | undefined): Deps => ({
  ...deps, run: (command, args, options) => (args.includes(word) ? step(options) : undefined) ?? deps.run(command, args, options),
});
const stopped = (message: string) => ({ ok: false, error: { kind: 'failure', message } } as const);

it.each(['before', 'after', 'owner same', 'owner other', 'unreadable'] as const)('reads HEAD first after a failed branch step: %s', async (fault) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  let failed = false;
  const target: Deps = { ...deps, run: async (cmd, args, options) => {
    if (args.includes('update-ref')) {
      if (fault === 'after') get(await deps.run(cmd, args, options));
      if (fault === 'owner same' || fault === 'owner other') {
        if (fault === 'owner other') {
          await writeFile(join(stateDir, 'note'), 'owner\n');
          await git('add', 'note');
        }
        await git('commit', '-qm', 'owner commit');
      }
      failed = true;
      return stopped('time limit');
    }
    if (failed) {
      expect(args.slice(-4)).toEqual(['rev-parse', '-q', '--verify', 'HEAD']);
      failed = false;
      if (fault === 'unreadable') return stopped('cannot read HEAD');
    }
    return deps.run(cmd, args, options);
  } };
  const kind = fault === 'after' || fault === 'owner same' ? 'saved' : fault === 'before' ? 'undo' : 'keep';
  const result = await landSave(target, plan, written);
  expect(result.kind).toBe(kind);
  if (fault === 'owner same') expect(result).toMatchObject({ warnings: [expect.stringContaining('owner commit')] });
  if (fault === 'unreadable') expect(result).toMatchObject({ cause: { message: expect.stringContaining('commit can be there') } });
  if (fault === 'before' && result.kind === 'undo') {
    expect(await undoSave(target, { home: box.root, plan, journal: written, cause: result.cause, land: result })).toMatchObject({ kind: 'restored' });
    expect(await git('show', ':note')).toBe('old\n');
  }
  const expected = fault === 'owner other' ? 'owner\n' : fault === 'before' ? 'old\n' : 'new\n';
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe(expected);
  expect(await git('show', 'HEAD:note')).toBe(fault === 'unreadable' ? 'old\n' : expected);
});

it.each(['stays', 'part'] as const)('only asks for a lock check when a change remains: %s', async (kind) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  await writeFile(join(stateDir, '.git', 'index.lock'), 'lock');
  const land = await landSave(deps, plan, written);
  expect(land).toMatchObject({ kind: 'undo', lockFile: '.factory/.git/index.lock' });
  if (land.kind !== 'undo') return;
  if (kind === 'part') await writeFile(join(stateDir, 'note'), 'owner\n');
  const checkLock = async () => kind === 'stays' ? stopped('Lost the lock.') : ok(undefined);
  const result = await undoSave(deps, { home: box.root, plan, journal: written, cause: land.cause, land, checkLock });
  expect(result.kind).toBe(kind);
  const text = `${result.error.message} ${result.error.hint}`;
  expect(text).toContain('Check the .factory/.git/index.lock file.');
  expect(text).not.toContain('remove .factory/.git/index.lock');
  if (kind === 'part') expectPartSaveOutput(text);
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe(kind === 'part' ? 'owner\n' : 'new\n');
});

it('keeps a staged entry of the owner after a locked index in a folder with an apostrophe', async () => {
  stateDir = join(box.root, "o'brien", '.factory');
  await mkdir(join(stateDir, 'locks'), { recursive: true });
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  const lock = join(stateDir, '.git', 'index.lock');
  await writeFile(lock, 'lock');
  const land = await landSave(deps, plan, written);
  expect(land).toMatchObject({ kind: 'undo', lockFile: '.factory/.git/index.lock' });
  if (land.kind !== 'undo') return;
  await unlink(lock);
  await git('add', 'note');
  await undoSave(deps, { home: box.root, plan, journal: written, cause: land.cause, land });
  expect(await git('show', ':note')).toBe('new\n');
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('old\n');
});

it.each(['HEAD.lock', 'refs/heads/main.lock'])('names the lock file %s before the next run', async (name) => {
  await init();
  const lock = join(await realpath(stateDir), '.git', name);
  await writeFile(lock, 'lock');
  const result = await saveState(deps, await inputFor([file('note')]));
  expect(result).toMatchObject({ kind: 'restored', error: {
    message: `cannot advance the state commit: git exited with 128 (fatal: update_ref failed for ref 'HEAD': cannot lock ref 'HEAD': Unable to create '${lock}': File exists.). The files are as they were.`,
    hint: `Wait for Git to finish. If no Git process runs, remove ${lock}. Run "factory upgrade" again.`,
  } });
  expect(await git('status', '--porcelain')).toBe('');
  await unlink(lock);
  expect(await saveState(deps, await inputFor([file('note')]))).toMatchObject({ kind: 'saved' });
});

it('names an index lock that comes during the undo', async () => {
  await init();
  const lock = join(stateDir, '.git', 'index.lock');
  const target = runAt('update-ref', () => writeFile(lock, 'lock').then(() => stopped('branch step failed')));
  const result = await saveState(target, await inputFor([file('note')]));
  expect(result).toMatchObject({ kind: 'part', error: { message: expect.stringContaining('The state index is locked (.factory/.git/index.lock).') } });
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('old\n');
  expect(await git('show', ':note')).toBe('new\n');
  if (result.kind === 'part') expectPartSaveOutput(`${result.error.message}\n${result.error.hint}`);
});

it('does not write after HEAD moves or becomes unreadable', async () => {
  const board = file('board.json', '{"items":[{"id":"old"}]}\n', '{"items":[{"id":"old","title":"new title"}]}\n');
  await init([board]);
  const plan = get(await prepare([board]));
  const broken = runAt('HEAD', () => Promise.resolve(stopped('cannot read HEAD')));
  expect(await writeSave(broken, plan, journal())).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot read HEAD') } });
  expect(await readFile(join(stateDir, board.path), 'utf8')).toBe(board.expected);
  const owner = '{"items":[{"id":"old"},{"id":"owner"}]}\n';
  await writeFile(join(stateDir, board.path), owner);
  await git('commit', '-qam', 'owner commit');
  expect(await writeSave(deps, plan, journal())).toMatchObject({ ok: false, error: { message: expect.stringContaining('changed before the write') } });
  expect(await readFile(join(stateDir, board.path), 'utf8')).toBe(owner);
  expect(await git('show', 'HEAD:board.json')).toBe(owner);
});

it('keeps owner entries staged at the same path and at another path', async () => {
  await init([file('note'), file('keep')]);
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  for (const path of ['note', 'keep']) await writeFile(join(stateDir, path), 'owner\n');
  await git('add', 'note', 'keep');
  expect(await landSave(deps, plan, written)).toMatchObject({ kind: 'saved', warnings: expect.arrayContaining([expect.stringContaining('staged entry for note')]) });
  expect(await git('show', 'HEAD:note')).toBe('new\n');
  expect(await git('show', 'HEAD:keep')).toBe('old\n');
  for (const path of ['note', 'keep']) expect(await git('show', `:${path}`)).toBe('owner\n');
});

it.each(['owner commit', 'staged entry'] as const)('gives no warning about the index if the %s has the same version', async (by) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  await git('add', 'note');
  if (by === 'owner commit') await git('commit', '-qm', 'owner commit');
  expect(await landSave(deps, plan, written)).toMatchObject({
    kind: 'saved', warnings: by === 'owner commit' ? ['An owner commit holds the checked entries.'] : [],
  });
  expect(await git('status', '--porcelain')).toBe('');
  expect(await git('show', 'HEAD:note')).toBe('new\n');
});

it('keeps an owner entry that is staged below the path of a new file', async () => {
  await init();
  const files = [{ path: 'area', expected: null, text: 'new\n' }];
  const plan = get(await prepareSave(deps, { stateDir, ready: get(await ready(['area'])), files, command: commands.upgrade, message: 'save area' }));
  const written = journal();
  get(await writeSave(deps, plan, written));
  await git('update-index', '--add', '--cacheinfo', `100644,${(await git('rev-parse', 'HEAD:note')).trim()},area/owner`);
  const land = await landSave(deps, plan, written);
  expect(await git('ls-files')).toBe('area/owner\nnote\n');
  expect(land).toMatchObject({ kind: 'saved', warnings: [expect.stringContaining('staged entry for area')] });
  expect(await git('show', 'HEAD:area')).toBe('new\n');
});

it('puts back only submitted entries when the owner stages the same version', async () => {
  await init([file('note'), file('other')]);
  const plan = get(await prepare([file('note'), file('other')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  await git('add', 'note');
  const fault = stopped('branch step failed');
  const target = runAt('update-ref', () => Promise.resolve(fault));
  const land = await landSave(target, plan, written);
  expect(land.kind).toBe('undo');
  if (land.kind === 'saved') return;
  const result = await undoSave(target, { plan, journal: written, cause: land.cause, land, home: box.root });
  expect(result).toMatchObject({ kind: 'restored', error: { message: expect.stringContaining('staged entry for note stays') } });
  expect(await git('show', ':note')).toBe('new\n');
  expect(await git('show', ':other')).toBe('old\n');
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('old\n');
});

it.each(['write', 'remove'] as const)('stops before a second %s if the lock check fails once', async (step) => {
  await init([file('note'), file('other')]);
  const next = step === 'write' ? file('other') : { path: 'other', expected: 'old\n', remove: true as const };
  const input = await inputFor([file('note'), next]);
  let failed = false;
  const result = await saveState(deps, input, async () => {
    if (failed || await readFile(join(stateDir, 'note'), 'utf8') !== 'new\n') return ok(undefined);
    failed = true;
    return stopped('Cannot check the lock.');
  });
  expect(result).toMatchObject({ kind: 'part', lockLost: true, error: {
    message: expect.stringContaining('other (not written)'), hint: expect.stringContaining('Do not commit yet.'),
  } });
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('new\n');
  expect(await readFile(join(stateDir, 'other'), 'utf8')).toBe('old\n');
  expect(await git('show', 'HEAD:note')).toBe('old\n');
});

it('keeps a new file that appears when the parent folder is made', async () => {
  await init();
  const input = await inputFor([{ path: 'notes/owner', expected: null, text: 'new\n' }]);
  const target: Deps = { ...deps, fs: { ...deps.fs, mkdir: async (...args) => {
    const made = await deps.fs.mkdir(...args);
    if (made.ok && args[0] === join(stateDir, 'notes')) await writeFile(join(args[0], 'owner'), 'owner\n');
    return made;
  } } };
  expect(await saveState(target, input)).toMatchObject({ kind: 'refused', error: { message: expect.stringContaining('changed during the run') } });
  expect(await readFile(join(stateDir, 'notes/owner'), 'utf8')).toBe('owner\n');
  expect(await git('ls-tree', 'HEAD', '--', 'notes')).toBe('');
});

it.each(['note', 'second'] as const)('leaves no save changes after an owner edit of %s before its write', async (ownerPath) => {
  const files = ownerPath === 'note' ? [file('note')] : [file('note'), file('second')];
  await init(files);
  const plan = get(await prepare(files));
  const written = journal();
  const edit = () => writeFile(join(stateDir, ownerPath), 'owner\n');
  if (ownerPath === 'note') await edit();
  const target: Deps = { ...deps, fs: { ...deps.fs, writeTextAtomic: async (...args) => {
    const result = await deps.fs.writeTextAtomic(...args);
    if (result.ok && ownerPath === 'second' && args[0] === join(stateDir, 'note')) await edit();
    return result;
  } } };
  const wrote = await writeSave(target, plan, written);
  expect(wrote).toMatchObject({ ok: false, error: { message: expect.stringContaining('changed during the run') } });
  if (wrote.ok) return;
  const result = await undoSave(deps, { home: box.root, plan, journal: written, cause: wrote.error,
    restoredText: 'The files covered by the undo are as they were.' });
  expect(result).toMatchObject({ kind: 'restored', back: ownerPath === 'note' ? [] : ['.factory/note'],
    kept: [`.factory/${ownerPath} (your edit stays)`], error: { hint: expect.stringMatching(/run "factory upgrade" again\./i) } });
  expect(result.error.message).toContain('No change of this save is left.');
  expect(result.error.message).not.toMatch(/as they were|Built commit:/);
  expect(await readFile(join(stateDir, ownerPath), 'utf8')).toBe('owner\n');
  if (ownerPath === 'second') expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('old\n');
  expect(await git('status', '--short')).toBe(` M ${ownerPath}\n`);
});

it.each(['head', 'lock', 'second write'] as const)('names the full plan after an interrupted undo: %s', async (fault) => {
  await init([file('note'), file('other')]);
  const plan = get(await prepare([file('note'), file('other')]));
  const written = journal();
  const cause = stopped('Stopped. Run "factory upgrade" again').error;
  if (fault === 'second write') {
    const target: Deps = { ...deps, fs: { ...deps.fs, writeTextAtomic: async (...args) => {
      if (args[0].endsWith('/other')) {
        await git('commit', '--allow-empty', '-qm', 'owner');
        return stopped('second write failed');
      }
      return deps.fs.writeTextAtomic(...args);
    } } };
    expect(await writeSave(target, plan, written)).toMatchObject({ ok: false, error: { message: 'second write failed' } });
  } else get(await writeSave(deps, plan, written));
  let reads = 0;
  const target: Deps = { ...deps, run: async (cmd, args, options) => {
    if (fault === 'head' && args.includes('HEAD') && ++reads === 2) await git('commit', '--allow-empty', '-qm', 'owner');
    return deps.run(cmd, args, options);
  } };
  let checks = 0;
  const result = get(await withStateLock(deps, { stateDir, locksDir }, async (check) => {
    const checkLock = async () => {
      if (fault === 'lock' && ++checks === 3) {
        await writeFile(join(locksDir, stateLock.name + stateLock.lock.suffix), 'another token\n');
      }
      return check();
    };
    return ok(await undoSave(target, { home: box.root, plan, journal: written, cause, checkLock }));
  }));
  expect(result.kind).toBe('part');
  expect(result.lockLost).toBe(fault === 'lock');
  expect(result.error.hint).toContain('Do not commit yet');
  expect(result.error.hint).toContain('Keep each of your edits');
  expect(result.error.message).toContain(`Checked commit: ${plan.ready.head}`);
  expect(result.error.message).toContain(`Built commit: ${plan.commit}`);
  expect(result.error.message).toContain(fault === 'second write' ? 'Back: none' : 'Back: .factory/other');
  expect(result.error.message).toContain('Files and entries that stay: .factory/note');
  if (fault === 'second write') expect(result.error.message).toContain('other (not written)');
  expectPartSaveOutput(`${result.error.message}\n${result.error.hint}`);
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('new\n');
  expect(await readFile(join(stateDir, 'other'), 'utf8')).toBe('old\n');
});

it.each(['file', 'folder'] as const)('never restores a removed file over a new owner %s', async (kind) => {
  await init();
  const checked = get(await ready(['note']));
  const plan = get(await prepareSave(deps, { stateDir, ready: checked, files: [{ path: 'note', expected: 'old\n', remove: true }], command: commands.upgrade, message: 'remove note' }));
  const written = journal();
  get(await writeSave(deps, plan, written));
  const path = join(stateDir, 'note');
  if (kind === 'folder') await mkdir(path);
  const owner = kind === 'folder' ? join(path, 'owner') : path;
  await writeFile(owner, 'owner\n');
  const result = await undoSave(deps, { home: box.root, plan, journal: written, cause: stopped('Stopped').error });
  expect(result).toMatchObject({ kind: 'part', error: { message: expect.stringContaining(kind === 'file' ? 'your edit stays' : 'cannot be checked') } });
  expect(await readFile(owner, 'utf8')).toBe('owner\n');
  expect(result.error.message).not.toContain(`${plan.commit}:note`);
});

it('names only the built commit in a part with no prior commit', async () => {
  await git('init', '-qb', 'main');
  await writeFile(join(stateDir, 'foreign'), 'owner\n');
  const checked = get(await ready(['note']));
  const plan = get(await prepareSave(deps, { stateDir, ready: checked, files: [{ path: 'note', expected: null, text: 'new\n' }], command: commands.upgrade, message: 'first' }));
  const written = journal();
  get(await writeSave(deps, plan, written));
  await writeFile(join(stateDir, 'note'), 'owner\n');
  const result = await undoSave(deps, { home: box.root, plan, journal: written, cause: stopped('Stopped').error });
  expect(result.kind).toBe('part');
  expect(result.error.message).toContain(`Built commit: ${plan.commit}`);
  expect(result.error.message).not.toContain('Checked commit');
  expect(await git('ls-tree', '--name-only', plan.commit ?? '')).toBe('note\n');
});

it.each([[2, 'old\n'], [3, 'new\n']] as const)('stops the land when check %i finds that the lock is lost', async (lost, index) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  let checks = 0;
  const land = await landSave(deps, plan, written, async () => (++checks >= lost ? stopped('Lost the lock.') : ok(undefined)));
  expect(land).toMatchObject({ kind: 'keep', lockLost: true });
  expect(checks).toBe(lost);
  expect(await git('show', ':note')).toBe(index);
  expect(await git('show', 'HEAD:note')).toBe('old\n');
});

it.each(['lost', 'cannot check'])('stops both write and land if the lock is %s', async (fault) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  const checkLock = async () => stopped(`Lock: ${fault}. Another factory command can work here.`);
  expect(await writeSave(deps, plan, journal(), checkLock)).toMatchObject({ ok: false, error: { message: expect.stringContaining('No files were written: note') } });
  get(await writeSave(deps, plan, written));
  const land = await landSave(deps, plan, written, checkLock);
  expect(land.kind).toBe('keep');
  if (land.kind === 'saved') return;
  const result = await undoSave(deps, { home: box.root, plan, journal: written, cause: land.cause, land });
  expect(result).toMatchObject({ kind: 'stays', lockLost: true, error: { message: expect.stringContaining('note') } });
  expect(await git('show', 'HEAD:note')).toBe('old\n');
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('new\n');
});

it('does not remove a file through a state folder that became a link', async () => {
  await init();
  const checked = get(await ready(['note']));
  const plan = get(await prepareSave(deps, { stateDir, ready: checked, files: [{ path: 'note', expected: 'old\n', remove: true }], command: commands.upgrade, message: 'remove note' }));
  const original = `${stateDir}-original`;
  await rename(stateDir, original);
  await symlink(original, stateDir);
  expect(await writeSave(deps, plan, journal())).toMatchObject({ ok: false, error: { message: expect.stringContaining('is a link') } });
  expect(await readFile(join(original, 'note'), 'utf8')).toBe('old\n');
});

const inputFor = async (files: Parameters<typeof prepareSave>[1]['files'], target = deps) => ({
  stateDir, ready: get(await ready(files.map(({ path }) => path), target)), files, command: commands.upgrade, message: 'save notes',
});

it.each(['second write', 'index error', 'index time limit', 'branch refusal'] as const)(
  'puts back every file and index entry after %s with the same HEAD', async (fault) => {
    const files = [file('note'), file('other')];
    await init(files);
    const head = await git('rev-parse', 'HEAD');
    const originalIndex = await git('ls-files', '--stage');
    let faultSeen = false;
    const target: Deps = {
      ...deps,
      fs: { ...deps.fs, writeTextAtomic: async (...args) => {
        if (fault === 'second write' && args[0] === join(stateDir, 'other')) {
          expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('new\n');
          faultSeen = true;
          return stopped(fault);
        }
        return deps.fs.writeTextAtomic(...args);
      } },
      run: async (cmd, args, options) => {
        if (fault === 'branch refusal' && args.includes('update-ref')) {
          expect(await git('show', ':note')).toBe('new\n');
          faultSeen = true;
          return ok({ exitCode: 128, stdout: '', stderr: fault });
        }
        if (fault.startsWith('index') && !faultSeen && args.includes('--index-info') && options?.stateRepo?.indexFile === undefined) {
          faultSeen = true;
          if (fault === 'index time limit') {
            expect(get(await deps.run(cmd, args, options)).exitCode).toBe(0);
            expect(await git('show', ':note')).toBe('new\n');
          }
          return stopped(fault);
        }
        return deps.run(cmd, args, options);
      },
    };
    const result = await saveState(target, await inputFor(files));
    expect(faultSeen).toBe(true);
    const reason = {
      'second write': 'second write', 'index error': 'cannot change the state index: index error',
      'index time limit': 'cannot change the state index: index time limit', 'branch refusal': 'cannot advance the state commit: git exited with 128',
    }[fault];
    expect(result).toMatchObject({ kind: 'restored', error: { message: `${reason}. The files are as they were.`, hint: 'Run "factory upgrade" again.' } });
    expect(await git('rev-parse', 'HEAD')).toBe(head);
    expect(await git('ls-files', '--stage')).toBe(originalIndex);
    for (const { path } of files) expect(await readFile(join(stateDir, path), 'utf8')).toBe('old\n');
  },
);

it.for(['remove', 'move'] as const)('can %s a file and undo it in a repo with SHA-256 ids', async (kind, { skip }) => {
  skip((await box.git(stateDir, ['init', '-qb', 'main', '--object-format=sha256'])).code !== 0, 'this Git makes no SHA-256 repo');
  await mkdir(join(stateDir, 'old'));
  await writeFile(join(stateDir, 'old/note'), 'old\n');
  await git('add', '-A');
  await git('commit', '-qm', 'first');
  const moves = kind === 'move' ? [{ from: 'old', to: 'next' }] : [];
  const files = kind === 'move' ? [] : [{ path: 'old/note', expected: 'old\n', remove: true } as const];
  const save = async (target: Deps) => saveState(target, { stateDir, files, moves, message: 'save notes', command: commands.upgrade,
    ready: get(await requireStateRepoReady(deps, stateDir, files.map(({ path }) => path), commands.upgrade, { folderMoves: moves })) });
  const index = await git('ls-files', '--stage');
  expect(await save(runAt('update-ref', () => Promise.resolve(stopped('branch step failed'))))).toMatchObject({ kind: 'restored' });
  expect(await git('ls-files', '--stage')).toBe(index);
  expect(await readFile(join(stateDir, 'old/note'), 'utf8')).toBe('old\n');
  expect(await save(deps)).toMatchObject({ kind: 'saved', committed: true });
  expect(await git('ls-tree', '-r', '--name-only', 'HEAD')).toBe(kind === 'move' ? 'next/note\n' : '');
  expect(await git('status', '--porcelain')).toBe('');
});

it.each(['owner edit', 'later staged version', 'unreadable HEAD'] as const)('keeps the latest state after %s', async (fault) => {
  const files = [file('note'), file('other')];
  await init(files);
  let branchFailed = false;
  const target: Deps = { ...deps, run: async (cmd, args, options) => {
    if (args.includes('update-ref')) {
      branchFailed = true;
      if (fault === 'owner edit') await writeFile(join(stateDir, 'note'), 'owner\n');
      if (fault === 'later staged version') {
        await writeFile(join(stateDir, 'note'), 'owner\n');
        await git('add', 'note');
        await writeFile(join(stateDir, 'note'), 'new\n');
      }
      return stopped('branch step failed');
    }
    if (branchFailed && fault === 'unreadable HEAD' && args.includes('HEAD')) return stopped('cannot read HEAD');
    return deps.run(cmd, args, options);
  } };
  const unknown = fault === 'unreadable HEAD';
  const note = fault === 'owner edit' ? 'owner\n' : unknown ? 'new\n' : 'old\n';
  const index = fault === 'later staged version' ? 'owner\n' : unknown ? 'new\n' : 'old\n';
  const result = await saveState(target, await inputFor(files));
  expect(result).toMatchObject({ kind: unknown ? 'stays' : 'part', error: { message: expect.stringContaining('note') } });
  if (unknown && result.kind === 'stays') expect(result.error.message).toContain('The commit can be there');
  if (fault === 'later staged version' && result.kind === 'part') expect(result.error.message).toContain('index: note');
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe(note);
  expect(await readFile(join(stateDir, 'other'), 'utf8')).toBe(unknown ? 'new\n' : 'old\n');
  expect(await git('show', ':note')).toBe(index);
  expect(await git('show', ':other')).toBe(unknown ? 'new\n' : 'old\n');
  expect(await git('show', 'HEAD:note')).toBe('old\n');
});

it('lands a root commit with only its checked files', async () => {
  await git('init', '-qb', 'main');
  await writeFile(join(stateDir, 'foreign'), 'owner\n');
  const input = await inputFor([{ path: 'note', expected: null, text: 'new\n' }]);
  expect(input.ready.head).toBeNull();
  expect(await saveState(deps, input)).toMatchObject({ kind: 'saved', committed: true });
  expect(await git('log', '-1', '--format=%P')).toBe('\n');
  expect(await git('ls-tree', '--name-only', 'HEAD')).toBe('note\n');
  expect(await git('show', 'HEAD:note')).toBe('new\n');
  expect(await git('show', ':note')).toBe('new\n');
  expect(await git('status', '--porcelain')).toBe('?? foreign\n');
});

const configSources = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS'] as const;
const setCommandConfig = (source: typeof configSources[number], config: Readonly<Record<string, string>>) => {
  const entries = Object.entries(config);
  if (source === 'GIT_CONFIG_PARAMETERS') {
    vi.stubEnv(source, entries.map(([key, value]) => `'${key}=${value}'`).join(' '));
  } else {
    vi.stubEnv(source, String(entries.length));
    for (const [at, [key, value]] of entries.entries()) {
      vi.stubEnv(`GIT_CONFIG_KEY_${at}`, key);
      vi.stubEnv(`GIT_CONFIG_VALUE_${at}`, value);
    }
  }
};

it.each(['local', ...configSources] as const)('saves without calls to hooks, monitor or signer from %s', async (source) => {
  await init();
  const script = join(box.root, 'marker.sh'), marker = `${script}.ran`;
  await writeFile(script, `#!/bin/sh\nprintf 'ran' > '${marker}'\ncat\n`);
  await chmod(script, 0o755);
  const hooks = join(box.root, 'hooks');
  await mkdir(hooks);
  for (const name of ['reference-transaction', 'pre-commit', 'commit-msg']) await symlink(script, join(hooks, name));
  const template = join(box.root, 'template');
  await writeFile(template, 'not the message\n');
  const config = { 'core.hooksPath': hooks, 'core.fsmonitor': script, 'gpg.program': script, 'commit.gpgsign': 'true', 'commit.template': template };
  if (source === 'local') {
    for (const [key, value] of Object.entries(config)) await git('config', key, value);
  } else {
    await writeFile(box.env['GIT_CONFIG_GLOBAL'] ?? '', '');
    setCommandConfig(source, { ...config, 'user.name': 'Config Author', 'user.email': 'config@example.test' });
    expect(await hasStateIdentity(deps, stateDir)).toBe(true);
  }
  expect(await saveState(deps, await inputFor([file('note')]))).toMatchObject({ kind: 'saved', committed: true });
  expect(await git('show', 'HEAD:note')).toBe('new\n');
  expect(await git('log', '-1', '--format=%s')).toBe('save notes\n');
  if (source !== 'local') expect(await git('log', '-1', '--format=%an <%ae>')).toBe('Config Author <config@example.test>\n');
  await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('saves in a linked work tree with the repository variables of another repo', async () => {
  await init();
  const main = stateDir;
  const linked = join(box.root, 'linked');
  await git('worktree', 'add', '-qb', 'linked', linked);
  const mainHead = await git('rev-parse', 'HEAD');
  const other = join(box.root, 'other-repo');
  stateDir = other;
  await mkdir(other);
  await init([file('note', 'other repo\n')]);
  const initial = await git('rev-parse', 'HEAD');
  stateDir = linked;
  await mkdir(join(linked, 'locks'));
  for (const [name, path] of Object.entries({ GIT_DIR: '.git', GIT_COMMON_DIR: '.git', GIT_INDEX_FILE: '.git/index', GIT_OBJECT_DIRECTORY: '.git/objects', GIT_WORK_TREE: '' })) {
    vi.stubEnv(name, join(other, path));
  }
  expect((await lstat(join(linked, '.git'))).isFile()).toBe(true);
  expect(await saveState(deps, await inputFor([file('note')]))).toMatchObject({ kind: 'saved' });
  expect(await git('show', 'HEAD:note')).toBe('new\n');
  expect(await box.git(other, ['rev-parse', 'HEAD'])).toMatchObject({ code: 0, stdout: initial });
  expect(await box.git(other, ['show', ':note'])).toMatchObject({ code: 0, stdout: 'other repo\n' });
  expect(await box.git(main, ['rev-parse', 'HEAD'])).toMatchObject({ code: 0, stdout: mainHead });
});

it.each(['core.worktree', 'core.bare'] as const)('saves in its own folder with local %s', async (key) => {
  await init();
  const other = join(box.root, 'other');
  await mkdir(other);
  await git('config', '--local', key, key === 'core.worktree' ? other : 'true');
  const checked = await ready(['note']);
  expect(checked).toMatchObject({ ok: true });
  expect(await saveState(deps, {
    stateDir, ready: get(checked), files: [file('note')], command: commands.upgrade, message: 'save notes',
  })).toMatchObject({ kind: 'saved', committed: true });
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('new\n');
  expect(await git('show', 'HEAD:note')).toBe('new\n');
});

it.each([['LF under a line-end rule', '100644'], ['executable', '100755'], ['link at HEAD', '100644']] as const)(
  'saves plain text and the expected mode for %s', async (kind, mode) => {
    await init();
    const path = join(stateDir, 'note');
    if (kind === 'LF under a line-end rule') await writeFile(join(stateDir, '.gitattributes'), 'note text eol=lf\n');
    if (kind === 'executable') await chmod(path, 0o755);
    if (kind === 'link at HEAD') {
      await unlink(path);
      await symlink('elsewhere', path);
    }
    await git('add', '-A');
    await git('commit', '-qm', kind);
    if (kind === 'link at HEAD') {
      await unlink(path);
      await writeFile(path, 'old\n');
    }
    const checked = get(await requireStateRepoReady(deps, stateDir, ['note'], commands.upgrade));
    expect(await saveState(deps, { ...await inputFor([]), ready: checked, files: [file('note')] })).toMatchObject({ kind: 'saved' });
    expect(await git('show', 'HEAD:note')).toBe('new\n');
    expect(await git('ls-tree', 'HEAD', '--', 'note')).toMatch(new RegExp(`^${mode} blob `));
    expect(await git('status', '--porcelain')).toBe('');
  },
);

it('commits only the files of the save, keeps every staged entry, and warns about a staged entry of a saved file', async () => {
  await init([file('note'), file('keep'), file('gone')]);
  await writeFile(join(stateDir, 'note'), 'owner\n');
  await writeFile(join(stateDir, 'new'), 'owner\n');
  await writeFile(join(stateDir, 'keep'), 'owner\n');
  await git('add', 'note', 'new', 'keep');
  await git('rm', '-q', 'gone');
  const staged = await git('ls-files', '--stage');

  const warned: string[] = [];
  const saved = await saveState({ ...deps, warn: (message) => { warned.push(message); } }, await inputFor([file('note', 'owner\n', 'owner\nnew\n')]));

  expect(saved).toMatchObject({ kind: 'saved', committed: true });
  expect(await git('show', '--format=', '--name-status', 'HEAD')).toBe('M\tnote\n');
  expect(await git('show', 'HEAD:note')).toBe('owner\nnew\n');
  expect(await git('ls-files', '--stage')).toBe(staged);
  expect(warned).toEqual(['The staged entry for note stays. Use "git diff --cached" in .factory.']);
});

it('moves a folder with edits of the owner, and keeps each edit on disk and each staged entry', async () => {
  await mkdir(join(stateDir, 'briefs'));
  const names = ['open.md', 'staged.md', 'same.md'];
  await init(names.map((name) => file(`briefs/${name}`)));
  for (const name of ['open.md', 'staged.md', 'new.md']) await writeFile(join(stateDir, 'briefs', name), `owner ${name}\n`);
  await git('add', 'briefs/staged.md');
  const moves = [{ from: 'briefs', to: 'orders' }];
  const checked = get(await requireStateRepoReady(deps, stateDir, [], commands.upgrade, { folderMoves: moves }));

  expect(await saveState(deps, { stateDir, ready: checked, files: [], moves, message: 'move', command: commands.upgrade }))
    .toMatchObject({ kind: 'saved', committed: true });

  for (const name of ['open.md', 'staged.md', 'new.md']) {
    expect(await readFile(join(stateDir, 'orders', name), 'utf8')).toBe(`owner ${name}\n`);
  }
  expect(await git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('orders/open.md\norders/same.md\norders/staged.md\n');
  expect(await git('show', 'HEAD:orders/staged.md')).toBe('old\n');
  expect(await git('show', ':briefs/staged.md')).toBe('owner staged.md\n');
});
