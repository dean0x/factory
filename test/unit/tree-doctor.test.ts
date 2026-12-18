import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { runActionTree, type TreeAction } from '../../src/commands/tree-run.js';
import type { CoreConfig } from '../../src/config/schema.js';
import { readHomeIndex } from '../../src/core/home-index.js';
import { ok } from '../../src/core/result.js';
import { checkIds, env, guardIds, maxDisplayWidth, treeLimits, treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, registerRoot, withFsWatch } from '../helpers/fake-deps.js';
import { seedGuardedHome } from '../helpers/guarded-node.js';
import { runDoctor } from '../helpers/package-registry.js';
import { BRANCH, DECOY, LEAF, ROOT, SIBLING, link, patchNode, setup } from '../helpers/tree.js';

const treeLimitOverride = vi.hoisted((): { maxLines?: number } => ({}));
vi.mock('../../src/names.js', async (importOriginal) => {
  const names = await importOriginal<typeof import('../../src/names.js')>();
  return {
    ...names,
    treeLimits: {
      ...names.treeLimits,
      get maxLines() { return treeLimitOverride.maxLines ?? names.treeLimits.maxLines; },
    },
  };
});

const cli = async (deps: Parameters<typeof runCli>[1], ...args: readonly string[]) => {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(['doctor', '--tree', ...args], deps, {
    isTTY: false,
    stdout: async (text) => { stdout += text; },
    stderr: async (text) => { stderr += text; },
  });
  return { exitCode, stdout, stderr };
};

interface DoctorCheck {
  readonly id: string;
  readonly level: string;
}
interface NodeRow {
  readonly id: string;
  readonly home: string;
  readonly layer: number;
  readonly depth: number;
  readonly state: string;
  readonly result: null | { readonly checks: readonly DoctorCheck[] };
}
const documentOf = async (deps: Parameters<typeof cli>[0]) => {
  const output = await cli(deps, '--json');
  expect(output.stderr).toBe('');
  expect(output.stdout).not.toBe('');
  return { ...output, doc: JSON.parse(output.stdout) as { readonly nodes: readonly NodeRow[]; readonly machine: readonly DoctorCheck[] } };
};

const machineId = (id: string): boolean => /^(index|tools|agent-version|proxy-env|proxy)(:|$)/.test(id);
const withProxy = (core: CoreConfig): CoreConfig => ({
  ...core,
  session: { ...core.session, proxy: 'local' },
  proxies: [{ id: 'local', base_url: 'http://127.0.0.1:8787/v1', health: '/health', on_fail: 'stop' }],
});

const readsText = (method: string): boolean => ['readText', 'readTextLimited', 'digestFile'].includes(method);

