import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { sha256Hex } from '../../src/blocks/managed.js';
import { ensureSessionSettings } from '../../src/state/session-settings.js';
import { failure, type CliResult } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { files, schemaIds, workerRecord } from '../../src/names.js';
import { pruneKeptTexts } from '../../src/state/kept-texts.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { ok } from '../../src/core/result.js';
import {
  listWorkerRecords,
  readCheckedFile,
  readWorkerFile,
  readWorkerRecord,
  removeWorkerRecord,
  requireRecord,
  setWorkerSettings,
  workerSettingsBackupsOf,
  workerFolderOf,
  workerProjectOf,
  writeWorkerRecord,
  type CopyWorkerRecord,
  type NewWorker,
  type WorkerList,
  type WorkerRead,
} from '../../src/workers/registry.js';
import { createFakeDeps, withFsWatch, type FakeDeps, type FakeOptions } from '../helpers/fake-deps.js';

const HOME = '/h/node';
const WORKERS = '/h/node/.factory/workers';
const T0 = '2030-01-02T03:04:05.678Z';

const worker = (change: Partial<Omit<CopyWorkerRecord, 'createdAt'>> = {}): Omit<CopyWorkerRecord, 'createdAt'> => ({
  id: 'web-search',
  project: 'web',
  workCopy: '/h/node/work-copies/web/web-search',
  branch: 'worker/web-search',
  ...change,
});

/**
 * The record as the file holds it. The keys are written out here, so a test pins the format that a reader of the file sees. The
 * work copy and the branch are the ones that `worker new` derives from the project and the id, unless the fields change them.
 */
const fileOf = (fields: Record<string, unknown> = {}): Record<string, unknown> => {
  const id = typeof fields['id'] === 'string' ? fields['id'] : 'web-search';
  const project = typeof fields['project'] === 'string' ? fields['project'] : 'web';
  return {
    schema: schemaIds.workerRecord,
    id,
    project,
    work_copy: `${HOME}/work-copies/${project}/${id}`,
    branch: `worker/${id}`,
    created_at: T0,
    ...fields,
  };
};

const recordPath = (id: string): string => `${WORKERS}/${id}/worker.json`;

const seedRecord = (deps: FakeDeps, id = 'web-search', fields: Record<string, unknown> = {}): void =>
  deps.seed(recordPath(id), `${JSON.stringify(fileOf({ id, ...fields }))}\n`);

const make = (options: FakeOptions = {}): FakeDeps => createFakeDeps(options);

const errorOf = <T>(result: CliResult<T>): { kind: string; message: string } => {
  if (result.ok) throw new Error('the call should have failed');
  return result.error;
};

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`the call failed: ${result.error.message}`);
  return result.value;
};

const readOf = async (deps: Deps, id = 'web-search'): Promise<WorkerRead> => valueOf(await readWorkerRecord(deps, HOME, id));

const listOf = async (deps: Deps): Promise<WorkerList> => valueOf(await listWorkerRecords(deps, HOME));

const stored = (deps: FakeDeps, id = 'web-search'): unknown => JSON.parse(deps.files.get(recordPath(id)) ?? 'null');

const snapshot = (deps: FakeDeps): string => JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',');

describe('the paths of a worker', () => {
  it('puts the record, the session pointer, the hold word, the stop mark, the notes and the inbox in a folder named by the id, below the workers folder of the state folder', () => {
    expect(layoutOf(HOME).workersDir).toBe(WORKERS);
    expect(workerPathsOf(HOME, 'web-search')).toEqual({
      dir: `${WORKERS}/web-search`,
      recordFile: `${WORKERS}/web-search/worker.json`,
      lastSessionFile: `${WORKERS}/web-search/last-session`,
      holdFile: `${WORKERS}/web-search/hold-word`,
      stoppedFile: `${WORKERS}/web-search/stopped`,
      notesFile: `${WORKERS}/web-search/notes.md`,
      inboxDir: `${WORKERS}/web-search/inbox`,
    });
  });

  it('names the record file in names.ts', () => {
    expect(files.workerRecord).toBe('worker.json');
  });
});

describe('the folder and project of a worker', () => {
  it('returns the folder stored in the record', () => {
    const record = { ...worker(), createdAt: T0 };
    expect(workerFolderOf(record)).toBe('/h/node/work-copies/web/web-search');
  });

  it('returns the project stored in the record', () => {
    expect(workerProjectOf({ ...worker(), createdAt: T0 })).toBe('web');
  });
});

