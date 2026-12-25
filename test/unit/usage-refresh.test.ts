import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { CliResult } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { RunOptions, RunOutput } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { files } from '../../src/names.js';
import { homeTagFileOf, layoutOf } from '../../src/state/layout.js';
import { BOARD_HOME, boardCommand, boardFixture } from '../helpers/board-fixture.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { exited } from '../helpers/fake-deps.js';
import { HOME } from '../helpers/guard-fixture.js';
import { captureSink } from '../helpers/sink.js';
import { currentTokenmeterRun, tokenmeterRun, tokenmeterSyncRun } from '../helpers/tokenmeter-fake.js';

const meterRoot = '/opt/meter';
const program = join(meterRoot, 'bin', 'tokenmeter.js');
const data = '/var/meter-data';
const homeTag = '0a1b2c3d';
const target = ['--tokenmeter', program, '--usage-data-dir', data];
const refresh = ['usage', 'refresh', ...target];
const syncArgs = ['tasks', 'sync-source', `factory-${homeTag}`, '--data-dir', data];
const collectArgs = ['collect', '--min-age', '300', '--data-dir', data];
const statusArgs = ['status', '--data-dir', data];
const layout = layoutOf(BOARD_HOME);
const boardPath = join(layout.stateDir, files.board);
const minute = 60_000;
const answer = (value: unknown) => ok(tokenmeterRun(() => ({ schema: 'tokenmeter.v1', ok: true, data: value })));
const collectOk = (at: number) => answer({ at, state: 'ok', progress_pct: 100 });
const meterError = (code: string) => ok(tokenmeterRun(() => ({
  schema: 'tokenmeter.v1', ok: false, error: { code, hint: 'unused child hint' },
}), 1));
interface MeterCall {
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}
type Reply = (call: MeterCall) => CliResult<RunOutput> | Promise<CliResult<RunOutput>>;

const setup = async (replies: { readonly tasks?: Reply; readonly collect?: Reply; readonly status?: Reply } = {}, repo?: BoardRepo) => {
  const base = repo?.deps ?? await boardFixture();
  const calls: MeterCall[] = [];
  const deps = {
    ...base,
    platform: { ...base.platform, os: 'darwin' as const },
    run: async (command: string, args: readonly string[], options?: RunOptions) => {
      const call = { args, options };
      if (command === program) {
        calls.push(call);
        if (args[0] === 'tasks') return replies.tasks?.(call) ?? tokenmeterSyncRun();
        if (args[0] === 'collect') return replies.collect?.(call) ?? collectOk(base.now().getTime());
        return replies.status?.(call) ?? ok(currentTokenmeterRun());
      }
      if (command === 'ps') return exited(0, 'Wed Jan  2 03:04:05 2030\n');
      if (repo !== undefined) return base.run(command, args, options);
      const committed = base.files.get(boardPath) ?? '';
      if (args.includes('ls-tree')) return exited(0, `100644 blob ${'a'.repeat(40)} ${Buffer.byteLength(committed)}\t${files.board}\0`);
      if (args.includes('--git-dir')) return exited(0, '.git\n');
      if (args.includes('cat-file')) return exited(0, committed);
      return base.run(command, args, options);
    },
  };
  const version = (value: string) => deps.seed(join(meterRoot, 'package.json'), JSON.stringify({
    name: '@dean0x/tokenmeter', version: value, bin: { tokenmeter: 'bin/tokenmeter.js' },
  }));
  version('0.11.0');
  deps.seed(program, '');
  deps.modes.set(program, 0o755);
  deps.seed(homeTagFileOf(repo === undefined ? layout : layoutOf(HOME)), `${homeTag}\n`);
  return { deps, calls, version };
};

const hold = () => {
  let release: (value: CliResult<RunOutput>) => void = () => undefined;
  const pending = new Promise<CliResult<RunOutput>>((resolve) => { release = resolve; });
  return { pending, release };
};

const argsOf = (calls: readonly MeterCall[]) => calls.map((call) => call.args);

