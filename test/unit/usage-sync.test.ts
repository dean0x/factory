import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBoard } from '../../src/board/files.js';
import type { CliResult } from '../../src/cli/errors.js';
import type { RunOutput } from '../../src/core/deps.js';
import { localBoardOf } from '../../src/commands/board-open.js';
import { failure } from '../../src/cli/errors.js';
import { commands, files, usageNames } from '../../src/names.js';
import type { CheckedRecord } from '../../src/recipes/entry.js';
import { joinTokens } from '../../src/board/token-join.js';
import { parseUsageAnswer } from '../../src/workers/usage.js';
import { homeTagFileOf, layoutOf } from '../../src/state/layout.js';
import { branchOf, removeWorkerRecord, workCopyOf, writeWorkerRecord } from '../../src/workers/registry.js';
import { keyOf, parseHomeTag, readHomeTag, sourceOf } from '../../src/workers/usage-key.js';
import { buildUsageSync, usageSourceOf } from '../../src/board/usage-source.js';
import { syncUsage } from '../../src/workers/usage-sync.js';
import { itemRecord } from '../helpers/board-node.js';
import { boardRepo, LAYOUT } from '../helpers/board-repo.js';
import { createFakeDeps, exited, missingProgram } from '../helpers/fake-deps.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { currentTokenmeterRun, tokenmeterSyncRun } from '../helpers/tokenmeter-fake.js';

const tag = '0a1b2c3d';
const boardText = (items: readonly unknown[]) => JSON.stringify({ merge: [], items });
const config = sampleConfigWithBoard();
const minute = 60_000;
const label = `factory:${tag}:B-1`;
const finishedWindows = (length: number) => Array.from({ length }, (_, index) => ({
  worker: 'alpha', project: 'web', stage: 'review', start: new Date(Date.UTC(2029, 11, 31, 0, index)).toISOString(),
  end: new Date(Date.UTC(2029, 11, 31, 0, index + 1)).toISOString(),
}));
const deferred = <T>() => {
  let finish: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => { finish = resolve; });
  return { promise, resolve: finish };
};
const must = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const payload = (text: string, now: Date, home: string) =>
  buildUsageSync(must(parseHomeTag(tag)), must(parseBoard(text, 'merge')).items, 'done', home, now);

const lifecycle = async (items: readonly unknown[] = []) => {
  const { deps, textOf, commits } = await boardRepo({ board: boardText(items) });
  const { home } = LAYOUT;
  const board = localBoardOf(deps, home, config, commands.item);
  for (const id of ['alpha', 'beta']) {
    must(await writeWorkerRecord(deps, home, { id, project: 'web', branch: branchOf(id), workCopy: workCopyOf(home, 'web', id) }));
  }
  const stored = () => textOf(files.board) ?? '';
  const read = () => must(payload(stored(), deps.now(), home)).payload;
  return { deps, home, board, read, stored, commits };
};

const meterRoot = join('/', 'apps', 'meter');
const meterBin = join(meterRoot, 'bin');
const meter = join(meterBin, 'tokenmeter.js');
const meterLink = join(meterBin, usageNames.program);
const manifest = (version: string, change: Record<string, unknown> = {}) => JSON.stringify({
  name: '@dean0x/tokenmeter', version, bin: { tokenmeter: 'bin/tokenmeter.js' }, ...change,
});
const dataDir = join('/', 'meter-data');
const fixture = (version: string | null = '0.11.0', run?: () => CliResult<RunOutput> | Promise<CliResult<RunOutput>>) => {
  let committed = '';
  let hasCommittedBoard = true;
  let processStart = exited(0, 'Wed Jan  2 03:04:05 2030\n');
  const deps = createFakeDeps({ os: 'darwin', links: { [meterLink]: meter }, run: (call) => {
    if (call.command === meter) return tokenmeterSyncRun();
    if (call.command === 'ps') return processStart;
    if (call.args.includes('ls-tree')) {
      return hasCommittedBoard
        ? exited(0, `100644 blob ${'a'.repeat(40)} ${Buffer.byteLength(committed)}\t${files.board}\0`)
        : exited(0);
    }
    if (call.args.includes('--git-dir')) return exited(0, '.git\n');
    if (call.args.includes('cat-file')) return exited(0, committed);
    return missingProgram(call.command);
  } });
  if (version !== null) deps.seed(join(meterRoot, 'package.json'), manifest(version));
  deps.seed(meter, '');
  deps.modes.set(meter, 0o755);
  deps.seed(meterLink, '');
  deps.modes.set(meterLink, 0o755);
  deps.seed(homeTagFileOf(layoutOf(deps.cwd)), tag);
  const seedBoard = (items: readonly unknown[]) => { committed = boardText(items); };
  seedBoard([itemRecord('B-1', { stage: 'planning', project: 'web' })]);
  const runtime = { ...deps, run: async (...args: Parameters<typeof deps.run>) => {
    const result = await deps.run(...args);
    return args[0] === meter && run !== undefined ? run() : result;
  } };
  const sync = (home = deps.cwd) => syncUsage(runtime, home, usageSourceOf(config), { program: meter, dataDir });
  const meterCalls = () => deps.calls.filter(({ command }) => command === meter);
  const removeCommittedBoard = () => { hasCommittedBoard = false; };
  const failProcessStart = () => { processStart = exited(1); };
  return { deps, sync, seedBoard, meterCalls, removeCommittedBoard, failProcessStart };
};