describe('folder worker records', () => {
  const id = 'with-folder';
  const folder = '/owner/work';
  const settingsBackup = '2030-01-02T03-04-05-678Z-claude-settings-worker-with-folder.json';
  const file = { schema: schemaIds.workerRecord, id, folder, created_at: T0 };
  const sha256 = 'a'.repeat(64);
  const written = { settings_sha256: sha256, settings_idle: false };

  it.each([
    [{}, {}],
    [{ settings: { before: { backup: settingsBackup }, sha256, idle: false } }, { settings_backup: settingsBackup, ...written }],
    [{ settings: { before: { made: 'folder' as const }, sha256, idle: false } }, { settings_made: 'folder', ...written }],
  ])('writes and reads a folder record beside an unchanged copy record (%j)', async (facts, stored) => {
    const deps = make();
    expect((await writeWorkerRecord(deps, HOME, worker())).ok).toBe(true);
    const folderWorker = { id, folder, ...facts };
    const result = await writeWorkerRecord(deps, HOME, folderWorker);
    expect(result).toEqual({ ok: true, value: { ...folderWorker, createdAt: T0 } });
    const { workers } = await listOf(deps);
    expect(workers.map((record) => [record.id, workerFolderOf(record), workerProjectOf(record)])).toEqual([
      ['web-search', '/h/node/work-copies/web/web-search', 'web'], [id, folder, null],
    ]);
    expect(await readOf(deps, id)).toEqual({ state: 'valid', record: { ...folderWorker, createdAt: T0 } });
    expect(deps.files.get(recordPath(id))).toBe(`${JSON.stringify({ ...file, ...stored })}\n`);
    expect(deps.files.get(recordPath('web-search'))).toBe(`${JSON.stringify(fileOf())}\n`);
  });

  it.each([
    { project: 'web' },
    { work_copy: '/h/node/work-copies/web/with-folder' },
    { branch: 'worker/with-folder' },
    { settings_backup: `elsewhere/${settingsBackup}`, ...written },
    { settings_backup: settingsBackup.replace('with-folder', 'another'), ...written },
    { settings_backup: settingsBackup, settings_made: 'file', ...written },
    { settings_backup: settingsBackup },
    { settings_made: 'file', settings_sha256: sha256 },
    { settings_made: 'all', ...written },
    { settings_made: 'file', settings_sha256: 'short', settings_idle: false },
    written,
  ])('refuses a folder record with %j and lists the other worker', async (change) => {
    const deps = make();
    seedRecord(deps);
    deps.seed(recordPath(id), JSON.stringify({ ...file, ...change }));
    expect(await readOf(deps, id)).toMatchObject({ state: 'invalid' });
    expect((await listOf(deps)).workers.map((record) => record.id)).toEqual(['web-search']);
  });

  it('does not accept a mixed worker type in the writer', () => {
    expectTypeOf<{ id: string; project: string; workCopy: string; branch: string; folder: string }>().not.toExtend<NewWorker>();
  });
});

