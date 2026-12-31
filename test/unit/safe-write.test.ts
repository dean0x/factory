import { chmod, mkdtemp, lstat, mkdir, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { failure, type CliResult } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { createInFolder, withFolderLock, writeInFolder, type FolderLock, type FolderTarget } from '../../src/core/safe-write.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';

const PARENT = '/h/state';
const FOLDER = '/h/state/last';
const NAME = 'entry';
const FILE = `${FOLDER}/${NAME}`;
const TARGET: FolderTarget = { folder: FOLDER, name: NAME, mode: 0o600 };
const LOCK: FolderLock = { suffix: '.lock', takeoverSuffix: '.takeover', mode: 0o600, attempts: 3, waitMs: 10, staleMs: 1_000 };

const fakeWithParent = (options: Parameters<typeof createFakeDeps>[0] = {}): FakeDeps => {
  const deps = createFakeDeps(options);
  deps.seedDir(PARENT);
  return deps;
};

const errorOf = <T>(result: CliResult<T>): { kind: string; message: string; hint?: string } => {
  if (result.ok) throw new Error('the call should have failed');
  return result.error;
};

describe('safe write: with the fake file system', () => {
  it('creates the folder and the file, and leaves no temporary file', async () => {
    const deps = fakeWithParent();
    const result = await writeInFolder(deps, TARGET, 'first\n');
    expect(result).toEqual({ ok: true, value: undefined });
    expect(deps.files.get(FILE)).toBe('first\n');
    expect([...deps.files.keys()]).toEqual([FILE]);
    expect(deps.dirs.has(FOLDER)).toBe(true);
  });

  it('replaces the text of a file that exists', async () => {
    const deps = fakeWithParent();
    deps.seed(FILE, 'old\n');
    expect(await writeInFolder(deps, TARGET, 'new\n')).toEqual({ ok: true, value: undefined });
    expect(deps.files.get(FILE)).toBe('new\n');
    expect([...deps.files.keys()]).toEqual([FILE]);
  });

  it('fails, and writes nothing, when the target is a folder', async () => {
    const deps = fakeWithParent();
    deps.seedDir(FILE);
    const error = errorOf(await writeInFolder(deps, TARGET, 'text\n'));
    expect(error.kind).toBe('failure');
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('fails when the write fails, and leaves the old text', async () => {
    const deps = fakeWithParent();
    deps.seed(FILE, 'old\n');
    const broken: Deps = { ...deps, fs: { ...deps.fs, writeTextAtomic: async () => failure('disk full') } };
    expect(errorOf(await writeInFolder(broken, TARGET, 'new\n')).message).toContain('disk full');
    expect(deps.files.get(FILE)).toBe('old\n');
  });

  it('asks for a flush only when the target names one', async () => {
    const deps = fakeWithParent();
    await writeInFolder(deps, TARGET, 'plain\n');
    expect(deps.syncedWrites).toEqual([]);
    await writeInFolder(deps, { ...TARGET, sync: true }, 'flushed\n');
    expect(deps.syncedWrites).toEqual([FILE]);
  });

  it('gives the folder the mode that the caller names, only when it creates the folder', async () => {
    const deps = fakeWithParent();
    await writeInFolder(deps, { ...TARGET, folderMode: 0o700 }, 'text\n');
    expect(deps.modes.get(FOLDER)).toBe(0o700);
    deps.modes.delete(FOLDER);
    await writeInFolder(deps, { ...TARGET, folderMode: 0o755 }, 'again\n');
    expect(deps.modes.has(FOLDER)).toBe(false);
  });
});

describe('safe create: with the fake file system', () => {
  it('creates the folder and a new file with the modes, and gives the path of the file', async () => {
    const deps = fakeWithParent();
    const result = await createInFolder(deps, { ...TARGET, folderMode: 0o700 }, 'first\n');
    expect(result).toEqual({ ok: true, value: FILE });
    expect(deps.files.get(FILE)).toBe('first\n');
    expect(deps.modes.get(FILE)).toBe(0o600);
    expect(deps.modes.get(FOLDER)).toBe(0o700);
    expect([...deps.files.keys()]).toEqual([FILE]);
  });

  it('never replaces a file that exists, and keeps its text', async () => {
    const deps = fakeWithParent();
    deps.seed(FILE, 'old\n');
    const error = errorOf(await createInFolder(deps, TARGET, 'new\n'));
    expect(error.kind).toBe('failure');
    expect(deps.files.get(FILE)).toBe('old\n');
  });

  it('never writes through a file that is a link, and keeps the target of the link', async () => {
    const deps = fakeWithParent({ links: { [FILE]: '/h/elsewhere/victim' } });
    deps.seedDir(FOLDER);
    expect(errorOf(await createInFolder(deps, TARGET, 'new\n')).kind).toBe('failure');
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('makes the folder only: a parent that is not there gives a failure, and the parent is not made', async () => {
    const deps = createFakeDeps();
    expect(errorOf(await createInFolder(deps, TARGET, 'x')).kind).toBe('failure');
    expect(deps.dirs.has(PARENT)).toBe(false);
    expect(deps.dirs.has(FOLDER)).toBe(false);
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('makes the folder and the file when the folder was made by another process after the check', async () => {
    const deps = fakeWithParent();
    const racing: Deps = {
      ...deps,
      fs: {
        ...deps.fs,
        mkdirOne: async (path, mode) => {
          deps.seedDir(path);
          return deps.fs.mkdirOne(path, mode);
        },
      },
    };
    expect(await createInFolder(racing, TARGET, 'first\n')).toEqual({ ok: true, value: FILE });
    expect(deps.files.get(FILE)).toBe('first\n');
  });
});

describe('safe lock: with the fake file system', () => {
  const lockFile = `${FILE}.lock`;
  const done = async (): Promise<CliResult<string>> => ok('done');

  it('runs the work with the lock file in the folder, and removes the lock file after it', async () => {
    const deps = fakeWithParent();
    let seen: string[] = [];
    const result = await withFolderLock(deps, TARGET, LOCK, async () => {
      seen = [...deps.files.keys()];
      return ok('done');
    });
    expect(result).toEqual({ ok: true, value: 'done' });
    expect(seen).toEqual([lockFile]);
    expect(deps.files.size).toBe(0);
    expect(deps.modes.get(lockFile)).toBe(0o600);
  });

  it('removes the lock file when the work gives a failure, and gives that failure', async () => {
    const deps = fakeWithParent();
    const result = await withFolderLock(deps, TARGET, LOCK, async () => failure('the work failed'));
    expect(errorOf(result).message).toBe('the work failed');
    expect(deps.files.size).toBe(0);
  });

  it('removes the lock file when the work throws, and lets the throw pass', async () => {
    const deps = fakeWithParent();
    await expect(
      withFolderLock(deps, TARGET, LOCK, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(deps.files.size).toBe(0);
  });

  it('keeps the lock file of the process that took over a stale lock when the first holder ends late, and removes it when that process ends', async () => {
    const deps = fakeWithParent();
    let endSecond: () => void = () => undefined;
    const secondMayEnd = new Promise<void>((resolve) => (endSecond = resolve));
    let secondHolds: () => void = () => undefined;
    const secondHolding = new Promise<void>((resolve) => (secondHolds = resolve));
    let secondText: string | undefined;
    let second: Promise<CliResult<string>> = Promise.resolve(ok('not started'));

    const first = await withFolderLock(deps, TARGET, LOCK, async () => {
      const firstText = deps.files.get(lockFile);
      // The lock of the first holder is older than the stale age, so the second holder takes it by the stale rule.
      deps.advance(LOCK.staleMs + 1);
      second = withFolderLock(deps, TARGET, LOCK, async () => {
        secondText = deps.files.get(lockFile);
        secondHolds();
        await secondMayEnd;
        return ok('second');
      });
      await secondHolding;
      expect(secondText).toBeDefined();
      expect(secondText).not.toBe(firstText);
      return ok('first');
    });

    // The first holder ends: its release leaves the lock file of the second holder, and its own result is not changed.
    expect(first).toEqual({ ok: true, value: 'first' });
    expect(deps.files.get(lockFile)).toBe(secondText);

    endSecond();
    expect(await second).toEqual({ ok: true, value: 'second' });
    expect(deps.files.size).toBe(0);
  });

  it('does not run the work, and keeps the lock of the other process, when the lock stays', async () => {
    const deps = fakeWithParent();
    deps.seed(lockFile, '1\n');
    let ran = false;
    const result = await withFolderLock(deps, TARGET, LOCK, async () => {
      ran = true;
      return done();
    });
    expect(errorOf(result)).toMatchObject({ kind: 'failure', message: expect.stringContaining(lockFile) });
    expect(ran).toBe(false);
    expect(deps.sleeps).toEqual([10, 10]);
    expect([...deps.files.entries()]).toEqual([[lockFile, '1\n']]);
  });

  it('does not run the work when a link that leads to nothing is at the lock path, and names the path', async () => {
    const deps = fakeWithParent({ links: { [lockFile]: '/outside/target' } });
    let ran = false;
    const result = await withFolderLock(deps, TARGET, LOCK, async () => {
      ran = true;
      return done();
    });
    expect(errorOf(result)).toMatchObject({ kind: 'failure', message: expect.stringContaining(lockFile) });
    expect(ran).toBe(false);
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('fails with the reason when the lock file can not be made', async () => {
    const deps = fakeWithParent();
    const denied: Deps = { ...deps, fs: { ...deps.fs, writeTextExclusive: async () => failure('cannot write: EACCES') } };
    expect(errorOf(await withFolderLock(denied, TARGET, LOCK, done)).message).toContain('EACCES');
  });
});

describe('safe write: with the real file system', () => {
  const deps = createNodeDeps();
  let dir = '';
  let counter = 0;

  const fresh = async (): Promise<{ parent: string; folder: string; target: FolderTarget }> => {
    const parent = join(dir, `case-${(counter += 1)}`);
    await mkdir(parent);
    const folder = join(parent, 'last');
    return { parent, folder, target: { folder, name: NAME, mode: 0o600, folderMode: 0o700 } };
  };

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'factory-safe-write-')));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates the folder and the file with the modes, and leaves no temporary file', async () => {
    const { folder, target } = await fresh();
    expect(await writeInFolder(deps, target, 'one\n')).toEqual({ ok: true, value: undefined });
    expect(await readFile(join(folder, NAME), 'utf8')).toBe('one\n');
    expect((await lstat(join(folder, NAME))).mode & 0o777).toBe(0o600);
    expect((await lstat(folder)).mode & 0o777).toBe(0o700);
    expect(await readdir(folder)).toEqual([NAME]);
  });

  it('replaces a file that exists', async () => {
    const { folder, target } = await fresh();
    await writeInFolder(deps, target, 'one\n');
    await writeInFolder(deps, target, 'two\n');
    expect(await readFile(join(folder, NAME), 'utf8')).toBe('two\n');
    expect(await readdir(folder)).toEqual([NAME]);
  });

  it('creates a new file with the modes, and gives its real path; a second create keeps the first text', async () => {
    const { folder, target } = await fresh();
    expect(await createInFolder(deps, target, 'one\n')).toEqual({ ok: true, value: join(folder, NAME) });
    expect((await lstat(join(folder, NAME))).mode & 0o777).toBe(0o600);
    expect((await lstat(folder)).mode & 0o777).toBe(0o700);
    expect(errorOf(await createInFolder(deps, target, 'two\n')).kind).toBe('failure');
    expect(await readFile(join(folder, NAME), 'utf8')).toBe('one\n');
  });

  it('never writes through a file that is a link to a path that does not exist', async () => {
    const { parent, folder, target } = await fresh();
    await mkdir(folder);
    const missing = join(parent, 'missing.txt');
    await symlink(missing, join(folder, NAME));
    expect(errorOf(await createInFolder(deps, target, 'text\n')).kind).toBe('failure');
    expect(await readdir(parent)).not.toContain('missing.txt');
  });

  it('makes the folder only: a parent that is not there gives a failure, and no parent is made', async () => {
    const { parent, target } = await fresh();
    await rm(parent, { recursive: true });
    expect(errorOf(await createInFolder(deps, target, 'text\n')).kind).toBe('failure');
    await expect(lstat(parent)).rejects.toThrow();
  });

  it('changes the linked file when the file is a link, and the link stays', async () => {
    const { parent, folder, target } = await fresh();
    await mkdir(folder);
    const real = join(parent, 'real.txt');
    await writeFile(real, 'old\n', 'utf8');
    await symlink(real, join(folder, NAME));
    expect(await writeInFolder(deps, target, 'new\n')).toEqual({ ok: true, value: undefined });
    expect(await readFile(real, 'utf8')).toBe('new\n');
    expect(await readlink(join(folder, NAME))).toBe(real);
    expect(await readdir(folder)).toEqual([NAME]);
    expect((await readdir(parent)).sort()).toEqual(['last', 'real.txt']);
  });

  it('writes into the linked folder when the folder is a link, and the link stays', async () => {
    const { parent, folder, target } = await fresh();
    const real = join(parent, 'real');
    await mkdir(real);
    await symlink(real, folder);
    expect(await writeInFolder(deps, target, 'text\n')).toEqual({ ok: true, value: undefined });
    expect(await readFile(join(real, NAME), 'utf8')).toBe('text\n');
    expect(await readlink(folder)).toBe(real);
    expect(await readdir(real)).toEqual([NAME]);
  });

  it('puts the file in the place of a link that leads to nothing', async () => {
    const { parent, folder, target } = await fresh();
    await mkdir(folder);
    await symlink(join(parent, 'missing.txt'), join(folder, NAME));
    expect(await writeInFolder(deps, target, 'text\n')).toEqual({ ok: true, value: undefined });
    expect((await lstat(join(folder, NAME))).isFile()).toBe(true);
    expect(await readFile(join(folder, NAME), 'utf8')).toBe('text\n');
    expect(await readdir(parent)).toEqual(['last']);
  });

  it('leaves the old file whole when the write fails in the middle', async () => {
    const { parent, folder, target } = await fresh();
    await mkdir(folder);
    const real = join(parent, 'real');
    await mkdir(real);
    await writeFile(join(real, 'file'), 'old\n', 'utf8');
    await symlink(join(real, 'file'), join(folder, NAME));
    // The folder of the linked file takes no new entry, so the write stops before it can replace the file.
    await chmod(real, 0o500);
    const result = await writeInFolder(deps, target, 'new\n');
    await chmod(real, 0o700);
    expect(errorOf(result).kind).toBe('failure');
    expect(await readFile(join(real, 'file'), 'utf8')).toBe('old\n');
    expect(await readdir(real)).toEqual(['file']);
    expect(await readlink(join(folder, NAME))).toBe(join(real, 'file'));
  });

  it('lets one writer at a time read and change the file, so five writers lose no step, and leaves no lock file', async () => {
    const { folder, target } = await fresh();
    const patient: FolderLock = { ...LOCK, attempts: 400, waitMs: 5, staleMs: 60_000 };
    const countUp = async (): Promise<CliResult<void>> => {
      const stored = await deps.fs.readText(join(folder, NAME));
      const count = stored.ok ? Number(stored.value) : 0;
      await new Promise((resolve) => setTimeout(resolve, 2));
      return writeInFolder(deps, target, `${count + 1}`);
    };
    const results = await Promise.all(Array.from({ length: 5 }, () => withFolderLock(deps, target, patient, countUp)));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await readFile(join(folder, NAME), 'utf8')).toBe('5');
    expect(await readdir(folder)).toEqual([NAME]);
  });

  it('does not run the work when the lock path is a link to a new file, and leaves the target of the link as it was', async () => {
    const { parent, folder, target } = await fresh();
    await mkdir(folder);
    const victim = join(parent, 'victim.txt');
    await writeFile(victim, 'victim', 'utf8');
    await symlink(victim, join(folder, `${NAME}.lock`));
    let ran = false;
    const result = await withFolderLock(deps, target, LOCK, async () => {
      ran = true;
      return ok(undefined);
    });
    expect(errorOf(result).kind).toBe('failure');
    expect(ran).toBe(false);
    expect(await readFile(victim, 'utf8')).toBe('victim');
    expect(await readdir(folder)).toEqual([`${NAME}.lock`]);
  });

  it('takes over a lock file that is older than the stale age, and removes the claim file', async () => {
    const { folder, target } = await fresh();
    await mkdir(folder);
    const lock = join(folder, `${NAME}.lock`);
    await writeFile(lock, '1\n', 'utf8');
    const old = new Date(Date.now() - 10 * LOCK.staleMs);
    await utimes(lock, old, old);
    const result = await withFolderLock(deps, target, LOCK, async () => ok('done'));
    expect(result).toEqual({ ok: true, value: 'done' });
    expect(await readdir(folder)).toEqual([]);
  });
});
