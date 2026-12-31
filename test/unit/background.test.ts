import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodeDeps } from '../../src/core/node-deps.js';
import type { Deps } from '../../src/core/deps.js';
import { schemaIds } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import {
  countBackground,
  readBackground,
  removeBackground,
  writeBackground,
  type BackgroundCounts,
} from '../../src/workers/background.js';
import { createFakeDeps, type FakeDeps, type FakeOptions } from '../helpers/fake-deps.js';
import { runHook } from '../helpers/package-registry.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';

const HOME = '/h/node';
const NODE_ID = sampleConfig().core.node.id;
const SESSION = 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const OTHER = 'b3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const FOLDER = layoutOf(HOME).backgroundDir;
const FILE = `${FOLDER}/alpha.json`;
const AT = '2030-01-02T03:04:05.678Z';

const UNKNOWN: BackgroundCounts = { command: null, monitor: null, agent: null, wakeup: null, other: null };
const NONE: BackgroundCounts = { command: 0, monitor: 0, agent: 0, wakeup: 0, other: 0 };
const SOME: BackgroundCounts = { command: 2, monitor: 1, agent: 0, wakeup: null, other: 3 };

const task = (type: unknown, status: unknown = 'running') => ({
  id: 'task-1', type, status, description: 'the-description', command: 'the-command',
});
const cron = (recurring: unknown, loop?: unknown) => ({
  id: 'cron-1', schedule: 'the-schedule', prompt: 'the-prompt', recurring, ...(loop === undefined ? {} : { loop }),
});

/** A worker alpha with its folder. A worker with no folder gets no file. */
const worker = (options: FakeOptions = {}): FakeDeps => {
  const deps = createFakeDeps(options);
  deps.seedDir(workerPathsOf(HOME, 'alpha').dir);
  return deps;
};
const ALPHA = { marker: 'alpha', worker: 'alpha' } as const;

const write = async (deps: Deps, counts: BackgroundCounts = SOME, session = SESSION): Promise<void> => {
  const written = await writeBackground(deps, HOME, ALPHA, session, counts);
  if (!written.ok) throw new Error(written.error.message);
};

const read = async (deps: Deps, session = SESSION): Promise<BackgroundCounts> => (await readBackground(deps, HOME, 'alpha', session)).counts;

