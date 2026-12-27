import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { GROUP_OUTPUT_TOO_LARGE } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { files, usageNames, usageOptionHints } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { BOARD_HOME, BOARD_TIME, boardCommand, boardFixture } from '../helpers/board-fixture.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { createFakeDeps, missingProgram, withFsWatch, type RunHandler } from '../helpers/fake-deps.js';
import { captureSink } from '../helpers/sink.js';
import { currentTokenmeterRun, tokenmeterAnswer, tokenmeterError, tokenmeterRun } from '../helpers/tokenmeter-fake.js';

const boardPath = join(layoutOf(BOARD_HOME).stateDir, files.board);
const meterProgram = '/Users/example/Local Tools/tokenmeter';
const meterDataDir = '/Users/example/usage data; next';
const meterArgs = ['--tokenmeter', meterProgram, '--usage-data-dir', meterDataDir] as const;
const { collect, rolling } = tokenmeterAnswer.data;
const quota = { pct: 25, at: collect.at, resetsAt: collect.at + 3_600_000 };
const expectWindow = (window: typeof rolling.d7) => ({
  complete: true, in: window.total.in, out: window.total.out, models: window.models, modelsOther: 3,
  skippedModels: 0, skippedProviders: 0,
});
const unknownForecast = { fiveHour: null, sevenDay: null };
const usage = {
  state: 'ok', reason: null,
  collect: { at: collect.at, state: 'ok', progressPct: 100 },
  limits: [
    { id: 'claude', fiveHour: quota, sevenDay: { ...quota, pct: 42 }, forecast: unknownForecast },
    { id: 'codex', fiveHour: quota, sevenDay: { ...quota, pct: 81 }, forecast: unknownForecast },
  ],
  noLimit: ['cursor', 'kimi'], noPercent: [], skippedProviders: 0,
  d7: expectWindow(rolling.d7), d30: expectWindow(rolling.d30),
  cache: { claude: { hitRate: 0.75 }, codex: { hitRate: 0.5 } },
};
const meterFixture = async () => {
  const deps = await boardFixture({ program: meterProgram });
  deps.seed(meterProgram, '');
  deps.modes.set(meterProgram, 0o755);
  return deps;
};

const expected = {
  schema: 'factory.board/v1', home: BOARD_HOME,
  requests: [{ id: 'D-1', title: 'Choose the view', options: ['a'], openedAt: BOARD_TIME, group: 'later', kind: 'decision', question: 'Which view?', changedAt: null }],
  queue: [{ position: 1, name: 'Ship the board', items: ['B-1'], note: 'Check the view', releaseGroup: 'Next', fields: { release: true } }],
  workers: [{
    id: 'alpha', project: 'web', pane: null, dead: false, state: 'unknown', contextPct: null, mark: null,
    itemId: 'B-1', itemTitle: 'Build the board', itemStatus: 'doing', stage: 'build', stageAt: BOARD_TIME,
    parkedCount: 0, paneLive: false, sessionState: 'unknown', activityAt: null, stalled: false, hold: 'none',
  }],
  items: [
    { id: 'B-1', title: 'Build the board', status: 'doing', stage: 'build', stageAt: BOARD_TIME, epic: 'Views' },
    { id: 'B-3', title: 'Next item', status: 'open', stage: null, stageAt: null, epic: null },
  ],
  itemsMore: 0,
  machine: {
    verdict: 'ok',
    facts: [
      { name: 'memory', value: 62, limit: 20, verdict: 'ok', note: null },
      { name: 'disk', value: 300, limit: 20, verdict: 'ok', note: null },
      { name: 'load', value: 2.2, limit: 8, verdict: 'ok', note: null },
      { name: 'cpus', value: 8, limit: null, verdict: 'ok', note: null },
    ],
    power: { source: 'ac', percent: 64 },
  },
  usage,
  workerEstimates: [null],
  faults: [],
};

