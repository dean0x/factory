import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNodeDeps } from '../../src/core/node-deps.js';
import type { Deps } from '../../src/core/deps.js';
import { requireStateRepoReady } from '../../src/core/git.js';
import { landSave, prepareSave, saveState, undoSave, writeSave, type SaveJournal } from '../../src/state/save.js';
import { ok } from '../../src/core/result.js';
import { commands, stateLock } from '../../src/names.js';
import { withStateLock } from '../../src/state/state-lock.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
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
    expect(await check()).toMatchObject({ ok: false, error: { message: expect.stringContaining('Another factory command') } });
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
const ready = (paths: string[], target = deps) => requireStateRepoReady(target, stateDir, paths, 'the save', commands.upgrade);
const prepare = async (files: ReturnType<typeof file>[], target = deps) => {
  const checked = get(await ready(files.map(({ path }) => path), target));
  const input = { stateDir, ready: checked, files, message: 'save notes', command: commands.upgrade };
  return prepareSave(target, input);
};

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
});

it.each([
  ['lost item', '{"items":[{"id":"keep"}]}\n', '{"items":[]}\n', 'removes the item id'],
  ['unreadable board', 'not json\n', '{"items":[]}\n', 'not valid JSON'],
  ['large text', '{"items":[]}\n', 'x'.repeat(1024 * 1024 + 1), 'larger than'],
])('refuses %s before it changes the repo', async (_case, old, next, reason) => {
  await init([file('board.json', old)]);
  const head = await git('rev-parse', 'HEAD');
  expect(await prepare([file('board.json', old, next)])).toMatchObject({ ok: false, error: { message: expect.stringContaining(reason) } });
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await git('status', '--porcelain')).toBe('');
});

it('does not read a broken board when its entry stays the same', async () => {
  await init([file('board.json', 'not json\n')]);
  expect(get(await prepare([file('board.json', 'not json\n', 'not json\n')])).commit).toBeNull();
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
});

it.each(['locked', 'error', 'time limit'] as const)('does not move HEAD after an index fault: %s', async (fault) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  get(await writeSave(deps, plan, written));
  if (fault === 'locked') await writeFile(join(stateDir, '.git', 'index.lock'), 'lock');
  const target: Deps = { ...deps, run: (cmd, args, options) => {
    expect(args).not.toContain('update-ref');
    if (fault !== 'locked' && args.includes('--index-info')) return Promise.resolve(stopped(fault));
    return deps.run(cmd, args, options);
  } };
  expect(await landSave(target, plan, written)).toMatchObject({ kind: 'undo', indexLocked: fault === 'locked' });
  expect(await git('show', 'HEAD:note')).toBe('old\n');
});

it('does not write after HEAD moves or becomes unreadable', async () => {
  await init();
  const plan = get(await prepare([file('note')]));
  const broken = runAt('HEAD', () => Promise.resolve(stopped('cannot read HEAD')));
  expect(await writeSave(broken, plan, journal())).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot read HEAD') } });
  await git('commit', '--allow-empty', '-qm', 'owner commit');
  expect(await writeSave(deps, plan, journal())).toMatchObject({ ok: false, error: { message: expect.stringContaining('changed before the write') } });
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('old\n');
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
  expect(result.error.message).not.toContain('again');
  expect(result.error.message).toContain(`Checked commit: ${plan.ready.head}`);
  expect(result.error.message).toContain(`Built commit: ${plan.commit}`);
  expect(result.error.message).toContain(fault === 'second write' ? 'Back: none' : 'Back: .factory/other');
  expect(result.error.message).toContain('Files and entries that stay: .factory/note');
  if (fault === 'second write') expect(result.error.message).toContain('other (not written)');
  expect(result.error.hint).not.toMatch(/run .* again|commit (?:or|the files)/i);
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

it.each(['lost', 'cannot check'])('stops both write and land if the lock is %s', async (fault) => {
  await init();
  const plan = get(await prepare([file('note')]));
  const written = journal();
  const checkLock = async () => stopped(`Lock: ${fault}. Another factory command can work here.`);
  expect(await writeSave(deps, plan, written, checkLock)).toMatchObject({ ok: false, error: { message: expect.stringContaining('No files were written: note') } });
  get(await writeSave(deps, plan, written));
  const land = await landSave(deps, plan, written, checkLock);
  expect(land.kind).toBe('keep');
  if (land.kind === 'saved') return;
  const result = await undoSave(deps, { home: box.root, plan, journal: written, cause: land.cause, land });
  expect(result).toMatchObject({ kind: 'stays', lockLost: true, error: { message: expect.stringContaining('note') } });
  expect(await git('show', 'HEAD:note')).toBe('old\n');
  expect(await readFile(join(stateDir, 'note'), 'utf8')).toBe('new\n');
});

it('records the checked paths and contents in the Git fixture', async () => {
  const dir = '/x/.factory';
  const fixture = { saves: { [dir]: { files: { note: 'old\n', keep: 'keep\n' } } } };
  const { handler, log } = gitHandler(fixture);
  const fake = createFakeDeps({ run: handler });
  fake.seedDir(`${dir}/locks`);
  fake.seed(`${dir}/note`, 'old\n');
  const checked = get(await requireStateRepoReady(fake, dir, ['note'], 'the save', commands.upgrade));
  const input = { stateDir: dir, ready: checked, files: [file('note')], command: commands.upgrade, message: 'save' };
  const plan = await prepareSave(fake, input);
  expect(plan).toMatchObject({ ok: true, value: { commit: expect.stringMatching(/^[0-9a-f]{40}$/) } });
  if (!plan.ok) return;
  const written = journal();
  get(await writeSave(fake, plan.value, written));
  expect(await landSave(fake, plan.value, written)).toMatchObject({ kind: 'saved' });
  const saved = log.saves(dir);
  expect(saved?.head).toBe(plan.value.commit);
  expect(saved?.commits.get(saved.head ?? '')).toEqual(new Map([['note', 'new\n'], ['keep', 'keep\n']]));
  expect(saved?.landedPaths).toEqual([['note']]);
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
    expect(result).toMatchObject({ kind: 'restored', error: { message: expect.stringContaining('The files are as they were') } });
    expect(await git('rev-parse', 'HEAD')).toBe(head);
    expect(await git('ls-files', '--stage')).toBe(originalIndex);
    for (const { path } of files) expect(await readFile(join(stateDir, path), 'utf8')).toBe('old\n');
  },
);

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
