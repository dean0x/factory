import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { schemaIds } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { readStopMark, removeStopMark, writeStopMark, type StopMarkRead } from '../../src/workers/stop-mark.js';
import { createFakeDeps, type FakeDeps, type FakeOptions } from '../helpers/fake-deps.js';

const HOME = '/h/node';
const SESSION = 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const OTHER = 'b3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const PATHS = workerPathsOf(HOME, 'alpha');
const MARK = PATHS.stoppedFile;
const LINE = `${layoutOf(HOME).heartbeatDir}/${SESSION}`;
const AT = '2030-01-02T03:04:05.678Z';
const LATER = '2030-01-02T03:05:05.678Z';
const EARLIER = '2029-01-02T03:04:05.678Z';

const lineText = (session: string, eventAt: string | null): string => `${JSON.stringify({
  schema: schemaIds.lastSeen,
  session_id: session,
  event: eventAt === null ? null : 'Stop',
  event_at: eventAt,
  context_pct: eventAt === null ? 40 : null,
  pct_at: eventAt === null ? AT : null,
})}\n`;

/** A worker alpha with a pointer to a session, and the line of that session. */
const worker = (options: FakeOptions = {}): FakeDeps => {
  const deps = createFakeDeps(options);
  deps.seedDir(PATHS.dir);
  deps.seed(PATHS.lastSessionFile, `${SESSION}\n`);
  deps.seed(LINE, lineText(SESSION, AT));
  return deps;
};

const marked = async (deps: FakeDeps = worker()): Promise<FakeDeps> => {
  const written = await writeStopMark(deps, HOME, 'alpha');
  if (!written.ok) throw new Error(written.error.message);
  return deps;
};

const read = (deps: Deps): Promise<StopMarkRead> => readStopMark(deps, HOME, 'alpha');

/** A copy of the deps that logs each flush, write and removal in order. With `flushFails`, each flush is a failure. */
const logged = (deps: FakeDeps, flushFails = false): { readonly deps: Deps; readonly log: readonly string[] } => {
  const log: string[] = [];
  const flush = (method: 'syncFile' | 'syncDirectory') => async (path: string) => {
    log.push(`${method} ${path}`);
    return flushFails ? failure(`cannot sync ${path}: EIO`) : deps.fs[method](path);
  };
  return {
    log,
    deps: {
      ...deps,
      fs: {
        ...deps.fs,
        syncFile: flush('syncFile'),
        syncDirectory: flush('syncDirectory'),
        writeTextAtomic: async (path, ...rest) => {
          log.push(`write ${path}`);
          return deps.fs.writeTextAtomic(path, ...rest);
        },
        removeFile: async (path) => {
          log.push(`remove ${path}`);
          return deps.fs.removeFile(path);
        },
      },
    },
  };
};

const LINE_FLUSHES = [`syncFile ${LINE}`, `syncDirectory ${layoutOf(HOME).heartbeatDir}`];

