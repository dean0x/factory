import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { ok } from '../../src/core/result.js';
import { files, schemaIds, workerRecord } from '../../src/names.js';
import { homeTagFileOf, layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { BOARD_HOME, BOARD_TIME, boardCommand, boardFixture } from '../helpers/board-fixture.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import type { FakeDeps } from '../helpers/fake-deps.js';
import { currentTokenmeterAnswer, currentTokenmeterRun, sourceQueueRow, tokenmeterRun } from '../helpers/tokenmeter-fake.js';

type MeterData = typeof currentTokenmeterAnswer.data;
type ChangeMeter = (data: MeterData) => unknown;
const layout = layoutOf(BOARD_HOME);
const now = Date.parse(BOARD_TIME);
const minute = 60_000;
const limitsMarker = '┌─ Limits ';
const workersMarker = '┌─ Workers ';
const requestsMarker = '── Requests open: 1';
const queueLine = 'Queue: 3 items, likely 9-17% of 7d';

const currentData = (data: MeterData): MeterData => ({ ...data, collect: { ...data.collect, at: now } });
const withMeter = async (change: ChangeMeter = (data) => data, tag: string | null = '0a1b2c3d') => {
  const deps = await boardFixture({ run: () => ok(currentTokenmeterRun((answer) => ({ ...answer, data: change(currentData(answer.data)) }))) });
  if (tag !== null) deps.seed(homeTagFileOf(layout), `${tag}\n`);
  return deps;
};

const boxOf = (text: string, marker: string): readonly string[] => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(marker));
  const end = lines.findIndex((line, index) => index > start && line.startsWith('└'));
  return start === -1 || end === -1 ? [] : lines.slice(start, end + 1);
};
const workerRow = (stdout: string): string => boxOf(stdout, workersMarker).find((line) => line.startsWith('│ alpha ')) ?? '';
const widthArgs = (width: number) => ['board', '--width', String(width)];
const seedItems = (deps: FakeDeps, items: readonly Record<string, unknown>[]) => deps.seed(join(layout.stateDir, files.board), boardText(items));
const workerItem = (extra: Record<string, unknown>) => itemRecord('B-1', { title: 'Build the board', lane: 'alpha', stage: 'build', ...extra });

const withEstimate = (change: Record<string, unknown>): ChangeMeter => (data) => ({
  ...data, estimates: [{ ...data.estimates[0], ...change }, ...data.estimates.slice(1)],
});

const addWorker = async (deps: FakeDeps, id: string): Promise<void> => {
  expect(await writeWorkerRecord(deps, BOARD_HOME, { id, project: 'web', workCopy: join(layout.workCopiesDir, 'web', id), branch: `worker/${id}` })).toMatchObject({ ok: true });
};