describe('writeWorkerRecord', () => {
  it('writes the record of one worker to its own file, with the time of the clock, and returns it', async () => {
    const deps = make();
    const result = valueOf(await writeWorkerRecord(deps, HOME, worker()));
    expect(result).toEqual({
      id: 'web-search',
      project: 'web',
      workCopy: '/h/node/work-copies/web/web-search',
      branch: 'worker/web-search',
      createdAt: T0,
    });
    expect(stored(deps)).toEqual(fileOf());
  });

  it('holds exactly the six keys of the format, and no process id', async () => {
    const deps = make();
    await writeWorkerRecord(deps, HOME, worker());
    expect(Object.keys(stored(deps) as Record<string, unknown>).sort()).toEqual(
      ['branch', 'created_at', 'id', 'project', 'schema', 'work_copy'].sort(),
    );
  });

  it('writes one file for each of two workers, and neither file holds the other worker', async () => {
    const deps = make();
    await writeWorkerRecord(deps, HOME, worker());
    await writeWorkerRecord(deps, HOME, worker({ id: 'api-fix', project: 'api', workCopy: '/h/node/work-copies/api/api-fix', branch: 'worker/api-fix' }));
    expect([...deps.files.keys()].filter((path) => path.endsWith('/worker.json')).sort()).toEqual([
      recordPath('api-fix'),
      recordPath('web-search'),
    ]);
    expect(stored(deps, 'web-search')).toMatchObject({ id: 'web-search', project: 'web' });
    expect(stored(deps, 'api-fix')).toMatchObject({ id: 'api-fix', project: 'api' });
  });

  it('makes the folder of the worker and its inbox folder, and sets the private modes', async () => {
    const deps = make();
    await writeWorkerRecord(deps, HOME, worker());
    expect(deps.dirs.has(`${WORKERS}/web-search/inbox`)).toBe(true);
    expect(deps.modes.get(`${WORKERS}/web-search`)).toBe(workerRecord.folderMode);
    expect(deps.modes.get(recordPath('web-search'))).toBe(workerRecord.fileMode);
  });

  it('fails for a second write with the same id, and keeps the first record as it was', async () => {
    const deps = make();
    await writeWorkerRecord(deps, HOME, worker());
    const before = snapshot(deps);
    const second = await writeWorkerRecord(deps, HOME, worker({ project: 'api', branch: 'factory/other' }));
    expect(errorOf(second).kind).toBe('failure');
    expect(errorOf(second).message).toContain('web-search');
    expect(snapshot(deps)).toBe(before);
  });

  it('fails for an id that has a record already, also when the record is not valid', async () => {
    const deps = make();
    deps.seed(recordPath('web-search'), 'not json');
    expect(errorOf(await writeWorkerRecord(deps, HOME, worker())).kind).toBe('failure');
    expect(deps.files.get(recordPath('web-search'))).toBe('not json');
  });

  it.each([
    ['an id that is not a slug', { id: 'Web Search' }],
    ['an id that is a path', { id: '../web' }],
    ['an empty id', { id: '' }],
    ['an id that starts with a dash', { id: '-x' }],
    ['a project that is not a slug', { project: 'Web' }],
    ['a work copy that is not an absolute path', { workCopy: 'work-copies/web/web-search' }],
    ['an empty work copy', { workCopy: '' }],
    ['a branch that starts with a dash', { branch: '--delete' }],
    ['a branch with a space', { branch: 'a b' }],
    ['an empty branch', { branch: '' }],
  ])('refuses %s, and writes and makes nothing', async (_name, change) => {
    const deps = make();
    const before = snapshot(deps);
    expect(errorOf(await writeWorkerRecord(deps, HOME, worker(change))).kind).toBe('failure');
    expect(snapshot(deps)).toBe(before);
  });

  it('never writes a field that the format does not have, such as a process id', async () => {
    const deps = make();
    const withPid = { ...worker(), pid: 1234 } as unknown as NewWorker;
    await writeWorkerRecord(deps, HOME, withPid);
    expect(stored(deps)).toEqual(fileOf());
  });

  it('does not repeat a refused value in the error', async () => {
    const deps = make();
    const result = await writeWorkerRecord(deps, HOME, worker({ branch: '--secret-branch-value' }));
    expect(errorOf(result).message).not.toContain('secret-branch-value');
  });

  it('fails when the workers folder is a file', async () => {
    const deps = make();
    deps.seed(WORKERS, 'x');
    expect(errorOf(await writeWorkerRecord(deps, HOME, worker())).kind).toBe('failure');
  });

  it('passes the failure of the exclusive write on, and returns no record', async () => {
    const deps = make();
    const broken: Deps = { ...deps, fs: { ...deps.fs, writeTextExclusive: async () => failure('disk full') } };
    expect(errorOf(await writeWorkerRecord(broken, HOME, worker())).message).toContain('disk full');
  });

  it('flushes the record, the folder of the worker and the workers folder', async () => {
    const deps = make();
    await writeWorkerRecord(deps, HOME, worker());
    expect(deps.syncedWrites).toEqual([recordPath('web-search')]);
    expect(deps.syncedFolders).toEqual([`${WORKERS}/web-search`, WORKERS]);
  });

  it('flushes the folders after the record and the inbox folder are there', async () => {
    const deps = make();
    const found: boolean[] = [];
    const watched: Deps = {
      ...deps,
      fs: {
        ...deps.fs,
        syncDirectory: async (path) => {
          found.push(deps.files.has(recordPath('web-search')) && deps.dirs.has(`${WORKERS}/web-search/inbox`));
          return deps.fs.syncDirectory(path);
        },
      },
    };
    await writeWorkerRecord(watched, HOME, worker());
    expect(found).toEqual([true, true]);
  });

  it.each([
    ['the folder of the worker', `${WORKERS}/web-search`],
    ['the workers folder', WORKERS],
  ])('fails when the flush of %s fails, and keeps the record', async (_name, folder) => {
    const deps = make();
    const broken: Deps = {
      ...deps,
      fs: { ...deps.fs, syncDirectory: async (path) => (path === folder ? failure('cannot sync') : ok(undefined)) },
    };
    expect(errorOf(await writeWorkerRecord(broken, HOME, worker())).message).toContain('cannot sync');
    expect(deps.files.has(recordPath('web-search'))).toBe(true);
  });

  it('writes with the exclusive call, and never with an overwrite', async () => {
    const deps = make();
    const calls: string[] = [];
    await writeWorkerRecord(
      withFsWatch(deps, (method) => calls.push(method)),
      HOME,
      worker(),
    );
    expect(calls).toContain('writeTextExclusive');
    expect(calls.filter((method) => ['writeText', 'writeTextAtomic', 'rename', 'remove'].includes(method))).toEqual([]);
  });
});