const fileText = (change: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ schema: schemaIds.background, session_id: SESSION, written_at: AT, counts: SOME, ...change })}\n`;

describe('countBackground', () => {
  it('counts a shell as a command, a subagent as an agent, and a monitor', () => {
    const tasks = [task('shell'), task('shell'), task('subagent'), task('monitor')];
    expect(countBackground(tasks, [])).toEqual({ ...NONE, command: 2, agent: 1, monitor: 1 });
  });

  it('counts only a schedule with recurring false and loop true as a wakeup', () => {
    const crons = [cron(true), cron(false), cron(false, false), cron(true, true), cron(false, true)];
    expect(countBackground([], crons)).toEqual({ ...NONE, wakeup: 1 });
  });

  it.each([
    ['an unknown kind', task('workflow')],
    ['a kind that is a word of the language', task('constructor')],
    ['a status other than running', task('shell', 'completed')],
    ['a kind that is not text', task(7)],
    ['a task with no status', { type: 'shell' }],
    ['a task that is a text', 'shell'],
    ['a task that is null', null],
  ])('counts %s as other, and keeps the good entries', (_name, entry) => {
    expect(countBackground([entry, task('shell')], [])).toEqual({ ...NONE, command: 1, other: 1 });
  });

  it.each([
    ['recurring is not a boolean', cron('false', true)],
    ['loop is not a boolean', cron(false, 'true')],
    ['the schedule is null', null],
  ])('counts a schedule as other when %s, and keeps the good ones', (_name, entry) => {
    expect(countBackground([], [entry, cron(false, true)])).toEqual({ ...NONE, wakeup: 1, other: 1 });
  });

  it('gives not known for the kinds of the tasks with no list of tasks', () => {
    expect(countBackground(undefined, [cron(false, true), null])).toEqual({ ...UNKNOWN, wakeup: 1 });
  });

  it('gives not known for the wakeups with no list of schedules', () => {
    expect(countBackground([task('shell')], undefined)).toEqual({ ...NONE, command: 1, wakeup: null });
  });

  it('stops a count at 999', () => {
    const tasks = Array.from({ length: 1_200 }, () => task('shell'));
    expect(countBackground(tasks, []).command).toBe(999);
  });
});

describe('the file of a Stop event', () => {
  const input = (fields: Record<string, unknown>): string =>
    JSON.stringify({ session_id: SESSION, hook_event_name: 'Stop', ...fields });

  const stopped = async (fields: Record<string, unknown>): Promise<FakeDeps> => {
    const deps = createFakeDeps({ stdin: input(fields), env: { XDG_STATE_HOME: '/state', FACTORY_HOME: HOME, FACTORY_SESSION: NODE_ID } });
    seedConfig(deps, HOME);
    expect(await runHook(deps, ['Stop'])).toEqual({ ok: true, value: { context: null, problems: [] } });
    return deps;
  };

  it('holds only the session id, a time and a number for each kind, and no text of the input', async () => {
    const deps = await stopped({
      background_tasks: [task('shell'), task('subagent'), task('the-type', 'the-status')],
      session_crons: [cron(false, true), cron(true)],
      last_assistant_message: 'the-message',
    });
    const file = `${FOLDER}/${NODE_ID}.json`;
    expect(JSON.parse(deps.files.get(file) ?? 'null')).toEqual({
      schema: 'factory.background/v1',
      session_id: SESSION,
      written_at: deps.now().toISOString(),
      counts: { command: 1, monitor: 0, agent: 1, wakeup: 1, other: 1 },
    });
    expect([...deps.files.values()].join('')).not.toContain('the-');
    expect(deps.modes.get(file)).toBe(0o600);
    expect(deps.modes.get(FOLDER)).toBe(0o700);
    expect(deps.syncedWrites).toContain(file);
  });

  it.each([
    ['both lists missing', {}],
    ['both lists of another type', { background_tasks: 'the-command', session_crons: { prompt: 'the-prompt' } }],
  ])('keeps the Stop event and gives not known with %s', async (_name, fields) => {
    const deps = await stopped(fields);
    expect(deps.files.get(`${layoutOf(HOME).heartbeatDir}/${SESSION}`)).toContain('"event":"Stop"');
    expect((await readBackground(deps, HOME, NODE_ID, SESSION)).counts).toEqual(UNKNOWN);
    expect([...deps.files.values()].join('')).not.toContain('the-');
  });
});

describe('writeBackground', () => {
  const lastWrite = (deps: FakeDeps): string => String(JSON.parse(deps.files.get(FILE) ?? 'null')['written_at']);
  const seeded = (text: string = fileText()): FakeDeps => {
    const deps = worker();
    deps.seed(FILE, text);
    return deps;
  };

  it.each([
    ['each count is 0', NONE],
    ['each count is 0 or not known', { ...NONE, wakeup: null }],
    ['no count is known', UNKNOWN],
  ])('writes nothing when the session and the counts are those of the file and %s', async (_name, counts) => {
    const text = fileText({ counts });
    const deps = seeded(text);
    await write(deps, counts);
    expect(deps.files.get(FILE)).toBe(text);
    expect(deps.syncedWrites).toEqual([]);
  });

  it('writes the same counts again when a count is above 0, so the file has the time of this turn', async () => {
    const deps = seeded();
    await write(deps);
    expect(lastWrite(deps)).toBe(deps.now().toISOString());
    expect(await read(deps)).toEqual(SOME);
    expect(deps.syncedWrites).toEqual([FILE]);
  });

  it.each([
    ['a count differs', { ...SOME, command: 3 }, SESSION],
    ['a count is not known now', { ...SOME, command: null }, SESSION],
    ['the session differs', SOME, OTHER],
  ])('writes the file again when %s', async (_name, counts, session) => {
    const deps = seeded();
    await write(deps, counts, session);
    expect(lastWrite(deps)).toBe(deps.now().toISOString());
    expect(await read(deps, session)).toEqual(counts);
  });

  it('replaces a file that is damaged', async () => {
    const deps = seeded('a cut fi');
    await write(deps);
    expect(await read(deps)).toEqual(SOME);
  });

  it('writes no file for a worker with no folder', async () => {
    const deps = createFakeDeps();
    await write(deps);
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('fails, and writes nothing, for an owner id that is not a slug', async () => {
    const deps = createFakeDeps();
    const written = await writeBackground(deps, HOME, { marker: '../x', worker: null }, SESSION, SOME);
    expect(written.ok).toBe(false);
    expect([...deps.files.keys()]).toEqual([]);
  });

  it('replaces a link at the path, and the target of the link stays', async () => {
    const home = await mkdtemp(join(tmpdir(), 'factory-background-'));
    try {
      const { backgroundDir } = layoutOf(home);
      const file = join(backgroundDir, `${NODE_ID}.json`);
      const target = join(home, 'target');
      await mkdir(backgroundDir, { recursive: true });
      await writeFile(target, fileText());
      await symlink(target, file);
      const deps = createNodeDeps();
      expect((await readBackground(deps, home, NODE_ID, SESSION)).counts).toEqual(UNKNOWN);
      const written = await writeBackground(deps, home, { marker: NODE_ID, worker: null }, SESSION, NONE);
      expect(written.ok).toBe(true);
      expect(await readFile(target, 'utf8')).toBe(fileText());
      expect((await readBackground(deps, home, NODE_ID, SESSION)).counts).toEqual(NONE);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('the background folder that is not a folder', () => {
  /** A real node whose background folder is a link to another folder, which holds a file of the same name. */
  const withLinkedFolder = async (run: (home: string, outside: string) => Promise<void>): Promise<void> => {
    const home = await mkdtemp(join(tmpdir(), 'factory-background-'));
    try {
      const { backgroundDir } = layoutOf(home);
      const elsewhere = join(home, 'elsewhere');
      const outside = join(elsewhere, `${NODE_ID}.json`);
      await mkdir(elsewhere);
      await mkdir(dirname(backgroundDir), { recursive: true });
      await writeFile(outside, fileText());
      await symlink(elsewhere, backgroundDir);
      await run(home, outside);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  };

  it('fails a write through a link to a folder, and the file there stays', async () => {
    await withLinkedFolder(async (home, outside) => {
      const written = await writeBackground(createNodeDeps(), home, { marker: NODE_ID, worker: null }, SESSION, NONE);
      expect(written).toMatchObject({
        ok: false,
        error: { message: `cannot record the background counts: ${layoutOf(home).backgroundDir} is not a folder` },
      });
      expect(await readFile(outside, 'utf8')).toBe(fileText());
    });
  });

  it('removes nothing through a link to a folder, with no fault', async () => {
    await withLinkedFolder(async (home, outside) => {
      expect(await removeBackground(createNodeDeps(), home, NODE_ID)).toEqual({ ok: true, value: undefined });
      expect(await readFile(outside, 'utf8')).toBe(fileText());
    });
  });

  it('removes nothing when a file is at the folder path, with no fault', async () => {
    const home = await mkdtemp(join(tmpdir(), 'factory-background-'));
    try {
      const { backgroundDir } = layoutOf(home);
      await mkdir(dirname(backgroundDir), { recursive: true });
      await writeFile(backgroundDir, 'a file');
      expect(await removeBackground(createNodeDeps(), home, NODE_ID)).toEqual({ ok: true, value: undefined });
      expect(await readFile(backgroundDir, 'utf8')).toBe('a file');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('readBackground', () => {
  const reading = async (text: string, options: FakeOptions = {}): Promise<BackgroundCounts> => {
    const deps = worker(options);
    deps.seed(FILE, text);
    return read(deps);
  };

  it('gives the counts of a file of this session', async () => {
    expect(await reading(fileText())).toEqual(SOME);
  });

  it('gives the time of the write of a file of this session', async () => {
    const deps = worker();
    deps.seed(FILE, fileText());
    expect(await readBackground(deps, HOME, 'alpha', SESSION)).toEqual({ counts: SOME, writtenAt: '2030-01-02T03:04:05.678Z' });
  });

  it.each([
    ['another session id', fileText({ session_id: OTHER })],
    ['a damaged file', '{'],
  ])('gives no time of a write for %s', async (_name, text) => {
    const deps = worker();
    deps.seed(FILE, text);
    expect((await readBackground(deps, HOME, 'alpha', SESSION)).writtenAt).toBeNull();
  });

  it('gives not known with no file', async () => {
    expect(await read(worker())).toEqual(UNKNOWN);
  });

  it.each([
    ['a file over 4,096 bytes', `${fileText().trimEnd()}${' '.repeat(4_096)}\n`],
    ['an unknown key', fileText({ extra: 1 })],
    ['an unknown kind', fileText({ counts: { ...SOME, extra: 1 } })],
    ['a kind that is missing', fileText({ counts: { command: 1 } })],
    ['a count over 999', fileText({ counts: { ...SOME, command: 1_000 } })],
    ['a count below 0', fileText({ counts: { ...SOME, command: -1 } })],
    ['another schema', fileText({ schema: 'factory.background/v2' })],
    ['another session id', fileText({ session_id: OTHER })],
    ['a text that is not JSON', '{'],
  ])('gives not known for %s', async (_name, text) => {
    expect(await reading(text)).toEqual(UNKNOWN);
  });

  it('gives not known for a link', async () => {
    expect(await reading(fileText(), { links: { [FILE]: '/elsewhere' } })).toEqual(UNKNOWN);
  });
});

describe('removeBackground', () => {
  it('removes the file, and no file is no fault', async () => {
    const deps = worker();
    deps.seed(FILE, fileText());
    expect(await removeBackground(deps, HOME, 'alpha')).toEqual({ ok: true, value: undefined });
    expect(deps.files.has(FILE)).toBe(false);
    expect(await removeBackground(deps, HOME, 'alpha')).toEqual({ ok: true, value: undefined });
  });
});