describe('board layout and joined usage', () => {
  it('puts the limits, request count and Workers box before the other sections', async () => {
    const deps = await withMeter();
    const result = await boardCommand(deps, widthArgs(120));
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const markers = result.stdout.split('\n').filter((line) => line.startsWith('┌─ ') || line.startsWith('── Requests open:'));
    expect(markers.map((line) => line.replace(/─+┐$/, '').trimEnd())).toEqual([
      '┌─ Limits', requestsMarker, '┌─ Workers', '┌─ Requests', '┌─ Queue', '┌─ Machine', '┌─ Board',
    ]);
    const limits = boxOf(result.stdout, limitsMarker);
    expect(limits.slice(1, -1).every((line) => line.startsWith('│ ') && line.slice(2, -2).trim() !== '')).toBe(true);
    expect(limits.join('\n')).toContain('Claude 7d [####......] 42% reset burn 2%/h, 0m left | 5h 25% reset');
    expect(limits.join('\n')).toContain('Codex 7d [########..] 81% reset burn 2%/h, 0m left | 5h 25% reset');
    expect(boxOf(result.stdout, workersMarker)[1]).toMatch(/\bID\b.*\bTITLE\b.*\bSTATE\b.*\bPHASE\b.*\bTOKENS\b/);
    expect(workerRow(result.stdout)).toMatch(/alpha +Build the board +unknown +0m +6%/);
    expect(result.stdout).toContain(`${boxOf(result.stdout, workersMarker).at(-1)}\n${queueLine}\n`);
    const workerList = await boardCommand(deps, ['worker', 'list']);
    expect(workerList.stdout).toBe('ID     PROJECT  PANE  STATE    CONTEXT  MARK\nalpha  web      none  unknown  ?\n');
  });

  it('shows a dash as the project of a worker with a folder, and keeps the row of a copy worker', async () => {
    const deps = await withMeter();
    deps.seed(workerPathsOf(BOARD_HOME, 'beta').recordFile, JSON.stringify({
      schema: schemaIds.workerRecord, id: 'beta', folder: '/owner/work', created_at: BOARD_TIME,
    }));
    const { code, stdout } = await boardCommand(deps, widthArgs(120));
    const cellsOf = (id: string) => (boxOf(stdout, workersMarker).find((line) => line.startsWith(`│ ${id} `)) ?? '')
      .slice(2, -2).trim().split(/\s{2,}/);
    expect(code).toBe(0);
    expect(cellsOf('alpha')).toEqual(['alpha', 'Build the board', 'unknown', '0m', '6%', 'web', 'none']);
    expect(cellsOf('beta')).toEqual(['beta', '-', 'unknown', '-', '-', '-', 'none']);
    const facts: unknown = JSON.parse((await boardCommand(deps, ['board', '--json'])).stdout);
    expect(facts).toMatchObject({ workers: [{ id: 'alpha', project: 'web' }, { id: 'beta', project: null, folder: '/owner/work' }] });
  });

  it.each([
    ['days and hours', 76 * 60, '3d4h'], ['hours and minutes', 125, '2h5m'], ['minutes', 9, '9m'],
    ['missing', null, '-'], ['invalid', '2029-02-31T01:00:00.000Z', '-'], ['future', -1, '-'],
  ])('shows %s as time in phase', async (_name, value, expected) => {
    const deps = await withMeter();
    const stageAt = typeof value === 'number' ? new Date(now - value * minute).toISOString() : value;
    seedItems(deps, [workerItem({ ...(stageAt === null ? {} : { stage_at: stageAt }) })]);
    const result = await boardCommand(deps, widthArgs(120));
    expect(workerRow(result.stdout).match(/unknown +(\S+) +6%/)?.[1]).toBe(expected);
  });

  it.each([
    ['Codex', { subscription: 'codex' }, '6% Codex'], ['other known provider', { subscription: 'cursor' }, '-'],
    ['unknown subscription', { subscription: 'other' }, '?'], ['open upper bound', { high_pct: null }, 'open'],
    ['open Codex upper bound', { high_pct: null, subscription: 'codex' }, 'open'],
    ['small upper bound', { low_pct: 0.1, high_pct: 0.2 }, '<1%'], ['rounded upper bound', { high_pct: 11.6 }, '12%'],
    ['another home', { key: 'factory:11223344:B-1' }, '-'], ['a bare item id', { key: 'B-1' }, '-'],
    ['a reserved object name', { key: 'constructor' }, '-'],
  ] as const)('shows the correct Tokens cell for %s', async (_name, change, expected) => {
    const deps = await withMeter(withEstimate(change));
    const result = await boardCommand(deps, widthArgs(120));
    expect(workerRow(result.stdout)).toMatch(new RegExp(`unknown +0m +${expected.replace('?', '\\?')} +web`));
    expect(result.stdout).not.toMatch(/unused basis name|unused window label/);
  });

  it('counts duplicate keys before they can match a worker', async () => {
    const deps = await withMeter((data) => ({ ...data, estimates: [...data.estimates, { key: data.estimates[0].key }] }));
    expect(workerRow((await boardCommand(deps, ['board'])).stdout)).toMatch(/unknown +0m +\? +web/);
  });

  it.each(['no source part', 'zero count', 'only another source'] as const)('shows no queue line with %s', async (kind) => {
    const deps = await withMeter((data) => ({
      ...data, queue_by_source: kind === 'no source part' ? undefined : [kind === 'zero count'
        ? { ...sourceQueueRow, count: 0 } : { ...sourceQueueRow, source: 'factory-11223344' }],
    }));
    const result = await boardCommand(deps, ['board']);
    expect(result.stdout).not.toContain('Queue: ');
    expect(workerRow(result.stdout)).toMatch(/unknown +0m +6%/);
  });

  it('uses the singular queue label for one item', async () => {
    const deps = await withMeter((data) => ({ ...data, queue_by_source: [{ ...sourceQueueRow, count: 1 }] }));
    const result = await boardCommand(deps, ['board']);
    expect(result.stdout.split('\n')).toContain('Queue: 1 item, likely 9-17% of 7d');
  });

  it('shows the count even when the likely range is null', async () => {
    const deps = await withMeter((data) => ({ ...data, queue_by_source: [
      { ...sourceQueueRow, source: 'factory-11223344' }, { ...sourceQueueRow, likely_low_pct: null, likely_high_pct: null },
    ] }));
    const result = await boardCommand(deps, ['board']);
    expect(result.stdout).toContain('Queue: 3 items, likely ? of 7d\n');
    expect(result.stdout).not.toContain(queueLine);
  });

  it.each([null, 'bad tag'])('shows a dash, no queue line and one note with home tag %j', async (tag) => {
    const deps = await withMeter(undefined, tag);
    const result = await boardCommand(deps, ['board']);
    expect(workerRow(result.stdout)).toMatch(/unknown +0m +- +web/);
    expect(result.stdout).not.toContain('Queue: ');
    expect(result.stderr).toBe('warning: No usable folder tag. No token estimates match this factory folder.\n');
    if (tag === null) expect(deps.files.has(homeTagFileOf(layout))).toBe(false);
  });

  it('makes exactly one status call and changes no file', async () => {
    const deps = await withMeter();
    const before = [...deps.files];
    const result = await boardCommand(deps, ['board']);
    expect(result.code).toBe(0);
    expect(deps.calls.filter(({ command }) => command === 'tokenmeter').map(({ args }) => args)).toEqual([['status']]);
    expect([...deps.files]).toEqual(before);
  });

  const malformed: readonly (readonly [string, ChangeMeter, RegExp, string | null, RegExp | null])[] = [
    ['estimate', withEstimate({ low_pct: -1 }), /0m +\? +web/, queueLine, /Claude.*burn 2%/],
    ['source row', (data) => ({ ...data, queue_by_source: [{ ...sourceQueueRow, count: -1 }] }), /0m +6% +web/, null, /Claude.*burn 2%/],
    ['forecast', (data) => ({ ...data, limits: data.limits.map((row) => row.id === 'claude' && 'forecast' in row
      ? { ...row, forecast: { ...row.forecast, seven_day: { ...row.forecast?.seven_day, burn_pct_per_h: 1e7 } } } : row) }), /0m +6% +web/, queueLine, /Claude.*burn \?/],
    ['limit row', (data) => ({ ...data, limits: data.limits.map((row) => row.id === 'claude'
      ? { ...row, seven_day: 'bad quota' } : row) }), /0m +6% +web/, queueLine, null],
    ['too many estimates', (data) => ({ ...data, estimates: [data.estimates[0], ...Array.from({ length: 500 }, (_, index) => ({ ...data.estimates[0], key: `task-${index}` }))] }), /0m +\? +web/, queueLine, /Claude.*burn 2%/],
  ];
  it.each(malformed)('isolates a malformed %s', async (kind, change, token, queue, limit) => {
    const valid = await boardCommand(await withMeter(), ['board']);
    const deps = await withMeter(change);
    const result = await boardCommand(deps, ['board']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).not.toContain('Cannot read this section');
    expect(workerRow(result.stdout)).toMatch(token);
    expect(result.stdout.includes(queue ?? 'Queue: ')).toBe(queue !== null);
    const limits = boxOf(result.stdout, limitsMarker).join('\n');
    if (limit !== null) expect(limits).toMatch(limit);
    expect(limits).toMatch(/Codex.*burn 2%/);
    expect(result.stdout.split('┌─ Requests ').at(-1)).toBe(valid.stdout.split('┌─ Requests ').at(-1));
    const { json } = await boardCommand(deps, ['board', '--json']);
    expect(json).toHaveProperty('faults', []);
    if (kind === 'limit row') {
      expect(limits).not.toContain('Claude 7d');
      expect(json).toHaveProperty('usage.limits', [expect.objectContaining({ id: 'codex' })]);
    }
  });

  it.each([['never', now], ['stopped', now], ['ok', now - 15 * minute - 1]])('shows unknown Tokens when collect is %s at %s', async (state, at) => {
    const deps = await withMeter((data) => ({ ...data, collect: { ...data.collect, state, at } }));
    const result = await boardCommand(deps, ['board']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(workerRow(result.stdout)).toMatch(/0m +\? +web/);
    expect(result.stdout).not.toContain('Queue: ');
  });

  it('shows unknown Tokens without a fault for a legacy answer', async () => {
    const deps = await boardFixture({ run: () => ok(tokenmeterRun((answer) => ({
      ...answer, data: { ...answer.data, collect: { ...answer.data.collect, at: now } },
    }))) });
    deps.seed(homeTagFileOf(layout), '0a1b2c3d');
    const result = await boardCommand(deps, ['board']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(workerRow(result.stdout)).toMatch(/0m +\? +web/);
    expect(result.stdout).not.toMatch(/Queue: |Cannot read this section/);
    expect(result.stdout).toContain('Claude 7d [####......] 42% reset burn ?');
    expect((await boardCommand(deps, ['board', '--json'])).json).toHaveProperty('faults', []);
  });

  it('shows no match for an empty estimate list and keeps the source queue', async () => {
    const deps = await withMeter((data) => ({ ...data, estimates: [] }));
    const result = await boardCommand(deps, ['board']);
    expect(workerRow(result.stdout)).toMatch(/unknown +0m +- +web/);
    expect(result.stdout).toContain(queueLine);
  });

  it('adds only the joined estimate or null for each worker to JSON', async () => {
    const deps = await withMeter();
    await addWorker(deps, 'beta');
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.json).toHaveProperty('workerEstimates', [
      { key: 'factory:0a1b2c3d:B-1', subscription: 'claude', basis: 'similar', low_pct: 3, high_pct: 6 }, null,
    ]);
    expect(result.stdout).not.toMatch(/factory:0a1b2c3d:B-[23]|queue_by_source|basis_name|unused|6%/);
  });

  it.each([
    [40, undefined], [100, '1000000% Codex'], [120, '1000000% Codex'],
  ] as const)('fits width %s with the expected Tokens cell and no extra markers', async (width, expectedTokens) => {
    const deps = await withMeter(withEstimate({ high_pct: 1e6, subscription: 'codex' }));
    seedItems(deps, [workerItem({ title: `${limitsMarker}\n${requestsMarker}\t${'🌳'.repeat(120)}`, stage_at: new Date(now - 125 * minute).toISOString() })]);
    const result = await boardCommand(deps, widthArgs(width));
    const workers = boxOf(result.stdout, workersMarker);
    const row = workerRow(result.stdout);
    expect(result.stdout.split('\n').every((line) => line.length <= width)).toBe(true);
    expect(result.stdout.split('\n').filter((line) => line.startsWith(requestsMarker))).toEqual([requestsMarker]);
    expect(result.stdout.split('\n').filter((line) => line.startsWith(limitsMarker))).toHaveLength(1);
    expect(row).toContain('…');
    const cells = row.slice(2, -2).trimEnd().split(/ {2,}/);
    const phase = cells.indexOf('2h5m');
    expect(phase).toBeGreaterThanOrEqual(0);
    expect(workers[1]?.includes('TOKENS')).toBe(expectedTokens !== undefined);
    expect(cells[phase + 1]).toBe(expectedTokens);
  });

  it('drops the Tokens column as a whole when a wide worker id leaves no space', async () => {
    const deps = await withMeter();
    const id = 'worker-with-a-long-identifier';
    await addWorker(deps, id);
    seedItems(deps, [workerItem({ lane: id })]);
    const result = await boardCommand(deps, widthArgs(40));
    const box = boxOf(result.stdout, workersMarker);
    expect(box[1]).toMatch(/ID +TITLE +STATE +PHASE/);
    expect(box.join('\n')).not.toMatch(/TOKENS|6%/);
  });

  it('keeps both burn rates and reset times at width 40', async () => {
    const deps = await withMeter();
    const result = await boardCommand(deps, widthArgs(40));
    const box = boxOf(result.stdout, limitsMarker).join('\n');
    expect(box.match(/burn 2%\/h, 0m left/g) ?? []).toHaveLength(2);
    expect(box).toMatch(/7d \[####......\] 42% reset/);
    expect(box).toMatch(/7d \[########..\] 81% reset/);
  });

  it('fits a large queue range without cutting a number at width 40', async () => {
    const deps = await withMeter((data) => ({ ...data, queue_by_source: [{ ...sourceQueueRow, count: 500, likely_low_pct: 999_999, likely_high_pct: 1e6 }] }));
    const result = await boardCommand(deps, widthArgs(40));
    expect(result.stdout).toMatch(/Queue: 500 items, likely\n +999999-1000000% of 7d/);
    expect(result.stdout.split('\n').every((line) => line.length <= 40)).toBe(true);
  });

  it('keeps every marker inside the first 400 lines at the item and worker caps', async () => {
    const deps = await withMeter();
    for (let index = 1; index < workerRecord.maxEntries; index += 1) await addWorker(deps, `worker-${index}`);
    const items = Array.from({ length: 500 }, (_, index) => itemRecord(`B-${index + 1}`));
    const records = [...items.slice(1)];
    seedItems(deps, [workerItem({ title: requestsMarker }), ...records]);
    const result = await boardCommand(deps, widthArgs(40));
    const first = result.stdout.split('\n').slice(0, 400);
    expect(first.indexOf(requestsMarker)).toBeLessThan(first.findIndex((line) => line.startsWith(workersMarker)));
    expect(first.filter((line) => line.startsWith(requestsMarker))).toEqual([requestsMarker]);
    expect(boxOf(first.join('\n'), limitsMarker).length).toBeGreaterThan(2);
    expect(boxOf(first.join('\n'), workersMarker)).toHaveLength(workerRecord.maxEntries + 3);
  });

  it('shows a usage fault and unknown Tokens without a workers fault when status times out', async () => {
    const deps = await withMeter();
    const run = deps.run;
    const stopped = vi.fn();
    deps.run = (command, args, options) => command !== 'tokenmeter' ? run(command, args, options) : new Promise(() => {
      options?.signal?.addEventListener('abort', stopped, { once: true });
    });
    const pending = boardCommand(deps, ['board']);
    await yieldTurn();
    deps.advance(3001);
    await yieldTurn();
    const result = await pending;
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(boxOf(result.stdout, limitsMarker).join('\n')).toContain('Cannot read this section: Section read timed out.');
    expect(workerRow(result.stdout)).toMatch(/0m +\? +web/);
    expect(boxOf(result.stdout, workersMarker).join('\n')).not.toContain('Cannot read this section');
    expect(stopped).toHaveBeenCalledTimes(1);
  });
});