const markText = (change: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ schema: schemaIds.stopped, at: AT, session_id: SESSION, event_at: AT, ...change })}\n`;

describe('writeStopMark', () => {
  it('writes the session and its last event, and flushes the file', async () => {
    const deps = await marked();
    expect(JSON.parse(deps.files.get(MARK) ?? 'null')).toEqual({
      schema: 'factory.stopped/v1', at: deps.now().toISOString(), session_id: SESSION, event_at: AT,
    });
    expect(deps.syncedWrites).toContain(MARK);
  });

  it('marks a worker that never had a session', async () => {
    const deps = createFakeDeps();
    deps.seedDir(PATHS.dir);
    await marked(deps);
    expect(JSON.parse(deps.files.get(MARK) ?? 'null')).toMatchObject({ session_id: null, event_at: null });
    expect(await read(deps)).toEqual({ kind: 'stopped' });
  });

  it('writes no mark when the pointer can not be read', async () => {
    const deps = worker();
    const faulty: Deps = {
      ...deps,
      fs: {
        ...deps.fs,
        readTextLimited: async (path, ...rest) =>
          path === PATHS.lastSessionFile ? failure(`cannot read ${path}: EACCES`) : deps.fs.readTextLimited(path, ...rest),
      },
    };
    const written = await writeStopMark(faulty, HOME, 'alpha');
    expect(written.ok).toBe(false);
    expect(deps.files.has(MARK)).toBe(false);
  });

  it('flushes the line that it names, then its folder, before it writes the mark', async () => {
    const { deps, log } = logged(worker());
    expect((await writeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
    expect(log).toEqual([...LINE_FLUSHES, `write ${MARK}`]);
  });

  it('writes the mark when a flush of the line fails', async () => {
    const fake = worker();
    const { deps, log } = logged(fake, true);
    expect((await writeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
    expect(log).toEqual([...LINE_FLUSHES, `write ${MARK}`]);
    expect(fake.files.has(MARK)).toBe(true);
  });

  it('refuses an id that is not a slug, and writes nothing', async () => {
    const deps = worker();
    const before = new Map(deps.files);
    expect((await writeStopMark(deps, HOME, '../beta')).ok).toBe(false);
    expect(deps.files).toEqual(before);
  });

  it('replaces a link at the path, and the target of the link stays', async () => {
    const home = await mkdtemp(join(tmpdir(), 'factory-stop-mark-'));
    try {
      const { dir, stoppedFile } = workerPathsOf(home, 'alpha');
      const target = join(home, 'target');
      await mkdir(dir, { recursive: true });
      await writeFile(target, 'the text of a person\n');
      await symlink(target, stoppedFile);
      const deps = createNodeDeps();
      const written = await writeStopMark(deps, home, 'alpha');
      expect(written.ok).toBe(true);
      expect(await readFile(target, 'utf8')).toBe('the text of a person\n');
      expect(await readStopMark(deps, home, 'alpha')).toEqual({ kind: 'stopped' });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('readStopMark: the mark against the newest session', () => {
  it('is none with no mark', async () => {
    expect(await read(worker())).toEqual({ kind: 'none' });
  });

  it('is stopped while the session and its last event are the same', async () => {
    expect(await read(await marked())).toEqual({ kind: 'stopped' });
  });

  it.each([
    ['a later event', LATER],
    ['an event with an earlier clock time', EARLIER],
  ])('is cancelled by %s', async (_name, eventAt) => {
    const deps = await marked();
    deps.seed(LINE, lineText(SESSION, eventAt));
    expect(await read(deps)).toEqual({ kind: 'none' });
  });

  it('is cancelled by another session', async () => {
    const deps = await marked();
    deps.seed(PATHS.lastSessionFile, `${OTHER}\n`);
    expect(await read(deps)).toEqual({ kind: 'none' });
  });

  it.each([
    ['an empty line', ''],
    ['a line with no event', lineText(SESSION, null)],
  ])('stays stopped with %s, which proves no other event', async (_name, text) => {
    const deps = await marked();
    deps.seed(LINE, text);
    expect(await read(deps)).toEqual({ kind: 'stopped' });
  });

  it('stays stopped when the pointer can not be read', async () => {
    const deps = await marked();
    const faulty: Deps = {
      ...deps,
      fs: {
        ...deps.fs,
        readTextLimited: async (path, ...rest) =>
          path === PATHS.lastSessionFile ? failure(`cannot read ${path}: EACCES`) : deps.fs.readTextLimited(path, ...rest),
      },
    };
    expect(await read(faulty)).toEqual({ kind: 'stopped' });
  });

  it('stays stopped with an empty pointer, which proves no other session', async () => {
    const deps = await marked();
    deps.seed(PATHS.lastSessionFile, '');
    expect(await read(deps)).toEqual({ kind: 'stopped' });
  });
});

describe('readStopMark: a damaged mark counts as stopped and is named', () => {
  const damaged = async (deps: Deps): Promise<string> => {
    const result = await read(deps);
    if (result.kind !== 'damaged') throw new Error(`the mark should be damaged, not ${result.kind}`);
    return result.reason;
  };

  it.each([
    ['an empty file', ''],
    ['a wrong text', 'stopped\n'],
    ['another schema', markText({ schema: 'factory.stopped/v2' })],
    ['an unknown key', markText({ extra: 1 })],
    ['a session id that is not a UUID', markText({ session_id: 'mine' })],
    ['more bytes than the cap', markText({ at: `${AT}${' '.repeat(600)}` })],
  ])('%s', async (_name, text) => {
    const deps = worker();
    deps.seed(MARK, text);
    expect(await damaged(deps)).toContain(MARK);
  });

  it('a link', async () => {
    expect(await damaged(worker({ links: { [MARK]: '/elsewhere' } }))).toContain(MARK);
  });

  it('a folder', async () => {
    const deps = worker();
    deps.seedDir(MARK);
    expect(await damaged(deps)).toContain(MARK);
  });

  it('a path that can not be read', async () => {
    const deps = worker();
    const faulty: Deps = { ...deps, fs: { ...deps.fs, lstat: async (path) => failure(`cannot read ${path}: EACCES`) } };
    expect(await damaged(faulty)).toContain(MARK);
  });
});

describe('removeStopMark', () => {
  it('removes the mark, and a worker with no mark is no fault', async () => {
    const deps = await marked();
    expect((await removeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
    expect(deps.files.has(MARK)).toBe(false);
    expect((await removeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
  });

  it('flushes the folder of the worker after the removal', async () => {
    const { deps, log } = logged(await marked());
    expect((await removeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
    expect(log).toEqual([`remove ${MARK}`, `syncDirectory ${PATHS.dir}`]);
  });

  it('removes and flushes nothing when there is no mark', async () => {
    const { deps, log } = logged(worker());
    expect((await removeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
    expect(log).toEqual([]);
  });

  it('is done when the flush after the removal fails', async () => {
    const fake = await marked();
    const { deps, log } = logged(fake, true);
    expect((await removeStopMark(deps, HOME, 'alpha')).ok).toBe(true);
    expect(log).toEqual([`remove ${MARK}`, `syncDirectory ${PATHS.dir}`]);
    expect(fake.files.has(MARK)).toBe(false);
  });

  it('is a failure for a folder at the path', async () => {
    const deps = worker();
    deps.seedDir(MARK);
    expect((await removeStopMark(deps, HOME, 'alpha')).ok).toBe(false);
  });
});