describe('meter source payload', () => {
  it('skips an invalid item key and emits one note without using an alternate key', () => {
    const { cwd: home } = createFakeDeps();
    const items = must(parseBoard(boardText([itemRecord('B-1'), itemRecord('B-2')]), 'merge')).items;
    const result = buildUsageSync(must(parseHomeTag(tag)), items.map((item) => item.id === 'B-1' ? { ...item, id: 'B/1' } : item),
      'done', home, new Date('2030-01-02T03:04:05.678Z'));
    expect(result).toEqual({ ok: true, value: {
      payload: { windows: [], open: [{ key: `factory:${tag}:B-2`, tags: {} }] },
      notes: ['Some item keys are invalid. Tokenmeter did not get those items.'],
    } });
  });

  it('sends an added item without its title, and closes its assigned window on close', async () => {
    const { deps, home, board, read } = await lifecycle();
    const start = deps.now().toISOString();
    must(await board.addItem({ title: 'Do not send this title', fields: { priority: 'P1', lane: 'alpha' } }));
    expect(read()).toEqual({ windows: [], open: [{ key: label, tags: { stage: 'ticket', project: 'web' } }] });
    deps.advance(minute);
    must(await board.closeItem('B-1'));
    expect(read()).toEqual({ open: [], windows: [{ label, start, end: deps.now().toISOString(),
      match: { folders: [workCopyOf(home, 'web', 'alpha')] }, tags: { stage: 'ticket', project: 'web' },
    }] });
  });

  it('ends the first window on unassign and keeps both windows after a transfer', async () => {
    const { deps, home, board, read } = await lifecycle();
    must(await board.addItem({ title: 'Work', fields: { priority: 'P1', lane: 'alpha' } }));
    deps.advance(minute);
    const transfer = deps.now().toISOString();
    must(await board.unassignItem('B-1'));
    must(await board.updateItem('B-1', { fields: { lane: 'beta' } }));
    deps.advance(minute);
    must(await board.closeItem('B-1'));
    expect(read().windows).toEqual([
      expect.objectContaining({ end: transfer, match: { folders: [workCopyOf(home, 'web', 'alpha')] } }),
      expect.objectContaining({ start: transfer, match: { folders: [workCopyOf(home, 'web', 'beta')] } }),
    ]);
  });

  const assignment = { worker: 'alpha', project: 'web', start: '2030-01-01T00:00:00.000Z' };

  it('prunes expired stored windows on unassign and keeps the horizon boundary', async () => {
    const old = { ...assignment, stage: 'build', start: '2029-12-24T00:00:00.000Z' };
    const expired = { ...old, end: '2029-12-24T23:59:59.999Z' };
    const boundary = { ...old, end: '2029-12-25T00:00:00.000Z' };
    const { deps, board, stored } = await lifecycle([itemRecord('B-1', {
      lane: 'alpha', stage: 'review', task_assignment: assignment, task_windows: [expired, boundary],
    })]);

    must(await board.unassignItem('B-1'));

    const saved: unknown = JSON.parse(stored());
    expect(saved).toMatchObject({ items: [{ id: 'B-1', task_windows: [
      boundary, { ...assignment, stage: 'review', end: deps.now().toISOString() },
    ] }] });
  });

  it.each([
    ['task_assignment', { ...assignment, start: 'bad time' }],
    ['task_windows', null],
  ] as const)('refuses to close an item with invalid stored %s', async (key, value) => {
    const { board, stored, commits } = await lifecycle([itemRecord('B-1', {
      lane: 'alpha', task_assignment: assignment, task_windows: [], [key]: value,
    })]);
    const before = stored();

    const result = await board.closeItem('B-1');

    expect(result).toMatchObject({ ok: false, error: {
      message: 'The board has invalid task times.',
      hint: 'Check the task fields of the board item. Then run "factory usage refresh".',
    } });
    expect(commits).toEqual([]);
    expect(stored()).toBe(before);
  });

  it('closes an item without a window or note when no project is known', async () => {
    const { board, stored } = await lifecycle([itemRecord('B-1', {
      lane: 'gamma', task_assignment: { worker: 'gamma', start: assignment.start }, task_windows: [],
    })]);

    const closed = must(await board.closeItem('B-1'));

    expect(closed.record).not.toHaveProperty('task_assignment');
    expect(closed.record).not.toHaveProperty('notes');
    const saved: unknown = JSON.parse(stored());
    expect(saved).toMatchObject({ items: [{ id: 'B-1', status: 'done', task_windows: [] }] });
  });

  it('ends the window on record and keeps the stage before close', async () => {
    const { deps, board, read } = await lifecycle();
    must(await board.addItem({ title: 'Work', fields: { priority: 'P1', lane: 'alpha' } }));
    deps.advance(minute);
    const checked = { stage: 'merged', ref: '12', head: 'a'.repeat(40), summary: 'Check passed' } as CheckedRecord;
    const recorded = await board.recordChecked('B-1', checked, 'alpha', { mode: 'delegated', point: 'merge' });
    expect(recorded).toMatchObject({ ok: true });
    expect(read().windows).toEqual([expect.objectContaining({ end: deps.now().toISOString(), tags: { stage: 'ticket', project: 'web' } })]);
  });

  it('keeps a window after its worker stops and its registry record is removed', async () => {
    const { deps, home, board, read } = await lifecycle();
    must(await board.addItem({ title: 'Work', fields: { priority: 'P1', lane: 'alpha' } }));
    deps.advance(minute);
    must(await removeWorkerRecord(deps, home, 'alpha'));
    expect(read().windows).toEqual([]);
    must(await board.closeItem('B-1'));
    expect(read().windows).toEqual([expect.objectContaining({ match: { folders: [workCopyOf(home, 'web', 'alpha')] } })]);
  });
});