describe('readWorkerRecord', () => {
  it('reads a valid record', async () => {
    const deps = make();
    seedRecord(deps);
    expect(await readOf(deps)).toEqual({
      state: 'valid',
      record: { id: 'web-search', project: 'web', workCopy: '/h/node/work-copies/web/web-search', branch: 'worker/web-search', createdAt: T0 },
    });
  });

  it('reads back the record that the write made', async () => {
    const deps = make();
    const written = valueOf(await writeWorkerRecord(deps, HOME, worker()));
    expect(await readOf(deps)).toEqual({ state: 'valid', record: written });
  });

  it('gives absent when there is no workers folder, no folder of the worker, or no record file', async () => {
    const deps = make();
    expect(await readOf(deps)).toEqual({ state: 'absent' });
    deps.seedDir(WORKERS);
    expect(await readOf(deps)).toEqual({ state: 'absent' });
    deps.seedDir(`${WORKERS}/web-search`);
    expect(await readOf(deps)).toEqual({ state: 'absent' });
  });

  it.each([
    ['an id that is not a slug', '../web'],
    ['an id with upper case letters', 'Web'],
    ['an empty id', ''],
  ])('gives invalid for %s, and touches no path', async (_name, id) => {
    const deps = make();
    const touched: string[] = [];
    const result = valueOf(await readWorkerRecord(withFsWatch(deps, (_method, path) => touched.push(path)), HOME, id));
    expect(result).toMatchObject({ state: 'invalid' });
    expect(touched).toEqual([]);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['a JSON text that is not an object', '[1,2]'],
    ['an empty file', ''],
  ])('gives invalid for %s', async (_name, text) => {
    const deps = make();
    deps.seed(recordPath('web-search'), text);
    expect(await readOf(deps)).toMatchObject({ state: 'invalid' });
  });

  it.each([
    ['a key that the format does not have', { pid: 1234 }],
    ['another schema id', { schema: 'factory.worker/v2' }],
    ['no schema id', { schema: undefined }],
    ['an id that is not a slug', { id: 'Web' }],
    ['an id that differs from the folder name', { id: 'api-fix' }],
    ['a project that is not a slug', { project: 'Web' }],
    ['a work copy that is not absolute', { work_copy: 'a/b' }],
    ['a branch that starts with a dash', { branch: '-x' }],
    ['a time that is not ISO', { created_at: 'yesterday' }],
    ['no time', { created_at: undefined }],
    ['a number for the project', { project: 5 }],
  ])('gives invalid for %s', async (_name, fields) => {
    const deps = make();
    seedRecord(deps, 'web-search', fields);
    expect(await readOf(deps)).toMatchObject({ state: 'invalid' });
  });

  it('never holds the content of the file in the reason', async () => {
    const deps = make();
    seedRecord(deps, 'web-search', { branch: '--secret-branch-value', note: 'secret-extra-value' });
    const read = await readOf(deps);
    expect(read).toMatchObject({ state: 'invalid' });
    expect(JSON.stringify(read)).not.toContain('secret');
  });

  describe('the work copy and the branch of a record', () => {
    const EXPECTED_COPY = `${HOME}/work-copies/web/web-search`;

    it.each([
      ['the factory folder', { work_copy: HOME }],
      ['a folder of another project', { work_copy: `${HOME}/work-copies/api/web-search` }],
      ['the same place in another factory folder', { work_copy: '/other/node/work-copies/web/web-search' }],
      ['another branch', { branch: 'main' }],
    ])('come from the project and the id, also when the file holds %s', async (_name, change) => {
      const deps = make();
      seedRecord(deps, 'web-search', change);
      expect(await readOf(deps)).toMatchObject({ state: 'valid', record: { workCopy: EXPECTED_COPY, branch: 'worker/web-search' } });
    });

    it('follow the factory folder that the caller names', async () => {
      const deps = make();
      deps.seed('/h/other/.factory/workers/web-search/worker.json', `${JSON.stringify(fileOf())}\n`);
      expect(valueOf(await readWorkerRecord(deps, '/h/other', 'web-search')))
        .toMatchObject({ state: 'valid', record: { workCopy: '/h/other/work-copies/web/web-search' } });
    });
  });

  it('gives invalid when the record path is a folder', async () => {
    const deps = make();
    deps.seedDir(recordPath('web-search'));
    expect(await readOf(deps)).toMatchObject({ state: 'invalid' });
  });

  it('gives invalid for a file of more bytes than the cap, and reads none of it', async () => {
    const deps = make();
    deps.seed(recordPath('web-search'), 'x'.repeat(workerRecord.maxBytes + 1));
    const reads: string[] = [];
    const watched = withFsWatch(deps, (method, path) => {
      if (method.startsWith('read')) reads.push(path);
    });
    expect(valueOf(await readWorkerRecord(watched, HOME, 'web-search'))).toMatchObject({ state: 'invalid' });
    expect(reads).toEqual([]);
  });

  it('reads a file of exactly the cap', async () => {
    const deps = make();
    const base = `${JSON.stringify(fileOf())}\n`;
    const padded = base + ' '.repeat(workerRecord.maxBytes - Buffer.byteLength(base, 'utf8'));
    deps.seed(recordPath('web-search'), padded);
    expect(await readOf(deps)).toMatchObject({ state: 'valid' });
  });

  it('fails with the fault of the file system', async () => {
    const deps = make();
    seedRecord(deps);
    const broken: Deps = { ...deps, fs: { ...deps.fs, readTextLimited: async () => failure('EIO') } };
    expect(errorOf(await readWorkerRecord(broken, HOME, 'web-search')).message).toContain('EIO');
  });

  it('changes nothing', async () => {
    const deps = make();
    seedRecord(deps);
    const before = snapshot(deps);
    await readOf(deps);
    expect(snapshot(deps)).toBe(before);
  });
});