describe('usage after an item update', () => {
  it.each([['--state', 'doing'], ['--stage', 'review']])('syncs once after an update with only %s', async (flag, value) => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'building' })]) });
    const commitCounts: number[] = [];
    const { deps, calls } = await setup({ tasks: () => {
      commitCounts.push(repo.commits.length);
      return tokenmeterSyncRun();
    } }, repo);
    const sink = captureSink();
    expect(await runCli(['item', 'update', 'B-1', flag, value, ...target, '--home', HOME], deps, sink), sink.errors.join('')).toBe(0);
    expect(commitCounts, deps.warned.join('\n')).toEqual([1]);
    expect(argsOf(calls)).toEqual([syncArgs]);
  });
});

describe('usage refresh', () => {
  it('shows the refresh form and its target options in help', async () => {
    const { deps } = await setup();
    const result = await boardCommand(deps, ['usage', 'refresh', '--help']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('factory usage refresh [--home DIR] [--tokenmeter PROGRAM] [--usage-data-dir DIR]');
  });

  it('syncs this source before it asks the meter to collect if due', async () => {
    const { deps, calls } = await setup();
    const result = await boardCommand(deps, refresh);
    expect(result).toMatchObject({ code: 0, stdout: 'Usage refreshed.\n', stderr: '' });
    expect(argsOf(calls)).toEqual([syncArgs, collectArgs]);
    expect(calls[0]?.options?.input).toContain(`factory:${homeTag}:B-1`);
    expect(calls.map((call) => call.options?.timeoutMs)).toEqual([10_000, 75_000]);
    expect(calls.every((call) => call.options?.processGroup && call.options.signal !== undefined)).toBe(true);
  });

  it('keeps refresh JSON separate from read-only usage JSON', async () => {
    const { deps } = await setup({ collect: () => answer({ skipped: true }) });
    expect(await boardCommand(deps, [...refresh, '--json'])).toMatchObject({
      code: 0, json: { schema: 'factory.usage-refresh/v1', state: 'not_due' }, stderr: '',
    });
  });

  it('refuses an unknown usage subcommand without a meter call', async () => {
    const { deps, calls } = await setup();
    const result = await boardCommand(deps, ['usage', 'collect', ...target]);
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('Use factory usage refresh.') });
    expect(calls).toEqual([]);
  });

  it.each(['0.10.0', 'unreadable'])('does not write when the meter version is %s', async (value) => {
    const { deps, calls, version } = await setup();
    version(value);
    const result = await boardCommand(deps, refresh);
    expect(result).toMatchObject({ code: 0, stdout: 'Usage refresh skipped. Use tokenmeter 0.11.0 or newer.\n' });
    expect(calls).toEqual([]);
  });

  it('does not write when the meter is absent', async () => {
    const { deps, calls } = await setup();
    deps.files.delete(program);
    expect(await boardCommand(deps, refresh)).toMatchObject({ code: 0, stdout: 'Usage refresh skipped. Use tokenmeter 0.11.0 or newer.\n' });
    expect(calls).toEqual([]);
  });

  it('stops at a refused sync and does not retry or collect', async () => {
    const { deps, calls } = await setup({ tasks: () => meterError('internal_error') });
    const result = await boardCommand(deps, refresh);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Tokenmeter did not accept the source.');
    expect(result.stderr).toContain('Check the meter and its data folder. Then run "factory usage refresh".');
    expect(argsOf(calls)).toEqual([syncArgs]);
  });

  it.each([
    { windows: 0, open: -1 },
    { windows: 'bad', open: 1 },
    { windows: 0, open: 1, refused: { windows: 0, open: 1, features: 0 } },
  ])('does not collect after an invalid sync report %j', async (report) => {
    const { deps, calls } = await setup({ tasks: () => answer(report) });
    const result = await boardCommand(deps, refresh);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Tokenmeter did not accept the source.');
    expect(result.stderr).toContain('Check the meter and its data folder. Then run "factory usage refresh".');
    expect(argsOf(calls)).toEqual([syncArgs]);
  });

  it('checks support again before collect if the meter changes after sync', async () => {
    const { deps, calls, version } = await setup({ tasks: () => {
      version('0.10.0');
      return tokenmeterSyncRun();
    } });
    expect(await boardCommand(deps, refresh)).toMatchObject({ code: 0, stdout: 'Usage refresh skipped. Use tokenmeter 0.11.0 or newer.\n' });
    expect(argsOf(calls)).toEqual([syncArgs]);
  });

  it('skips while a sync of the same home holds its lock', async () => {
    const gate = hold();
    const { deps, calls } = await setup({ tasks: () => gate.pending });
    const first = boardCommand(deps, refresh);
    await yieldTurn();
    const second = await boardCommand(deps, refresh);
    gate.release(tokenmeterSyncRun());
    expect(await first).toMatchObject({ code: 0, stdout: 'Usage refreshed.\n' });
    expect(second).toMatchObject({ code: 0, stdout: 'Usage refresh skipped. The meter or this node is busy.\n' });
    expect(argsOf(calls)).toEqual([syncArgs, collectArgs]);
  });

  it.each(['tasks', 'collect'] as const)('skips when %s reports a busy meter lock', async (phase) => {
    const { deps, calls } = await setup({ [phase]: () => meterError('lock_held') });
    expect(await boardCommand(deps, refresh)).toMatchObject({ code: 0, stdout: 'Usage refresh skipped. The meter or this node is busy.\n' });
    expect(argsOf(calls)).toEqual(phase === 'tasks' ? [syncArgs] : [syncArgs, collectArgs]);
  });

  it('reports a collect that is not due as a skip', async () => {
    const { deps, calls } = await setup({ collect: () => answer({ skipped: true }) });
    expect(await boardCommand(deps, refresh)).toMatchObject({ code: 0, stdout: 'Usage refresh skipped. Usage is current.\n' });
    expect(argsOf(calls)).toEqual([syncArgs, collectArgs]);
  });

  it.each(['malformed', 'rejected'])('reports a %s collect answer without child text', async (kind) => {
    const { deps, calls } = await setup({ collect: () => kind === 'malformed'
      ? answer({ skipped: 'private value' }) : Promise.reject(new Error('private value')) });
    const result = await boardCommand(deps, refresh);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Tokenmeter did not complete collect.');
    expect(result.stderr).toContain('Check the meter and its data folder. Then run "factory usage refresh".');
    expect(result.stderr).not.toContain('private value');
    expect(argsOf(calls)).toEqual([syncArgs, collectArgs]);
  });

  it.each([
    ['tasks', 10_000, 'Usage sync did not finish in time.', [syncArgs]],
    ['collect', 75_000, 'Tokenmeter collect did not finish in time.', [syncArgs, collectArgs]],
  ] as const)('stops %s at its deadline', async (phase, max, message, argv) => {
    const gate = hold();
    const { deps, calls } = await setup({ [phase]: () => gate.pending });
    const result = boardCommand(deps, refresh);
    await yieldTurn();
    expect(argsOf(calls)).toEqual(argv);
    const processSignal = calls.at(-1)?.options?.signal;
    deps.advance(max - 1);
    expect(processSignal?.aborted).toBe(false);
    deps.advance(1);
    expect(await result).toMatchObject({ code: 1, stderr: expect.stringContaining(message) });
    expect(processSignal?.aborted).toBe(true);
    gate.release(phase === 'tasks' ? tokenmeterSyncRun() : collectOk(deps.now().getTime()));
    await yieldTurn();
    expect(argsOf(calls)).toEqual(argv);
  });

  it('bounds all work by the 90 second refresh deadline', async () => {
    const gate = hold();
    const { deps, calls } = await setup({ collect: () => gate.pending });
    const initial = deps.now().getTime();
    const pending = boardCommand({
      ...deps,
      fs: { ...deps.fs, readTextLimited: (path, maxBytes) => {
        if (path === join(BOARD_HOME, files.config) && deps.now().getTime() === initial) deps.advance(20_000);
        return deps.fs.readTextLimited(path, maxBytes);
      } },
    }, refresh);
    await yieldTurn();
    expect(argsOf(calls)).toEqual([syncArgs, collectArgs]);
    expect(calls.at(-1)?.options?.timeoutMs).toBe(70_000);
    deps.advance(69_999);
    expect(calls.at(-1)?.options?.signal?.aborted).toBe(false);
    deps.advance(1);
    expect(await pending).toMatchObject({ code: 1, stderr: expect.stringContaining('Usage refresh did not finish in time.') });
    expect(calls.at(-1)?.options?.signal?.aborted).toBe(true);
    gate.release(collectOk(deps.now().getTime()));
  });

  it('joins the first refresh of a new home to its worker and queue', async () => {
    let source = '';
    let key = '';
    const { deps, calls } = await setup({
      tasks: ({ args }) => {
        source = args[2] ?? '';
        key = source.replace('factory-', 'factory:') + ':B-1';
        return tokenmeterSyncRun();
      },
      status: () => ok(currentTokenmeterRun((meter) => ({ ...meter, data: {
        ...meter.data, collect: { ...meter.data.collect, at: deps.now().getTime() },
        estimates: [{ ...meter.data.estimates[0], key }],
        queue_by_source: [{ ...meter.data.queue_by_source[0], source, count: 1 }],
      } }))),
    });
    deps.files.delete(homeTagFileOf(layout));
    deps.seed(boardPath, boardText([itemRecord('B-1', { title: 'New task', lane: 'alpha', stage: 'build' })]));
    expect((await boardCommand(deps, refresh)).code).toBe(0);
    const tag = deps.files.get(homeTagFileOf(layout))?.trim();
    expect(tag).toMatch(/^[0-9a-f]{8}$/);
    expect(source).toBe(`factory-${tag}`);
    expect(key).toBe(`factory:${tag}:B-1`);
    expect(JSON.parse(calls[0]?.options?.input ?? '{}')).toEqual({
      windows: [], open: [{ key, tags: { stage: 'build', project: 'web' } }],
    });
    const shown = await boardCommand(deps, ['board', ...target]);
    expect(shown.stdout).toMatch(/alpha +New task +unknown +\S+ +6%/);
    expect(shown.stdout).toContain('Queue: 1 item, likely 9-17% of 7d');
    expect(argsOf(calls)).toEqual([['tasks', 'sync-source', source, '--data-dir', data], collectArgs, statusArgs]);
  });

  it('shows fresh cells after a burst and 16 idle minutes without a board write', async () => {
    let collectedAt = 0;
    let sent = '';
    let published = '';
    const { deps, calls } = await setup({
      tasks: ({ options }) => { sent = options?.input ?? ''; return tokenmeterSyncRun(); },
      collect: () => { collectedAt = deps.now().getTime(); published = sent; return collectOk(collectedAt); },
      status: () => ok(currentTokenmeterRun((meter) => ({ ...meter, data: {
        ...meter.data, collect: { ...meter.data.collect, at: collectedAt },
        estimates: published.includes('"stage":"review"') ? meter.data.estimates : [],
      } }))),
    });
    expect((await boardCommand(deps, refresh)).code).toBe(0);
    for (const [title, stage] of [['First change', 'plan'], ['Second change', 'build'], ['Latest change', 'review']] as const) {
      deps.seed(boardPath, boardText([itemRecord('B-1', { title, lane: 'alpha', stage })]));
      deps.advance(1_000);
    }
    deps.advance(16 * minute);
    const before = await boardCommand(deps, ['board', ...target]);
    expect(before.stdout).toMatch(/alpha +Latest change +unknown +\S+ +\? +web/);
    expect((await boardCommand(deps, refresh)).code).toBe(0);
    const filesBeforeRead = new Map(deps.files);
    const after = await boardCommand(deps, ['board', ...target]);
    expect(after.stdout).toMatch(/alpha +Latest change +unknown +\S+ +6%/);
    expect(deps.files).toEqual(filesBeforeRead);
    expect(argsOf(calls)).toEqual([syncArgs, collectArgs, statusArgs, syncArgs, collectArgs, statusArgs]);
  });
});