describe('syncUsage', () => {
  it('uses the custom target and sends only a full source payload on stdin', async () => {
    const { sync, meterCalls } = fixture();
    expect(await sync()).toEqual({ ok: true, value: { kind: 'synced', notes: [] } });
    expect(meterCalls()).toEqual([expect.objectContaining({
      command: meter, args: ['tasks', 'sync-source', `factory-${tag}`, '--data-dir', dataDir],
      timeoutMs: usageNames.callTimeoutMs, processGroup: true,
      input: JSON.stringify({ windows: [], open: [{ key: label, tags: { stage: 'planning', project: 'web' } }] }),
    })]);
  });

  it.each(['EACCES', 'ENOTDIR', 'ELOOP'])('syncs with the meter after a PATH entry reports %s', async (code) => {
    const { deps, meterCalls } = fixture();
    const badBin = join('/', 'bad-bin');
    const candidate = join(badBin, usageNames.program);
    const statInfo: typeof deps.fs.statInfo = async (path) =>
      path === candidate ? failure(`cannot stat ${path}: ${code}`) : deps.fs.statInfo(path);
    const runtime = {
      ...deps, env: { ...deps.env, PATH: [badBin, meterBin].join(delimiter) }, fs: { ...deps.fs, statInfo },
    };

    const result = await syncUsage(runtime, deps.cwd, usageSourceOf(config), { program: usageNames.program, dataDir });

    expect(result).toEqual({ ok: true, value: { kind: 'synced', notes: [] } });
    expect(meterCalls()).toHaveLength(1);
  });

  it('sends nothing when HEAD has no board file', async () => {
    const { sync, meterCalls, removeCommittedBoard } = fixture();
    removeCommittedBoard();

    expect(await sync()).toMatchObject({ ok: false, error: {
      message: 'Cannot read the committed board. No source was sent.',
      hint: 'Check the board state. Then run "factory usage refresh".',
    } });
    expect(meterCalls()).toEqual([]);
  });

  it('sends nothing when the state path is a file', async () => {
    const { deps, sync, meterCalls } = fixture();
    deps.seed(layoutOf(deps.cwd).stateDir, '');

    expect(await sync()).toMatchObject({ ok: false, error: {
      message: 'Cannot use the state folder. No source was sent.',
    } });
    expect(meterCalls()).toEqual([]);
  });

  it('sends nothing when the process start read fails', async () => {
    const { sync, meterCalls, failProcessStart } = fixture();
    failProcessStart();

    expect(await sync()).toMatchObject({ ok: false, error: {
      message: 'Cannot check the sync process. No source was sent.',
    } });
    expect(meterCalls()).toEqual([]);
  });

  it('gets the project when the worker record appears after the assignment', async () => {
    const { deps, sync, seedBoard, meterCalls } = fixture();
    seedBoard([itemRecord('B-1', { lane: 'alpha', task_assignment: { worker: 'alpha', start: '2030-01-01T00:00:00.000Z' } })]);
    must(await sync());
    must(await writeWorkerRecord(deps, deps.cwd, {
      id: 'alpha', project: 'web', branch: branchOf('alpha'), workCopy: workCopyOf(deps.cwd, 'web', 'alpha'),
    }));
    must(await sync());
    expect(meterCalls().map(({ input }) => JSON.parse(input ?? '{}'))).toEqual([
      { windows: [], open: [{ key: label, tags: {} }] },
      { windows: [], open: [{ key: label, tags: { project: 'web' } }] },
    ]);
  });

  it('keeps sources and joins apart for two homes with the same node and item ids', async () => {
    const { deps, sync, meterCalls } = fixture();
    const other = join(deps.cwd, 'other');
    await deps.fs.mkdir(layoutOf(other).stateDir);
    must(await sync());
    must(await sync(other));
    const otherTag = await readHomeTag(deps, other);
    if (otherTag === null) throw new Error('The other source needs a tag.');
    expect(otherTag).not.toBe(tag);
    expect(meterCalls()[1]?.args[2]).toBe(must(sourceOf(otherTag)));
    expect(meterCalls()[1]?.input).toContain(must(keyOf(otherTag, 'B-1')));
    const status = parseUsageAnswer(currentTokenmeterRun());
    if (status.state !== 'ok') throw new Error('The meter needs a valid answer.');
    const workers = [{ id: 'alpha', itemId: 'B-1' }];
    const input = { workers, estimates: status.estimates, fresh: true };
    expect(joinTokens({ ...input, homeTag: must(parseHomeTag(tag)) }).cells.get('alpha')?.state).toBe('range');
    expect(joinTokens({ ...input, homeTag: otherTag }).cells.get('alpha')?.state).toBe('none');
  });

  it.each(['0.10.0', '0.11.0-rc.1', 'bad', null])('does not write for an unproven version %s', async (version) => {
    const { deps, sync } = fixture(version);
    expect(await sync()).toEqual({ ok: true, value: { kind: 'skipped', reason: 'unsupported' } });
    expect(deps.calls).toEqual([]);
  });

  it.each([
    { name: 'another-meter' },
    { bin: { tokenmeter: 'bin/other.js' } },
  ])('skips the program when the package identity differs: %j', async (change) => {
    const { deps, sync } = fixture();
    deps.seed(join(meterRoot, 'package.json'), manifest('0.11.0', change));
    expect(await sync()).toEqual({ ok: true, value: { kind: 'skipped', reason: 'unsupported' } });
    expect(deps.calls).toEqual([]);
  });

  it('does not try another command after the meter refuses sync', async () => {
    const { sync, meterCalls } = fixture('0.11.0', () => failure('untrusted output'));
    expect(await sync()).toMatchObject({ ok: false, error: { message: 'Tokenmeter did not accept the source.' } });
    expect(meterCalls()).toHaveLength(1);
  });

  it('skips a busy home and reads the current whole board on the next sync', async () => {
    const held = deferred<ReturnType<typeof exited>>();
    const entered = deferred<void>();
    let first = true;
    const { sync, seedBoard, meterCalls } = fixture('0.11.0', () => {
      if (!first) return tokenmeterSyncRun();
      first = false;
      entered.resolve();
      return held.promise;
    });
    const pending = sync();
    await Promise.race([entered.promise, pending]);
    try {
      seedBoard([itemRecord('B-2')]);
      expect(await sync()).toEqual({ ok: true, value: { kind: 'skipped', reason: 'busy' } });
    } finally {
      held.resolve(tokenmeterSyncRun());
      await pending;
    }
    expect(await sync()).toMatchObject({ ok: true });
    expect(meterCalls().map(({ input }) => input)).toEqual([
      expect.stringContaining(`${tag}:B-1`), expect.stringContaining(`${tag}:B-2`),
    ]);
  });

  it('includes the seven days before this UTC month and excludes older windows', async () => {
    const { sync, seedBoard, meterCalls } = fixture();
    const common = { worker: 'alpha', project: 'web', stage: 'review', start: '2029-12-24T00:00:00.000Z' };
    const windows = [
      { ...common, end: '2029-12-24T23:59:59.999Z' },
      { ...common, end: '2029-12-25T00:00:00.000Z' },
      { ...common, end: '2030-02-01T00:00:00.000Z' },
    ];
    seedBoard([itemRecord('B-1', { status: 'done', task_windows: windows })]);
    must(await sync());
    const sent = meterCalls()[0]?.input ?? '{}';
    expect(JSON.parse(sent)).toMatchObject({ open: [], windows: [{ end: windows[1]?.end }] });
  });

  it.each([
    { task_windows: null },
    { task_assignment: { worker: 'alpha', project: 'web', start: 'bad time' } },
    { task_windows: [{ worker: 'alpha', project: '../web', stage: 'build', start: '2030-01-01T00:00:00.000Z', end: '2030-01-01T01:00:00.000Z' }] },
  ])('does not replace a source if the task fields are invalid: %j', async (fields) => {
    const { sync, seedBoard, meterCalls } = fixture();
    seedBoard([itemRecord('B-1'), itemRecord('B-2', fields)]);
    expect(await sync()).toMatchObject({ ok: false, error: {
      message: 'The board has invalid task times.', hint: 'Check the task fields of the board item. Then run "factory usage refresh".',
    } });
    expect(meterCalls()).toEqual([]);
  });

  it('refuses more than the window cap without any partial send', async () => {
    const { sync, seedBoard, meterCalls } = fixture();
    const windows = finishedWindows(usageNames.syncWindowCap + 1);
    seedBoard([itemRecord('B-1', { status: 'done', task_windows: windows })]);
    expect(await sync()).toMatchObject({ ok: false, error: {
      message: `There are more than ${usageNames.syncWindowCap} task windows. No source was sent.`,
      hint: 'Reduce the source size. Then run "factory usage refresh".',
    } });
    expect(meterCalls()).toEqual([]);
  });

  it('refuses a whole payload above the byte cap even when its window count fits', async () => {
    const { deps, sync, seedBoard, meterCalls } = fixture();
    const home = join(deps.cwd, ...Array.from({ length: 24 }, () => 'a'.repeat(100)));
    await deps.fs.mkdir(layoutOf(home).stateDir);
    const windows = finishedWindows(usageNames.syncWindowCap);
    seedBoard([itemRecord('B-1', { status: 'done', task_windows: windows })]);
    expect(await sync(home)).toMatchObject({ ok: false, error: {
      message: 'The meter source is too large. No source was sent.', hint: 'Reduce the source size. Then run "factory usage refresh".',
    } });
    expect(meterCalls()).toEqual([]);
  });

  it('refuses more than 200 open items without any partial send', async () => {
    const { sync, seedBoard, meterCalls } = fixture();
    seedBoard(Array.from({ length: 201 }, (_, index) => itemRecord(`B-${index + 1}`)));
    expect(await sync()).toMatchObject({ ok: false, error: {
      message: 'There are more than 200 open items. No source was sent.', hint: 'Reduce the source size. Then run "factory usage refresh".',
    } });
    expect(meterCalls()).toEqual([]);
  });
});