describe('doctor --tree', () => {
  it('walks config links depth first in config order, even without a child report', async () => {
    const { doc } = await documentOf(await setup());
    expect(doc).toMatchObject({ schema: 'factory.doctor-tree/v1', home: ROOT, omitted: 0 });
    expect(doc.nodes).toMatchObject([
      { id: 'root', depth: 0, layer: 3, home: ROOT },
      { id: 'branch', depth: 1, layer: 2, home: BRANCH },
      { id: 'leaf', depth: 2, layer: 1, home: LEAF },
      { id: 'sibling', depth: 1, layer: 2, home: SIBLING },
    ]);
    expect(doc.nodes.every((row) => row.result !== null)).toBe(true);
  });

  it('matches every node result to doctor for that home, without the machine checks or their counts', async () => {
    const deps = await setup();
    const { doc, exitCode } = await documentOf(deps);
    expect(exitCode).toBe(0);
    expect(doc).toMatchObject({ ok: true, summary: { fail: 0, notReached: 0 } });
    expect(doc.machine.map(({ id }) => id)).toEqual(['index', 'proxy-env', 'proxy', 'tools', 'agent-version']);
    for (const row of doc.nodes) {
      const single = await runDoctor(deps, { home: row.home });
      if (!single.ok) throw new Error(single.error.message);
      const all = single.value.json['checks'] as readonly DoctorCheck[];
      const checks = all.filter(({ id }) => !machineId(id));
      const count = (level: string) => checks.filter((check) => check.level === level).length;
      expect(row.result).toEqual({
        schema: 'factory.doctor/v1', home: row.home, ok: true, checks,
        summary: { ok: count('ok'), warn: count('warn'), fail: 0 },
      });
      expect(Object.keys(row).sort()).toEqual(['depth', 'exitCode', 'home', 'id', 'layer', 'reason', 'result', 'state']);
    }
  });

  it('puts the verdict, machine checks, and indented node results in order with only warn and fail details', async () => {
    const deps = await setup();
    deps.dirs.delete(`${LEAF}/.factory/.git`);
    const { doc } = await documentOf(deps);
    const output = await cli(deps);
    const lines = output.stdout.trimEnd().split('\n');
    expect(lines[0]).toMatch(/root.*layer 3.*\d+ ok, \d+ warn, 1 fail, 0 not reached/);
    expect(lines[1]).toBe('Machine');
    let at = 2 + doc.machine.length;
    for (const row of doc.nodes) {
      const checks = row.result?.checks ?? [];
      const counts = ['ok', 'warn', 'fail'].map((level) => `${checks.filter((check) => check.level === level).length} ${level}`);
      expect(lines[at]).toBe(`${'  '.repeat(row.depth)}${row.id}  layer ${row.layer}  ${row.state}  ${counts.join(', ')}`);
      at += 1;
      for (const check of checks.filter(({ level }) => level !== 'ok')) {
        const prefix = check.level === 'fail' ? '[FAIL]' : '[warn]';
        expect(lines[at]).toContain(`${prefix} ${'  '.repeat(row.depth + 1)}${check.id}  `);
        at += 1;
      }
    }
    expect(lines).toHaveLength(at);
  });

  it('runs each machine probe once across three nodes and checks each distinct health URL once', async () => {
    const deps = await setup({ fetch: () => ok({ status: 200 }) });
    await patchNode(deps, ROOT, (core) => ({ ...withProxy(core), children: [link('branch', BRANCH)] }));
    await patchNode(deps, BRANCH, (core) => {
      const proxied = withProxy(core);
      return { ...proxied, proxies: proxied.proxies.map((proxy) => ({ ...proxy, base_url: `${proxy.base_url}/` })) };
    });
    await patchNode(deps, LEAF, (core) => {
      const proxied = withProxy(core);
      return { ...proxied, proxies: proxied.proxies.map((proxy) => ({ ...proxy, health: '/ready' })) };
    });
    for (const tool of ['tmux', 'claude', 'gh']) deps.seed(`/bin/${tool}`, '');
    const stats: string[] = [];
    const before = deps.calls.length;
    const { doc } = await documentOf(withFsWatch(deps, (method, path) => { if (method === 'stat') stats.push(path); }));
    expect(doc.nodes.map(({ id }) => id)).toEqual(['root', 'branch', 'leaf']);
    expect(stats.filter((path) => path === layoutOf(SIBLING).configFile)).toHaveLength(1);
    expect(stats.filter((path) => path === '/bin/gh')).toHaveLength(1);
    const calls = deps.calls.slice(before);
    expect(calls.filter(({ command }) => command === 'tmux')).toHaveLength(1);
    expect(calls.filter(({ command }) => command === 'claude')).toHaveLength(1);
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health', 'http://127.0.0.1:8787/v1/ready']);
    expect(doc.machine.filter(({ id }) => id === 'proxy:local')).toHaveLength(2);
  });

  it('uses the path checked by the parent probe for the child row', async () => {
    const deps = await setup();
    const alias = '/nodes/branch-alias';
    deps.seedDir(alias);
    await patchNode(deps, ROOT, (core) => ({ ...core, children: [link('branch', alias), link('sibling', SIBLING)] }));
    const resolveAlias = vi.fn(async () => ok(SIBLING)).mockResolvedValueOnce(ok(BRANCH));
    const realpath: typeof deps.fs.realpath = (path) => path === alias ? resolveAlias() : deps.fs.realpath(path);

    const { doc, exitCode } = await documentOf({ ...deps, fs: { ...deps.fs, realpath } });
    const root = doc.nodes.find(({ id }) => id === 'root');
    expect(root?.result?.checks.find(({ id }) => id === checkIds.children)).toMatchObject({
      level: 'ok', text: '2 children answer, all on layer 2',
    });
    expect.soft(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ home: BRANCH, exitCode: 0 });
    expect(resolveAlias).toHaveBeenCalledTimes(1);
    expect(exitCode).toBe(0);
  });

  it('shares machine checks and applies the proxy policy of each node to its verdict', async () => {
    const fetch = vi.fn(() => ok({ status: 503 }));
    const deps = await setup({ fetch });
    const branch = await patchNode(deps, BRANCH, withProxy);
    seedGuardedHome(deps, BRANCH, { config: branch, origin: 'own', off: [guardIds.proxy] });
    await patchNode(deps, SIBLING, withProxy);
    const { doc, exitCode } = await documentOf(deps);
    expect(fetch.mock.calls).toEqual([['http://127.0.0.1:8787/v1/health']]);
    expect(doc.machine.filter((check) => check.id === 'proxy:local')).toMatchObject([{ level: 'fail' }]);
    for (const id of ['index', 'tools', 'agent-version', 'proxy-env']) {
      expect(doc.machine.filter((check) => check.id === id)).toHaveLength(1);
    }
    expect(doc.nodes.find((row) => row.id === 'branch')?.state).toBe('warn');
    expect(doc.nodes.find((row) => row.id === 'sibling')?.state).toBe('fail');
    expect(exitCode).toBe(1);
    const single = await runDoctor(deps, { home: BRANCH });
    expect(single.ok && single.value.json['checks']).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'proxy:local', level: 'warn' })]));
    if (!single.ok) return;
    const checks = single.value.json['checks'] as readonly DoctorCheck[];
    expect(doc.nodes.find((row) => row.id === 'branch')?.result?.checks).toEqual(checks.filter((check) => !machineId(check.id)));
  });

  it('does not walk below a child whose own proxy policy fails', async () => {
    const deps = await setup({ fetch: () => ok({ status: 503 }) });
    await patchNode(deps, BRANCH, withProxy);
    const { doc, exitCode } = await documentOf(deps);
    expect(doc.nodes).toMatchObject([
      { id: 'root' },
      { id: 'branch', state: 'fail', exitCode: 1 },
      { id: 'branch', state: 'not reached', reason: treeReasons.notReached, result: null },
      { id: 'sibling' },
    ]);
    expect(exitCode).toBe(1);
  });

  it('refuses an unregistered child before a local read, skips its subtree, and checks its sibling', async () => {
    const deps = await setup({ fetch: () => ok({ status: 200 }) });
    await patchNode(deps, BRANCH, withProxy);
    const index = '/state/factory/homes.json';
    const list = JSON.parse(deps.files.get(index) ?? '{}') as { homes: { home: string }[] };
    deps.seed(index, JSON.stringify({ ...list, homes: list.homes.filter((entry) => entry.home !== BRANCH) }));
    const reads: string[] = [];
    const { doc, exitCode } = await documentOf(withFsWatch(deps, (method, path) => { if (readsText(method)) reads.push(path); }));
    expect(doc.nodes).toMatchObject([
      { id: 'root' },
      { id: 'branch', state: 'refused', exitCode: 4, result: null, reason: treeReasons.unregistered },
      { id: 'branch', state: 'not reached', exitCode: 1, result: null, reason: treeReasons.notReached },
      { id: 'sibling' },
    ]);
    expect(exitCode).toBe(4);
    expect(reads).not.toContain(layoutOf(BRANCH).localConfigFile);
    expect(reads).not.toContain(layoutOf(LEAF).configFile);
    expect(deps.fetched).toEqual([]);
  });

  it.each(['list entry has another id', 'marker is missing'] as const)(
    'refuses a child before a local read when its %s',
    async (fault) => {
      const deps = await setup();
      const branch = layoutOf(BRANCH);
      if (fault === 'list entry has another id') {
        const index = '/state/factory/homes.json';
        const entries = await readHomeIndex(deps, index);
        if (!entries.ok) throw new Error(entries.error);
        const homes = entries.value.map((entry) => entry.home === BRANCH ? { ...entry, id: 'other' } : entry);
        deps.seed(index, JSON.stringify({ schema: 1, homes }));
      } else {
        deps.files.delete(branch.nodeJson);
      }
      const reads: string[] = [];

      const { doc, exitCode } = await documentOf(withFsWatch(deps, (method, path) => { if (readsText(method)) reads.push(path); }));
      expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({
        state: 'refused', exitCode: 4, reason: treeReasons.registrationRefused, result: null,
      });
      expect(exitCode).toBe(4);
      expect(reads).not.toContain(branch.localConfigFile);
    },
  );

  it('takes the higher exit code of a failed node and a node with no local file', async () => {
    const deps = await setup();
    deps.files.delete(layoutOf(BRANCH).localConfigFile);
    deps.dirs.delete(`${SIBLING}/.factory/.git`);
    const { doc, exitCode } = await documentOf(deps);
    expect(doc.nodes).toMatchObject([
      { id: 'root', exitCode: 0 },
      { id: 'branch', exitCode: 2, reason: treeReasons.configInvalid, result: null },
      { id: 'branch', exitCode: 1, state: 'not reached', reason: treeReasons.notReached },
      { id: 'sibling', exitCode: 1, state: 'fail' },
    ]);
    expect(exitCode).toBe(2);
  });

  it('allows doctor in a session and returns the highest node code', async () => {
    const deps = await setup({ env: { [env.session]: 'root', [env.home]: ROOT } });
    expect((await documentOf(deps)).exitCode).toBe(0);
    deps.files.delete(layoutOf(LEAF).localConfigFile);
    const { doc, exitCode } = await documentOf(deps);
    expect(exitCode).toBe(2);
    expect(doc.nodes.find(({ id }) => id === 'leaf')).toMatchObject({ exitCode: 2, reason: treeReasons.configInvalid });
  });

  it('refuses a child before its config is read when its state folder has a group write bit', async () => {
    const deps = await setup();
    const path = layoutOf(BRANCH);
    deps.modes.set(path.stateDir, 0o770);
    const reads: string[] = [];
    const { doc, exitCode } = await documentOf(withFsWatch(deps, (method, name) => { if (readsText(method)) reads.push(name); }));
    expect(doc.nodes.find((row) => row.id === 'branch')).toMatchObject({ state: 'refused', reason: treeReasons.targetWritable });
    expect(exitCode).toBe(4);
    expect(reads).not.toContain(path.configFile);
  });

  it('refuses a child whose owner does not match the root', async () => {
    const deps = await setup();
    await patchNode(deps, BRANCH, (core) => ({ ...core, owner: { ...core.owner, display: 'Sam' } }));
    const { doc, exitCode } = await documentOf(deps);
    expect(doc.nodes.find((row) => row.id === 'branch')).toMatchObject({ state: 'refused', reason: treeReasons.otherOwner });
    expect(doc.nodes.some((row) => row.id === 'leaf')).toBe(false);
    expect(exitCode).toBe(4);
  });

  it('caps the displayed lines and includes a cut line in the cap', async () => {
    const node = { id: 'root', layer: 1 };
    const output = await runActionTree(createFakeDeps(), {
      schema: 'factory.doctor-tree/v1',
      root: { home: ROOT, node },
      trust: async () => ok(ROOT),
      run: async () => ok({
        node, children: [], state: 'warn', exitCode: 0, result: {}, counts: '0 ok, 1 warn, 0 fail',
        lines: Array.from({ length: treeLimits.maxLines }, () => ({ level: 'warn', text: 'A check failed.' })),
      }),
    });
    expect(output.lines).toHaveLength(treeLimits.maxLines);
    expect(output.lines.at(-1)?.text).toBe(`more than ${treeLimits.maxLines} lines: 3 rows are not shown`);
  });

  it('counts rows past the JSON cap in the human cut line too', async () => {
    const node = { id: 'root', layer: 2 };
    const links = Array.from({ length: treeLimits.maxLines }, (_, index) => link(`child-${index}`, BRANCH));
    const output = await runActionTree(createFakeDeps(), {
      schema: 'factory.doctor-tree/v1', root: { home: ROOT, node },
      trust: async () => ({ ok: false, error: { reason: treeReasons.targetLink, exitCode: 4 } }),
      run: async () => ok({ node, children: links, state: 'ok', exitCode: 0, result: {}, counts: '', lines: [] }),
    });
    const rows = 1 + 2 * links.length;
    expect(output.json['omitted']).toBe(rows - treeLimits.maxLines);
    expect(output.lines).toHaveLength(treeLimits.maxLines);
    expect(output.lines.at(-1)?.text).toContain(`${rows + 2 - treeLimits.maxLines} rows are not shown`);
    expect(output.exitCode).toBe(4);
  });

  it('cleans a child check to one line within the width cap, including the status symbol', async () => {
    const deps = await setup();
    const list = async (path: string) => path === BRANCH ? failure(`first\nsecond ${'Z'.repeat(maxDisplayWidth)}`) : deps.fs.list(path);
    const { stdout, stderr } = await cli({ ...deps, fs: { ...deps.fs, list } });
    expect(stderr).toBe('');
    const lines = stdout.split('\n');
    expect(lines.some((line) => line.includes('temp-folder') && line.includes('first second'))).toBe(true);
    expect(lines.every((line) => [...line].length <= maxDisplayWidth)).toBe(true);
  });

  it('contains a fault in one node and keeps the sibling result', async () => {
    const deps = await setup();
    const message = `fault\n${'Z'.repeat(maxDisplayWidth * 2)}`;
    const noisy = withFsWatch(deps, (method, path) => {
      if (method === 'list' && path === BRANCH) throw new Error(message);
    });
    const { doc, exitCode, stdout } = await documentOf(noisy);
    expect(doc.nodes.find((row) => row.id === 'branch')?.state).toBe('fail');
    expect(doc.nodes.at(-1)?.id).toBe('sibling');
    expect(stdout).not.toContain(message.slice(0, 80));
    expect(exitCode).toBe(1);
  });

  it('does not write files, change modes, or use a report to pick a target, even in a session', async () => {
    const deps = await setup({ env: { [env.session]: 'root', [env.home]: ROOT } });
    registerRoot(deps, DECOY, 'decoy');
    const report = layoutOf(BRANCH).reportFile;
    deps.seed(report, JSON.stringify({ children: [link('decoy', DECOY)] }));
    deps.modes.set(layoutOf(BRANCH).localConfigFile, 0o644);
    const files = [...deps.files];
    const modes = [...deps.modes];
    const { doc } = await documentOf(deps);
    expect(doc.nodes.map((row) => row.id)).toEqual(['root', 'branch', 'leaf', 'sibling']);
    expect([...deps.files]).toEqual(files);
    expect([...deps.modes]).toEqual(modes);
  });
});

