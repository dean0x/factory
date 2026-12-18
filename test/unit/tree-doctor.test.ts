import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { runActionTree } from '../../src/commands/tree-run.js';
import type { CoreConfig, LinkConfig } from '../../src/config/schema.js';
import { ok } from '../../src/core/result.js';
import { env, guardIds, maxDisplayWidth, treeLimits, treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, registerRoot, withFsWatch, type FakeOptions } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { seedGuardedHome } from '../helpers/guarded-node.js';
import { inspectConfig, runDoctor, runInit } from '../helpers/package-registry.js';
import { seedConfig } from '../helpers/sample-config.js';

const ROOT = '/nodes/root';
const BRANCH = '/nodes/branch';
const LEAF = '/nodes/leaf';
const SIBLING = '/nodes/sibling';
const DECOY = '/nodes/decoy';
const link = (id: string, home: string): LinkConfig => ({ id, address: `file://${home}` });
const BRANCH_LINK = link('branch', BRANCH);
const SIBLING_LINK = link('sibling', SIBLING);
const LEAF_LINK = link('leaf', LEAF);

const setup = async (options: FakeOptions = {}) => {
  const git = gitHandler({});
  const deps = createFakeDeps({ cwd: ROOT, ...options, env: { PATH: '/bin', XDG_STATE_HOME: '/state' }, run: git.handler });
  const seed = async (home: string, id: string, layer: number, children: readonly LinkConfig[], patch: Partial<CoreConfig> = {}) => {
    const init = await runInit(deps, {
      home, name: id, layer: String(layer), yes: true, ownerName: 'Alex', ownerGithub: undefined, projects: [], recipe: undefined, approval: [],
    });
    expect(init.ok).toBe(true);
    const config = await inspectConfig(deps, home);
    if (config.kind !== 'valid') throw new Error('Expected a valid fixture');
    seedConfig(deps, home, { ...config.value, core: { ...config.value.core, children: [...children], ...patch } });
    return config.value;
  };
  await seed(ROOT, 'root', 3, [BRANCH_LINK, SIBLING_LINK]);
  await seed(BRANCH, 'branch', 2, [LEAF_LINK]);
  await seed(LEAF, 'leaf', 1, []);
  await seed(SIBLING, 'sibling', 2, []);
  return { ...deps, env: { ...deps.env, ...options.env } };
};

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

const patchNode = async (deps: Awaited<ReturnType<typeof setup>>, home: string, patch: (core: CoreConfig) => CoreConfig) => {
  const config = await inspectConfig(deps, home);
  if (config.kind !== 'valid') throw new Error('Expected a valid fixture');
  seedConfig(deps, home, { ...config.value, core: patch(config.value.core) });
  return { ...config.value, core: patch(config.value.core) };
};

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

  it('puts the verdict, machine checks, and indented node results in order', async () => {
    const output = await cli(await setup());
    const lines = output.stdout.trimEnd().split('\n');
    expect(lines[0]).toMatch(/root.*layer 3.*\d+ ok, \d+ warn, \d+ fail, \d+ not reached/);
    const machine = lines.indexOf('Machine');
    const root = lines.findIndex((line) => line.includes('root  layer 3'));
    const branch = lines.findIndex((line) => line.includes('  branch  layer 2'));
    expect(machine).toBeGreaterThan(0);
    expect(root).toBeGreaterThan(machine);
    expect(branch).toBeGreaterThan(root);
    expect(lines.slice(root + 1, branch).every((line) => /^\[(warn|FAIL)\] /.test(line))).toBe(true);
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
    const deps = await setup();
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
