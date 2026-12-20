import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { failure } from '../../src/cli/errors.js';
import { ok } from '../../src/core/result.js';
import { files, guardIds, privateFile, stateLock } from '../../src/names.js';
import { LAYOUT } from '../helpers/board-repo.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { exited, type FakeDeps } from '../helpers/fake-deps.js';
import { GUARD_STORE, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { tokenmeterRun, tokenmeterSyncRun } from '../helpers/tokenmeter-fake.js';
import { meterTag, withUsageMeter } from '../helpers/usage-meter.js';

const home = LAYOUT.home;
const key = (id: string) => `factory:${meterTag}:${id}`;
const syncArgs = ['tasks', 'sync-source', `factory-${meterTag}`];
const lockPath = join(LAYOUT.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
const add = ['item', 'add', '--title', 'A new item', '--field', 'priority=P1'];
const run = async (deps: FakeDeps, args: readonly string[]) => {
  const sink = captureSink();
  const code = await runCli(args[0] === 'status' ? args : [...args, '--home', home], {
    ...deps, warn: (message) => { sink.errors.push(`${message}\n`); },
  }, sink);
  return { code, stdout: sink.out.join(''), stderr: sink.errors.join('') };
};

describe('usage sync after board edits', () => {
  it.each([
    { action: 'add', args: add, fields: {}, open: [{ key: key('B-1'), tags: {} }, { key: key('B-2'), tags: { stage: 'ticket' } }] },
    { action: 'move', args: ['item', 'move', 'B-1', '--stage', 'planning'], fields: {}, open: [{ key: key('B-1'), tags: { stage: 'planning' } }] },
    { action: 'assign', args: ['item', 'update', 'B-1', '--field', 'lane=alpha'], fields: {}, open: [{ key: key('B-1'), tags: {} }] },
    { action: 'unassign', args: ['item', 'unassign', 'B-1'], fields: { lane: 'alpha' }, open: [{ key: key('B-1'), tags: {} }] },
    { action: 'close', args: ['item', 'close', 'B-1'], fields: {}, open: [] },
    { action: 'record', args: ['item', 'record', 'B-1', '--ref', '12', '--project', 'web'], fields: {}, open: [] },
  ])('sends the committed source once after $action, outside the state lock', async ({ args, fields, open, action }) => {
    const off = [guardIds.ownerGo];
    const config = withGuardsOff(sampleConfigWithBoard(), off);
    const repo = await boardNode({ board: boardText([itemRecord('B-1', fields)]), config });
    repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, home, off, repo.deps.now()));
    const atSync: { readonly commits: number; readonly locked: boolean }[] = [];
    const meter = withUsageMeter(inPane(repo.deps, '%0'), home, () => {
      atSync.push({ commits: repo.commits.length, locked: repo.deps.files.has(lockPath) });
      return tokenmeterSyncRun();
    });
    const deps = { ...meter.runtime, run: (command: string, argv: readonly string[], options?: Parameters<FakeDeps['run']>[2]) => {
      if (action === 'record' && command === 'gh') return Promise.resolve(exited(0, JSON.stringify({
        number: 12, state: 'MERGED', baseRefName: 'main', headRefName: 'worker/alpha',
        mergeCommit: { oid: 'a'.repeat(40) }, headRefOid: 'b'.repeat(40), mergedAt: '2030-01-01T12:00:00Z',
        isCrossRepository: false, url: 'https://github.com/acme/web/pull/12',
      })));
      return meter.runtime.run(command, argv, options);
    } };
    const result = await run(deps, args);
    expect(result.code, result.stderr).toBe(0);
    expect(atSync).toEqual([{ commits: 1, locked: false }]);
    expect(meter.calls.map(({ args: words }) => words)).toEqual([syncArgs]);
    expect(meter.calls[0]?.options?.input).toBe(JSON.stringify({ windows: [], open }));
  });

  it('uses the same custom program and data folder for the edit and the board read', async () => {
    const { deps } = await boardNode();
    const meter = withUsageMeter(deps, home, (args) => args[0] === 'tasks' ? tokenmeterSyncRun() : ok(tokenmeterRun()));
    const data = join('/', 'custom data');
    const target = ['--tokenmeter', meter.program, '--usage-data-dir', data];
    const runtime = { ...meter.runtime, env: { ...meter.runtime.env, PATH: '/bin' } };
    expect((await run(runtime, [...add, ...target])).code).toBe(0);
    expect((await run(runtime, ['board', ...target])).code).toBe(0);
    expect(meter.calls.map(({ command, args }) => [command, ...args])).toEqual([
      [meter.entry, ...syncArgs, '--data-dir', data], [meter.program, 'status', '--data-dir', data],
    ]);
  });

  it.each([
    ['--tokenmeter', 'relative/tool', 'Set --tokenmeter to tokenmeter or an absolute program path.'],
    ['--usage-data-dir', 'relative/data', 'Set --usage-data-dir to an absolute folder path.'],
  ] as const)('refuses an invalid %s before an item change', async (flag, value, hint) => {
    const repo = await boardNode();
    const result = await run(repo.deps, [...add, flag, value]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Invalid usage option.');
    expect(result.stderr).toContain(hint);
    expect(repo.commits).toHaveLength(0);
  });

  it.each([
    ['item', 'the flag --tokenmeter is not for factory item list'],
    ['worker', 'The usage options belong to new and stop only.'],
  ])('refuses sync options on %s list', async (command, message) => {
    const { deps } = await boardNode();
    const meter = withUsageMeter(deps, home);
    const result = await run(meter.runtime, [command, 'list', '--tokenmeter', meter.program]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain(`Run "factory ${command} --help".`);
    expect(meter.calls).toEqual([]);
  });

  it.each([
    ['no-op move', ['item', 'move', 'B-1', '--state', 'open'], 0, 0],
    ['no-op close', ['item', 'close', 'B-2'], 0, 0],
    ['title edit', ['item', 'update', 'B-1', '--title', 'New title'], 0, 1],
    ['refused edit', ['item', 'close', 'B-3'], 2, 0],
  ] as const)('does not sync a %s', async (_kind, args, code, commits) => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1'), itemRecord('B-2', { status: 'done' })]) });
    const meter = withUsageMeter(repo.deps, home);
    expect((await run(meter.runtime, args)).code).toBe(code);
    expect(repo.commits).toHaveLength(commits);
    expect(meter.calls).toEqual([]);
  });
});

describe('usage sync effects on command output', () => {
  it('shows only one note for a failed sync after a stale lock', async () => {
    const { deps } = await boardNode();
    const meter = withUsageMeter(deps, home, () => failure('unused meter fault'));
    deps.seed(join(LAYOUT.runtimeDir, `usage-sync${privateFile.lockSuffix}`), '');
    deps.advance(privateFile.lockStaleMs + 1);
    const result = await run(meter.runtime, add);
    expect(result.code).toBe(0);
    expect(meter.calls).toHaveLength(1);
    expect(result.stderr.trim().split('\n')).toEqual([expect.stringContaining('Cannot sync usage. Run factory usage refresh for details.')]);
  });

  it.each(['failure', 'late', 'busy', 'unsupported'] as const)('keeps exit and stdout if the sync is %s', async (outcome) => {
    const baseline = await run((await boardNode()).deps, [...add, '--json']);
    const { deps } = await boardNode();
    const meter = withUsageMeter(deps, home, (_args, options) => {
      if (outcome === 'late') {
        deps.advance(10_000);
        return new Promise((resolve) => options?.signal?.addEventListener('abort', () => resolve(failure('aborted')), { once: true }));
      }
      if (outcome === 'failure') return failure('unused meter fault');
      return ok(tokenmeterRun(() => ({ schema: 'tokenmeter.v1', ok: false, error: { code: 'lock_held' } }), 1));
    }, outcome === 'unsupported' ? '0.10.0' : '0.11.0');
    const result = await run(meter.runtime, [...add, '--json']);
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: baseline.stdout });
    if (outcome === 'unsupported') expect(meter.calls).toEqual([]);
    else {
      expect(meter.calls.map(({ args }) => args)).toEqual([syncArgs]);
      expect(meter.calls[0]?.options?.timeoutMs).toBe(10_000);
    }
    if (outcome === 'failure' || outcome === 'late') expect(result.stderr.trim().split('\n')).toEqual([expect.stringMatching(/sync/i)]);
    else expect(result.stderr).toBe('');
  });

  it('keeps exit and stdout and warns once when HEAD has no board file after an edit', async () => {
    const args = [...add, '--json'];
    const baseline = await run(withUsageMeter((await boardNode()).deps, home).runtime, args);
    const repo = await boardNode();
    const meter = withUsageMeter(repo.deps, home);
    const runtime: FakeDeps = { ...meter.runtime, run: async (command, argv, options) => {
      if (repo.commits.length > 0 && command === 'git' && argv.includes('ls-tree') && argv.at(-1) === files.board) return exited(0);
      return meter.runtime.run(command, argv, options);
    } };

    const result = await run(runtime, args);

    expect(baseline.code).toBe(0);
    expect(result).toEqual({
      code: 0, stdout: baseline.stdout,
      stderr: 'Cannot sync usage. Run factory usage refresh for details.\n',
    });
    expect(meter.calls).toEqual([]);
  });

  it.each([
    [['board'], [['status']]],
    [['worker', 'list'], []],
    [['status', '--usage'], [['status']]],
  ] as const)('keeps %j read-only with a supported meter', async (args, calls) => {
    const { deps } = await boardNode();
    const meter = withUsageMeter(deps, home, () => ok(tokenmeterRun()));
    expect((await run(meter.runtime, args)).code).toBe(0);
    expect(meter.calls.map((call) => call.args)).toEqual(calls);
  });
});