describe('runActionTree: incomplete runs with successful nodes', () => {
  const runSuccessfulTree = (machine: NonNullable<TreeAction<object>['machine']> = async () => []) =>
    runActionTree(createFakeDeps(), {
      schema: 'factory.doctor-tree/v1',
      root: { home: ROOT, node: { id: 'root', layer: 2 } },
      trust: async () => ok(BRANCH),
      run: async ({ home }) => ok({
        ...(home === ROOT
          ? { node: { id: 'root', layer: 2 }, children: [link('branch', BRANCH)] }
          : { node: { id: 'branch', layer: 1 }, children: [] }),
        state: 'ok', exitCode: 0, result: {}, counts: '', lines: [],
      }),
      machine,
    });
  const successfulRows = [{ id: 'root', state: 'ok', exitCode: 0 }, { id: 'branch', state: 'ok', exitCode: 0 }];

  it('returns exit 1 when a machine check fails', async () => {
    const output = await runSuccessfulTree(async () => [{ id: 'tools', level: 'fail', text: 'Tools are not ready.' }]);
    expect(output.json).toMatchObject({ ok: false, nodes: successfulRows, omitted: 0 });
    expect(output.exitCode).toBe(1);
  });

  it('returns exit 1 and one failed machine row when the machine check throws', async () => {
    const output = await runSuccessfulTree(async () => { throw new Error('The machine check threw.'); });
    expect(output.json).toMatchObject({ ok: false, nodes: successfulRows, omitted: 0, machine: [{ level: 'fail' }] });
    expect(output.exitCode).toBe(1);
  });

  it('returns a nonzero exit when successful node rows do not fit', async () => {
    // At the production caps, successful visits cannot fill the row list.
    treeLimitOverride.maxLines = 1;
    try {
      const output = await runSuccessfulTree();
      expect(output.json).toMatchObject({
        ok: false, nodes: successfulRows.slice(0, 1), omitted: 1, machine: [],
        summary: { ok: 2, warn: 0, fail: 0, notReached: 0 },
      });
      expect(output.exitCode).toBeGreaterThanOrEqual(1);
    } finally {
      delete treeLimitOverride.maxLines;
    }
  });
});