describe('board', () => {
  it('prints the whole facts document and changes no file', async () => {
    const deps = await boardFixture();
    const before = [...deps.files];
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.code).toBe(0);
    expect(result.json).toEqual(expected);
    expect([...deps.files]).toEqual(before);
    expect(deps.calls.some((call) => call.command === 'git')).toBe(false);
  });

  it('ends each request row with the time of the last change', async () => {
    const deps = await boardFixture();
    const path = join(layoutOf(BOARD_HOME).stateDir, files.waiting);
    const waiting = JSON.parse(deps.files.get(path) ?? '') as { items: Record<string, unknown>[] };
    deps.seed(path, JSON.stringify({ ...waiting, items: waiting.items.map((item) => ({ ...item, changed_at: '2030-02-03T04:05:06.789Z' })) }));
    const { requests } = (await boardCommand(deps, ['board', '--json'])).json as { requests: Record<string, unknown>[] };
    expect(requests.map((row) => Object.entries(row).at(-1))).toEqual([['changedAt', '2030-02-03T04:05:06.789Z']]);
  });

  it('puts limits first and keeps the standalone usage facts without the schema', async () => {
    const deps = await boardFixture();
    const json = captureSink();
    expect(await runCli(['status', '--usage', '--json'], deps, json)).toBe(0);
    expect(JSON.parse(json.out.join(''))).toEqual({ schema: 'factory.usage/v1', ...usage });
    const board = await boardCommand(deps, ['board', '--width', '120']);
    expect(board.stdout).toMatch(/^┌─ Limits /);
    expect((await boardCommand(deps, ['board', '--json'])).json).toHaveProperty('usage', usage);
  });

  it('keeps board usage and the standalone document equal with a current answer', async () => {
    const deps = await boardFixture({ run: () => ok(currentTokenmeterRun()) });
    const result = await boardCommand(deps, ['board', '--json']);
    const sink = captureSink();
    expect(await runCli(['status', '--usage', '--json'], deps, sink)).toBe(0);
    const { schema: _, ...facts } = JSON.parse(sink.out.join(''));
    expect(result.json).toEqual({ ...expected, usage: facts });
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(deps.calls.filter(({ command }) => command === 'tokenmeter').map(({ args }) => args)).toEqual([['status'], ['status']]);
  });

  it.each([
    ['not_installed', () => missingProgram('tokenmeter')],
    ['not_collected', () => ok(tokenmeterRun(() => tokenmeterError, 1))],
  ] as const)('shows %s without a board fault', async (state, run) => {
    const deps = await boardFixture({ run });
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.json).toEqual({ ...expected, usage: {
      state, reason: state, collect: null, limits: null, noLimit: null, noPercent: null,
      skippedProviders: null, d7: null, d30: null, cache: null,
    } });
    const text = await boardCommand(deps, ['board']);
    expect(text.stdout.split('\n')[1]).toContain(`│ ${usageNames.errorLines[state]}`);
  });

  const meterFaults: ReadonlyArray<readonly [string, RunHandler, string]> = [
    ['invalid JSON', () => ok({ ...tokenmeterRun(), stdout: 'unused child answer' }), usageNames.faultLines.bad_answer],
    ['excess output', () => failure(`cannot run tokenmeter: ${GROUP_OUTPUT_TOO_LARGE}`), usageNames.faultLines.too_large],
    ['an unreadable store', () => ok(tokenmeterRun(() => ({ ...tokenmeterError, error: { ...tokenmeterError.error, code: 'store_corrupt' } }), 1)), usageNames.errorLines.store_corrupt],
    ['a runner exception', () => { throw new Error('unused runner error'); }, usageNames.faultLines.cannot_run],
  ];
  it.each(meterFaults)('keeps the other five sections when usage has %s', async (_case, run, error) => {
    const deps = await boardFixture({ run });
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.json).toEqual({ ...expected, usage: null, faults: [{ section: 'usage', error }] });
    const text = await boardCommand(deps, ['board']);
    expect(text.stdout.split('\n')[1]).toContain(`│ Cannot read this section: ${error}`);
  });

  it('fits usage at width 40 and fills at most ten marks in a bar', async () => {
    const deps = await boardFixture({ run: () => ok(tokenmeterRun((answer) => ({ ...answer, data: {
      ...answer.data,
      limits: answer.data.limits.map((limit) => limit.id === 'claude' && limit.seven_day !== undefined
        ? { ...limit, seven_day: { ...limit.seven_day, pct: 1e6 } } : limit),
    } }))) });
    const text = await boardCommand(deps, ['board', '--width', '40']);
    expect(text).toMatchObject({ code: 0, stderr: 'warning: No usable folder tag. No token estimates match this factory folder.\n' });
    expect(text.stdout).toMatch(/│ Claude 7d \[##########\] 1000000% +│\n│   reset +│\n│   burn \? \| 5h 25% reset/);
    expect(text.stdout.split('\n').every((line) => line.length <= 40)).toBe(true);
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.json).toEqual({ ...expected, usage: { ...usage, limits: [
      { ...usage.limits[0], sevenDay: { ...quota, pct: 1e6 } }, usage.limits[1],
    ] } });
  });

  it('starts an absolute executable once and does not access the data folder', async () => {
    const deps = await meterFixture();
    const fs = vi.fn();
    const result = await boardCommand(withFsWatch(deps, fs), ['board', '--json', ...meterArgs]);
    expect(result).toMatchObject({ code: 0, json: expected, stderr: '' });
    expect(deps.calls.filter(({ command }) => command === meterProgram)).toEqual([{
      command: meterProgram, args: ['status', '--data-dir', meterDataDir], cwd: '/', timeoutMs: 3000, input: '', inheritEnv: false,
      processGroup: true, signal: expect.any(AbortSignal),
    }]);
    expect(fs.mock.calls.filter(([, path]) => path === meterProgram || path === meterDataDir)).toEqual([['statInfo', meterProgram]]);
  });

  it.each([
    ['a relative program path', ['--tokenmeter', 'tools/tokenmeter', '--usage-data-dir', meterDataDir], usageOptionHints.program],
    ['a different bare program', ['--tokenmeter', 'other-tool', '--usage-data-dir', meterDataDir], usageOptionHints.program],
    ['a relative data folder', ['--tokenmeter', meterProgram, '--usage-data-dir', 'usage/data'], usageOptionHints.dataDir],
  ] as const)('refuses %s before any board read or program call', async (_case, args, hint) => {
    const deps = await meterFixture();
    const fs = vi.fn();
    const result = await boardCommand(withFsWatch(deps, fs), ['board', ...args]);
    expect(result).toMatchObject({ code: 2, stdout: '' });
    expect(result.stderr).toContain('Invalid usage option.');
    expect(result.stderr).toContain(hint);
    expect(fs).not.toHaveBeenCalled();
    expect(deps.calls).toEqual([]);
  });

  it('keeps the readable sections when the board file is broken', async () => {
    const deps = await boardFixture();
    deps.seed(boardPath, '{');
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ requests: expected.requests, items: null, queue: null, machine: expected.machine });
    expect(result.json).toHaveProperty('faults', [
      { section: 'items', error: expect.stringContaining('board.json') },
      { section: 'queue', error: expect.stringContaining('board.json') },
    ]);
  });

  it.each(['requests', 'workers', 'board', 'machine', 'power', 'usage', 'all'] as const)('limits a slow %s read to its own sections', async (source) => {
    const deps = await boardFixture();
    const waits: { readonly ms: number; readonly signal: AbortSignal | undefined; readonly expire: () => void }[] = [];
    deps.sleep = (ms, signal?: AbortSignal) => new Promise<void>((resolve) => {
      waits.push({ ms, signal, expire: resolve });
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    const run = deps.run;
    const stopped = vi.fn();
    const slowPrograms: Readonly<Record<string, string | undefined>> = { workers: 'tmux', machine: 'df', power: 'pmset', usage: 'tokenmeter' };
    deps.run = (command, args, options) => {
      if (source !== 'all' && command !== slowPrograms[source]) return run(command, args, options);
      if (command === 'tokenmeter' && options?.processGroup === true) {
        options.signal?.addEventListener('abort', stopped, { once: true });
      }
      return new Promise(() => {});
    };
    const lstat = deps.fs.lstat;
    const slowPaths: Readonly<Record<string, string | undefined>> = { requests: join(layoutOf(BOARD_HOME).stateDir, files.waiting), board: boardPath };
    deps.fs.lstat = (path) => path === slowPaths[source] || (source === 'all' && Object.values(slowPaths).includes(path))
      ? new Promise(() => {}) : lstat(path);
    let finished = false;
    const pending = boardCommand(deps, ['board', '--json']).then((result) => { finished = true; return result; });
    await yieldTurn();
    deps.advance(3000);
    waits.forEach((wait) => wait.expire());
    await yieldTurn();
    expect(finished).toBe(true);
    const result = await pending;
    const sections: Readonly<Record<string, readonly string[]>> = {
      requests: ['requests'], workers: ['workers'], board: ['workers', 'items', 'queue'], machine: ['machine'], power: ['machine'],
      usage: ['usage'], all: ['requests', 'workers', 'items', 'queue', 'machine', 'usage'],
    };
    const hidden = sections[source] ?? [];
    expect(result.code).toBe(source === 'all' ? 1 : 0);
    expect(result.json).toEqual({
      ...expected,
      ...Object.fromEntries(hidden.map((section) => [section, null])),
      workerEstimates: hidden.includes('workers') ? null : [null],
      faults: hidden.map((section) => ({ section, error: 'Section read timed out.' })),
    });
    expect(waits).toHaveLength(7);
    expect(waits.every((wait) => wait.ms === 3000 && wait.signal?.aborted)).toBe(true);
    expect(stopped).toHaveBeenCalledTimes(hidden.includes('usage') ? 1 : 0);
  });

  it('caps each process call below the shortest pane time limit and cancels the deadline waits', async () => {
    const deps = await boardFixture();
    const signals: (AbortSignal | undefined)[] = [];
    deps.sleep = (_, signal?: AbortSignal) => new Promise<void>((resolve) => {
      signals.push(signal);
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    const result = await boardCommand(deps, ['board']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('\n┌─ Machine ');
    expect(deps.calls).toContainEqual(expect.objectContaining({ command: 'tmux', timeoutMs: 3000 }));
    expect(deps.calls.filter(({ command }) => command === 'tokenmeter')).toEqual([
      {
        command: 'tokenmeter', args: ['status'], timeoutMs: 3000, input: '', cwd: '/', inheritEnv: false,
        processGroup: true, signal: expect.any(AbortSignal),
      },
    ]);
    expect(deps.calls.every((call) => call.timeoutMs !== undefined && call.timeoutMs <= 3000)).toBe(true);
    expect(signals).toHaveLength(7);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it('prints a heading and a fault line for a section that cannot be read', async () => {
    const deps = await boardFixture();
    deps.seed(join(layoutOf(BOARD_HOME).stateDir, files.waiting), '{');
    const result = await boardCommand(deps, ['board']);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('── Requests open:');
    expect(result.stdout).toMatch(/┌─ Requests .*\n│ Cannot read this section: .*waiting\.json/);
    expect(result.stdout).toContain('\n┌─ Board ');
    expect(result.stdout).toContain('\n┌─ Queue ');
    expect(result.stdout).toContain('\n┌─ Machine ');
  });

  it.each(['39', '121', '40.5', 'NaN', '1e2'])('refuses width %s before it reads a home', async (width) => {
    const sink = captureSink();
    const code = await runCli(['board', '--width', width], createFakeDeps(), sink);
    expect(code).toBe(2);
    expect(sink.errors.join('')).toContain('--width');
  });

  it('ignores width with JSON output', async () => {
    const deps = await boardFixture();
    const result = await boardCommand(deps, ['board', '--json', '--width', 'not a width']);
    expect(result.code).toBe(0);
    expect(result.json).toEqual(expected);
  });

  it('cuts text lines to the minimum width and removes hidden characters', async () => {
    const deps = await boardFixture();
    deps.seed(boardPath, boardText([itemRecord('B-1', { title: `\u001b[31m\n\tLong${'x'.repeat(100)}` })]));
    const result = await boardCommand(deps, ['board', '--width', '40']);
    expect(result.code).toBe(0);
    expect(result.stdout.split('\n').find((line) => line.startsWith('│ (no track)'))).toBe('│ (no track)  1      B-1 no stage: [31 │');
    expect(result.stdout.split('\n').every((line) => line.length <= 40)).toBe(true);
  });

  it('caps open items at 500 and gives the count past the cap', async () => {
    const deps = await boardFixture();
    deps.seed(boardPath, boardText(Array.from({ length: 503 }, (_, index) => itemRecord(`B-${index + 1}`, { status: index === 0 ? 'done' : 'open' }))));
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.json).toMatchObject({ itemsMore: 2, items: expect.any(Array) });
    expect(result.json).toHaveProperty('items.length', 500);
    expect(result.json).toHaveProperty('items.0.id', 'B-2');
    expect(result.json).toHaveProperty('items.499.id', 'B-501');
  });

  it('gives the open items in the order of the items list of board.json, not in id order', async () => {
    const deps = await boardFixture();
    deps.seed(boardPath, boardText([
      itemRecord('B-3', { status: 'doing' }),
      itemRecord('B-4', { status: 'done' }),
      itemRecord('B-1'),
      itemRecord('B-2', { status: 'blocked' }),
    ]));
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ items: [{ id: 'B-3' }, { id: 'B-1' }, { id: 'B-2' }], itemsMore: 0 });
  });

  it.each(['duplicate id', 'invalid UTF-8', 'link'])('does not expose items from a board with a %s', async (fault) => {
    const deps = await boardFixture();
    if (fault === 'duplicate id') deps.seed(boardPath, boardText([itemRecord('B-1'), itemRecord('B-1')]));
    if (fault === 'invalid UTF-8') deps.invalidUtf8.add(boardPath);
    if (fault === 'link') {
      const original = deps.fs.lstat;
      deps.fs.lstat = (path) => path === boardPath ? Promise.resolve({ ok: true, value: 'link' }) : original(path);
    }
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ items: null, queue: null });
    expect(result.json).toHaveProperty('faults.length', 2);
  });

  it.each(['requests', 'workers'] as const)('keeps other sections when the %s source cannot be read', async (section) => {
    const deps = await boardFixture();
    const layout = layoutOf(BOARD_HOME);
    const path = section === 'requests' ? join(layout.stateDir, files.waiting) : layout.workersDir;
    const { stat } = deps.fs;
    deps.fs.stat = (candidate) => candidate === path ? Promise.resolve(failure(`cannot read ${candidate}: EIO`)) : stat(candidate);
    const result = await boardCommand(deps, ['board', '--json']);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      [section]: null,
      items: expected.items,
      queue: expected.queue,
      machine: expected.machine,
      faults: [{ section, error: expect.any(String) }],
    });
  });

  it('prints an error document when no home is found', async () => {
    const sink = captureSink();
    const code = await runCli(['board', '--json'], createFakeDeps({ cwd: '/empty' }), sink);
    expect(code).toBe(2);
    expect(sink.out.join('')).toContain('"schema": "factory.error/v1"');
  });
});