describe('requireRecord: the command in the remedy', () => {
  const AGAIN = 'factory worker mark';

  const hintOf = <T>(result: CliResult<T>): string => {
    if (result.ok) throw new Error('the call should have failed');
    return result.error.hint ?? '';
  };

  it('puts the tail after the id in the remedy of a worker with no record', async () => {
    const hint = hintOf(await requireRecord(make(), HOME, 'web-search', AGAIN, 'parked'));
    expect(hint).toContain('Then run "factory worker mark ID parked" with the id of one of them.');
  });

  it('puts the tail after the id in the remedy of a record that is not valid', async () => {
    const deps = make();
    deps.seed(recordPath('web-search'), 'not a record');
    const hint = hintOf(await requireRecord(deps, HOME, 'web-search', AGAIN, 'parked'));
    expect(hint).toContain('Then run "factory worker mark ID parked" with the id of one of them.');
  });

  it('keeps the remedy with the id only when it has no tail', async () => {
    expect(hintOf(await requireRecord(make(), HOME, 'web-search', AGAIN))).toContain('Then run "factory worker mark ID" with the id of one of them.');
  });
});

describe('removeWorkerRecord (the free of a worker)', () => {
  it('removes the record, pointer, hold word and empty folders, but keeps other workers', async () => {
    const deps = make();
    seedRecord(deps, 'web-search');
    seedRecord(deps, 'api-fix', { project: 'api' });
    deps.seed(`${WORKERS}/web-search/last-session`, 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc\n');
    deps.seed(`${WORKERS}/web-search/hold-word`, 'parked\n');
    deps.seedDir(`${WORKERS}/web-search/inbox`);
    const removed = await removeWorkerRecord(deps, HOME, 'web-search');
    expect(removed.ok).toBe(true);
    expect([...deps.files.keys()].filter((path) => path.startsWith(`${WORKERS}/web-search`))).toEqual([]);
    expect(deps.dirs.has(`${WORKERS}/web-search`)).toBe(false);
    expect(deps.files.has(recordPath('api-fix'))).toBe(true);
  });

  it('keeps work not moved by the caller and the folder does not reserve the id', async () => {
    const deps = make();
    seedRecord(deps, 'web-search');
    const folder = `${WORKERS}/web-search`;
    deps.seed(`${folder}/inbox/0001.md`, 'hello\n');
    deps.seed(`${folder}/extra.txt`, 'other work\n');
    expect((await removeWorkerRecord(deps, HOME, 'web-search')).ok).toBe(true);
    expect(deps.files.get(`${folder}/inbox/0001.md`)).toBe('hello\n');
    expect(deps.files.get(`${folder}/extra.txt`)).toBe('other work\n');
    expect(await listOf(deps)).toEqual({ workers: [], invalid: [{ name: 'web-search', reason: 'the folder has no worker.json' }] });
    expect((await writeWorkerRecord(deps, HOME, worker())).ok).toBe(true);
    expect((await listOf(deps)).workers.map(({ id }) => id)).toEqual(['web-search']);
    expect(deps.files.get(`${folder}/extra.txt`)).toBe('other work\n');
  });

  it('is done already for a folder that is not there', async () => {
    const deps = make();
    deps.seedDir(WORKERS);
    expect((await removeWorkerRecord(deps, HOME, 'web-search')).ok).toBe(true);
  });

  it.each(['../node', '..', '.', '', 'web-search/inbox', '/w'])('removes nothing for the id %j, which is not a slug, and touches no path', async (id) => {
    const deps = make();
    seedRecord(deps, 'web-search');
    const files = new Map(deps.files);
    const seen: string[] = [];
    const result = await removeWorkerRecord(withFsWatch(deps, (_method, path) => seen.push(path)), HOME, id);
    expect(errorOf(result).kind).toBe('failure');
    expect(seen).toEqual([]);
    expect(new Map(deps.files)).toEqual(files);
  });
});

describe('readCheckedFile: the reason of a file that is not valid', () => {
  const FOLDER = '/h/node/.factory/resume';
  const FILE = `${FOLDER}/demo.md`;
  const folders = [{ path: FOLDER, what: 'the resume folder' }];
  const file = { path: FILE, what: 'the resume file' };
  const MAX = 10;

  const readOfDeps = async (deps: Deps) => valueOf(await readCheckedFile(deps, folders, file, MAX));

  /** The deps with `stat` of one path answered by the test: for a kind that the fake file system has no way to make. */
  const withKind = (deps: FakeDeps, path: string, kind: 'other'): Deps => ({
    ...deps,
    fs: { ...deps.fs, stat: async (asked: string) => (asked === path ? ok(kind) : deps.fs.stat(asked)) },
  });

  it('gives the text of a regular file inside the limit', async () => {
    const deps = make();
    deps.seed(FILE, 'resume');
    expect(await readOfDeps(deps)).toEqual({ state: 'text', text: 'resume' });
  });

  it('gives absent for a file that does not exist and for a folder that does not exist', async () => {
    const noFile = make();
    noFile.seedDir(FOLDER);
    expect(await readOfDeps(noFile)).toEqual({ state: 'absent' });
    expect(await readOfDeps(make())).toEqual({ state: 'absent' });
  });

  it('gives the reason for a file that is a folder', async () => {
    const deps = make();
    deps.seedDir(FILE);
    expect(await readOfDeps(deps)).toMatchObject({ state: 'invalid', reason: 'the resume file is not a file' });
  });

  it('gives the reason for a folder of the chain that is a file', async () => {
    const deps = make();
    deps.seed(FOLDER, 'not a folder');
    expect(await readOfDeps(deps)).toMatchObject({ state: 'invalid', reason: 'the resume folder is not a folder' });
  });

  it('gives the reason for a file that is neither a regular file nor a folder (a FIFO or a device)', async () => {
    const deps = make();
    deps.seedDir(FOLDER);
    expect(await readOfDeps(withKind(deps, FILE, 'other'))).toMatchObject({ state: 'invalid', reason: 'the resume file is not a file' });
  });

  it('gives the reason for a file above the limit, and reads none of its text', async () => {
    const deps = make();
    deps.seed(FILE, 'x'.repeat(MAX + 1));
    const read = await readOfDeps(deps);
    expect(read).toMatchObject({ state: 'invalid', reason: `larger than ${MAX} bytes` });
    expect(read).not.toHaveProperty('text');
  });

  it('a file of exactly the limit is valid', async () => {
    const deps = make();
    deps.seed(FILE, 'x'.repeat(MAX));
    expect(await readOfDeps(deps)).toMatchObject({ state: 'text' });
  });

  it('reads a file that is not UTF-8 as a failure that names the file, when the read is strict', async () => {
    const deps = make();
    deps.seed(FILE, 'a�b');
    deps.invalidUtf8.add(FILE);
    const result = await readCheckedFile(deps, folders, file, MAX, 'fatal');
    const error = errorOf(result);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain(FILE);
  });

  it('reads a file that is not UTF-8 with the lenient decode, when the read names no decode', async () => {
    const deps = make();
    deps.seed(FILE, 'a�b');
    deps.invalidUtf8.add(FILE);
    expect(await readOfDeps(deps)).toEqual({ state: 'text', text: 'a�b' });
  });

  it('gives the text of a valid file when the read is strict', async () => {
    const deps = make();
    deps.seed(FILE, 'resume');
    expect(valueOf(await readCheckedFile(deps, folders, file, MAX, 'fatal'))).toEqual({ state: 'text', text: 'resume' });
  });

  it('the read of a worker file with an id that is not a slug keeps its reason and has no cause', async () => {
    const read = valueOf(
      await readWorkerFile(make(), HOME, '../escape', { of: 'recordFile', what: 'the record', maxBytes: MAX }),
    );
    expect(read).toEqual({ state: 'invalid', reason: 'the worker id is not a slug' });
  });
});

describe('listWorkerRecords', () => {
  it('gives an empty list when there is no workers folder, and when it is empty', async () => {
    const deps = make();
    expect(await listOf(deps)).toEqual({ workers: [], invalid: [] });
    deps.seedDir(WORKERS);
    expect(await listOf(deps)).toEqual({ workers: [], invalid: [] });
  });

  it('lists every valid record in the order of the ids', async () => {
    const deps = make();
    seedRecord(deps, 'web-search', { project: 'web' });
    seedRecord(deps, 'api-fix', { project: 'api' });
    seedRecord(deps, 'docs', { project: 'docs' });
    const list = await listOf(deps);
    expect(list.workers.map((entry) => entry.id)).toEqual(['api-fix', 'docs', 'web-search']);
    expect(list.invalid).toEqual([]);
  });

  it('lists the two records that two writes made', async () => {
    const deps = make();
    await writeWorkerRecord(deps, HOME, worker());
    await writeWorkerRecord(deps, HOME, worker({ id: 'api-fix', project: 'api', workCopy: '/h/node/work-copies/api/api-fix', branch: 'worker/api-fix' }));
    expect((await listOf(deps)).workers.map((entry) => entry.id)).toEqual(['api-fix', 'web-search']);
  });

  it('names an invalid record, and still lists the valid ones', async () => {
    const deps = make();
    seedRecord(deps, 'api-fix');
    deps.seed(recordPath('broken'), '{"secret":"secret-file-content"');
    seedRecord(deps, 'docs');
    seedRecord(deps, 'mismatch', { id: 'docs' });
    const list = await listOf(deps);
    expect(list.workers.map((entry) => entry.id)).toEqual(['api-fix', 'docs']);
    expect(list.invalid.map((entry) => entry.name)).toEqual(['broken', 'mismatch']);
    expect(list.invalid.every((entry) => entry.reason !== '')).toBe(true);
    expect(JSON.stringify(list.invalid)).not.toContain('secret');
  });

  it('names a folder that has no record file', async () => {
    const deps = make();
    seedRecord(deps, 'api-fix');
    deps.seedDir(`${WORKERS}/half-made/inbox`);
    const list = await listOf(deps);
    expect(list.workers.map((entry) => entry.id)).toEqual(['api-fix']);
    expect(list.invalid).toEqual([{ name: 'half-made', reason: `the folder has no ${files.workerRecord}` }]);
  });

  it('names an entry that is a file, a linked folder with no record and an entry that is not a slug', async () => {
    const deps = make({ links: { [`${WORKERS}/linked`]: '/elsewhere' } });
    seedRecord(deps, 'api-fix');
    deps.seed(`${WORKERS}/notes`, 'x');
    deps.seedDir(`${WORKERS}/linked`);
    deps.seedDir(`${WORKERS}/Bad Name`);
    const list = await listOf(deps);
    expect(list.workers.map((entry) => entry.id)).toEqual(['api-fix']);
    expect(list.invalid.map((entry) => entry.name).sort()).toEqual([JSON.stringify('Bad Name'), 'linked', 'notes']);
  });

  it('shows a name with a control character as an escaped text', async () => {
    const deps = make();
    deps.seedDir(`${WORKERS}/a\u001b[2Jb`);
    const names = (await listOf(deps)).invalid.map((entry) => entry.name);
    expect(names).toEqual([JSON.stringify('a\u001b[2Jb')]);
    expect(names.join('')).not.toContain('\u001b');
  });

  it('keeps the valid records when the read of one record meets a fault of the file system', async () => {
    const deps = make();
    seedRecord(deps, 'api-fix');
    seedRecord(deps, 'docs');
    const broken: Deps = {
      ...deps,
      fs: { ...deps.fs, readTextLimited: async (path, max) => (path === recordPath('api-fix') ? failure('EIO') : deps.fs.readTextLimited(path, max)) },
    };
    const list = valueOf(await listWorkerRecords(broken, HOME));
    expect(list.workers.map((entry) => entry.id)).toEqual(['docs']);
    expect(list.invalid.map((entry) => entry.name)).toEqual(['api-fix']);
  });

  it('fails when the workers folder is a file', async () => {
    const deps = make();
    deps.seed(WORKERS, 'x');
    expect(errorOf(await listWorkerRecords(deps, HOME)).kind).toBe('failure');
  });

  it('fails with the fault of the file system when the folder cannot be listed', async () => {
    const deps = make();
    deps.seedDir(WORKERS);
    const broken: Deps = { ...deps, fs: { ...deps.fs, list: async () => failure('EACCES') } };
    expect(errorOf(await listWorkerRecords(broken, HOME)).message).toContain('EACCES');
  });

  it('fails, and does not cut the list short, when the folder holds more entries than the bound', async () => {
    const deps = make();
    for (let index = 0; index <= workerRecord.maxEntries; index += 1) deps.seedDir(`${WORKERS}/w${index}`);
    expect(errorOf(await listWorkerRecords(deps, HOME)).kind).toBe('failure');
  });

  it('lists a folder with exactly the bound of entries', async () => {
    const deps = make();
    for (let index = 0; index < workerRecord.maxEntries; index += 1) deps.seedDir(`${WORKERS}/w${index}`);
    const list = await listOf(deps);
    expect(list.invalid).toHaveLength(workerRecord.maxEntries);
  });

  it('changes nothing', async () => {
    const deps = make();
    seedRecord(deps);
    deps.seed(recordPath('broken'), 'x');
    const before = snapshot(deps);
    await listOf(deps);
    expect(snapshot(deps)).toBe(before);
  });
});

describe('the settings backup that a worker record names', () => {
  it('keeps the old owner values and a permission added during the backup', async () => {
    const deps = make({ env: { HOME: '/owner' } });
    const folder = '/owner/app';
    const file = join(folder, '.claude', 'settings.local.json');
    const backupFolder = layoutOf(HOME).backupsDir;
    const prior = { statusLine: { type: 'command', command: 'my-line' } };
    const newest = { ...prior, permissions: { allow: ['Read'] } };
    deps.seed(file, JSON.stringify(prior));
    const record = valueOf(await writeWorkerRecord(deps, HOME, { id: 'alpha', folder }));
    if (record.folder === undefined) throw new Error('expected a folder worker');
    const watched = withFsWatch(deps, (method, path) => {
      if (method === 'writeTextExclusive' && path.startsWith(`${backupFolder}/`)) deps.seed(file, JSON.stringify(newest));
    });

    const outcome = valueOf(await ensureSessionSettings(watched, {
      home: HOME, folder, workerId: record.id, folderRecord: record, command: 'start', idleCompaction: true,
    }, false));

    const text = deps.files.get(file) ?? '';
    expect(JSON.parse(text)).toMatchObject({ permissions: newest.permissions, idleCompaction: true });
    const current = valueOf(await requireRecord(deps, HOME, record.id, 'start'));
    const facts = current.settings;
    expect(facts).toMatchObject({ before: { backup: expect.any(String) }, sha256: sha256Hex(text), idle: true });
    if (facts === undefined || !('backup' in facts.before)) throw new Error('expected a settings backup');
    const backup = join(backupFolder, facts.before.backup);
    expect(deps.files.get(backup)).toBe(JSON.stringify(newest));
    expect(outcome).toMatchObject({ kept: { path: backup, replaced: ['statusLine'] } });
  });

  it('stays when the older backups go, and the older ones that no record names go', async () => {
    const deps = make();
    const names = Array.from({ length: 13 }, (_, day) => `2030-01-${String(day + 1).padStart(2, '0')}T00-00-00-000Z-claude-settings-worker-alpha.json`);
    const pathOf = (name: string): string => `${layoutOf(HOME).backupsDir}/${name}`;
    for (const name of names) deps.seed(pathOf(name), `{"statusLine":"${name}"}`);
    const [named = '', ...others] = names;
    const written = await writeWorkerRecord(deps, HOME, { id: 'alpha', folder: '/owner/app' });
    if (!written.ok || written.value.folder === undefined) throw new Error('the record was not written');
    const facts = { before: { backup: named }, sha256: 'a'.repeat(64), idle: false };
    expect((await setWorkerSettings(deps, HOME, written.value, facts)).ok).toBe(true);
    expect(deps.syncedWrites.at(-1)).toBe(workerPathsOf(HOME, 'alpha').recordFile);
    expect(deps.atomicWrites.at(-1)).toBe(workerPathsOf(HOME, 'alpha').recordFile);

    expect(await pruneKeptTexts(deps, HOME, [], () => workerSettingsBackupsOf(deps, HOME))).toEqual({ removed: others.slice(0, -10), problems: [] });

    const left = names.filter((name) => deps.files.has(pathOf(name)));
    expect(left).toEqual([named, ...others.slice(-10)]);
    expect(deps.files.get(pathOf(named))).toBe(`{"statusLine":"${named}"}`);
  });
});
