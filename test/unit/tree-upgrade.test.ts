import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { isRecord } from '../../src/migrate/inspect.js';
import { env, guardIds, maxDisplayWidth, reportLimits, schemaIds, treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { createFakeDeps, registerRoot, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { GUARD_STORE, guardStoreText, seedGuardedHome, withFirstConfigReadFault } from '../helpers/guarded-node.js';
import { currentSpec, inspectConfig, runUpgrade } from '../helpers/package-registry.js';
import { seedConfig } from '../helpers/sample-config.js';
import { schema1Doc, seedSchema1Node } from '../helpers/schema1.js';
import { BRANCH, DECOY, LEAF, LEAF_LINK, ROOT, SIBLING, link, setup } from '../helpers/tree.js';

const INDEX = '/state/factory/homes.json';
const SETTINGS = '/.claude/settings.local.json';

const cli = async (deps: FakeDeps, ...args: readonly string[]) => {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(['upgrade', '--tree', ...args], deps, {
    isTTY: deps.stdoutIsTTY,
    stdout: async (text) => { stdout += text; },
    stderr: async (text) => { stderr += text; },
  });
  return { exitCode, stdout, stderr };
};

interface Row {
  readonly id: string;
  readonly state: string;
  readonly result: null | { readonly backup: string | null; readonly hookSettings: readonly string[] };
}
const documentOf = async (deps: FakeDeps, ...args: readonly string[]) => {
  const output = await cli(deps, '--json', ...args);
  expect(output.stderr).toBe('');
  expect(output.stdout).not.toBe('');
  return { ...output, doc: JSON.parse(output.stdout) as { readonly nodes: readonly Row[] } };
};
const snapshot = (deps: FakeDeps, prefix = '') => ({
  files: [...deps.files].filter(([path]) => path.startsWith(prefix)).sort(),
  modes: [...deps.modes].filter(([path]) => path.startsWith(prefix)).sort(),
});
const stateOld = (deps: FakeDeps, home: string) => deps.seed(layoutOf(home).stateGitignoreFile, 'state/\nlocks/\nbackups/\n');
const withoutEntry = (deps: FakeDeps, home: string) => {
  const index = JSON.parse(deps.files.get(INDEX) ?? '') as { homes: { home: string }[] };
  deps.seed(INDEX, JSON.stringify({ ...index, homes: index.homes.filter((entry) => entry.home !== home) }));
};
const readsText = (method: string) => ['readText', 'readTextLimited', 'digestFile'].includes(method);
const oldSettings = (deps: FakeDeps, path: string) => deps.seed(path, JSON.stringify({ hooks: { SessionStart: ownSettingsEntries.hooks.SessionStart } }));

const seedOld = (deps: FakeDeps, home: string, id: string) => {
  const { owner } = schema1Doc();
  seedSchema1Node(deps, home, { ...schema1Doc(), node: { id, role: 'coordinator' }, owner: { ...owner, display: 'Alex' } });
};

const legacyTree = () => {
  const git = gitHandler();
  const deps = createFakeDeps({ cwd: ROOT, env: { PATH: '/bin', XDG_STATE_HOME: '/state' }, run: git.handler });
  seedOld(deps, ROOT, 'root');
  seedOld(deps, LEAF, 'leaf');
  registerRoot(deps, ROOT, 'root', [], 'own');
  registerRoot(deps, LEAF, 'leaf', [], 'own');
  return deps;
};

const specWithMigratedChild = () => {
  // The first real migration makes only layer 1 nodes. A test migration can add a child.
  const migration = currentSpec.config.migrations[0];
  if (migration === undefined) throw new Error('Expected a config migration');
  return {
    ...currentSpec,
    config: { ...currentSpec.config, migrations: [{ from: migration.from, to: migration.to, apply: (raw: unknown) => {
      const result = migration.apply(raw);
      if (!result.ok || !isRecord(result.value) || !isRecord(result.value['node'])) return failure('Expected a migrated node');
      const node = result.value['node'];
      return node['id'] === 'root' ? ok({ ...result.value, node: { ...node, layer: 2 }, children: [LEAF_LINK] }) : result;
    } }] },
  };
};

describe('upgrade --tree', () => {
  it('returns one tree document and a fixed refusal with no result for a linked child', async () => {
    const deps = await setup();
    const lstatInfo: FakeDeps['fs']['lstatInfo'] = async (path) => path === BRANCH ? ok({ kind: 'link' }) : deps.fs.lstatInfo(path);
    const reads: string[] = [];
    const linked = withFsWatch({ ...deps, fs: { ...deps.fs, lstatInfo } }, (method, path) => { if (readsText(method)) reads.push(path); });
    const { doc, exitCode } = await documentOf(linked);
    expect(exitCode).toBe(4);
    expect(doc).toMatchObject({ schema: 'factory.upgrade-tree/v1', home: ROOT, ok: false, machine: [], omitted: 0 });
    expect(doc.nodes).toMatchObject([
      { id: 'root', layer: 3, home: ROOT, depth: 0, exitCode: 0, reason: null, result: { schema: 'factory.upgrade/v1' } },
      { id: 'branch', layer: 2, home: null, depth: 1, exitCode: 4, state: 'refused', result: null, reason: treeReasons.targetLink },
      { id: 'branch', depth: 2, state: 'not reached', reason: treeReasons.notReached },
      { id: 'sibling', result: { schema: 'factory.upgrade/v1' } },
    ]);
    expect(reads).not.toContain(layoutOf(BRANCH).configFile);
  });

  it('never selects a node listed only in a child report', async () => {
    const deps = await setup();
    seedOld(deps, DECOY, 'decoy');
    registerRoot(deps, DECOY, 'decoy');
    const report = layoutOf(BRANCH).reportFile;
    deps.seed(report, JSON.stringify({
      schema: schemaIds.report, schemaVersion: reportLimits.schemaVersion, id: 'branch', layer: 2, factoryVersion: '1.0.0', cursor: null,
      workers: [], board: { states: [], statesOmitted: 0, fields: [] }, inProgress: [], requests: [], events: [],
      children: [{ ...link('decoy', DECOY), state: 'ok', reason: null, counts: null, age: null }],
    }));
    const before = snapshot(deps, DECOY);
    const calls: string[] = [];
    const watched = withFsWatch(deps, (_method, path) => { if (path === report) calls.push(path); });
    let doctor = '';
    await runCli(['doctor', '--tree', '--json'], watched, {
      isTTY: false, stdout: async (text) => { doctor += text; }, stderr: async () => undefined,
    });
    expect(JSON.parse(doctor)).toMatchObject({ nodes: [{ id: 'root' }, { id: 'branch' }, { id: 'leaf' }, { id: 'sibling' }] });
    const { doc } = await documentOf(watched, '--yes');
    expect(calls).toEqual([]);
    expect(doc.nodes.map(({ id }) => id)).toEqual(['root', 'branch', 'leaf', 'sibling']);
    expect(snapshot(deps, DECOY)).toEqual(before);
  });

  it('keeps a refused child intact and upgrades its sibling', async () => {
    const deps = await setup();
    deps.modes.set(layoutOf(BRANCH).stateDir, 0o770);
    stateOld(deps, BRANCH);
    stateOld(deps, SIBLING);
    const before = snapshot(deps, BRANCH);
    const { doc, exitCode } = await documentOf(deps, '--yes');
    expect(exitCode).toBe(4);
    expect(doc.nodes).toMatchObject([
      { id: 'root' }, { id: 'branch', state: 'refused', reason: treeReasons.targetWritable },
      { id: 'branch', state: 'not reached' }, { id: 'sibling', state: 'changed' },
    ]);
    expect(snapshot(deps, BRANCH)).toEqual(before);
  });

  it('stops at a failed id read during registration, even if the next read would work', async () => {
    const deps = await setup();
    stateOld(deps, BRANCH);
    const before = snapshot(deps, BRANCH);
    const { doc, exitCode } = await documentOf(withFirstConfigReadFault(deps, BRANCH), '--yes');
    expect(exitCode).toBe(1);
    expect(doc.nodes).toMatchObject([
      { id: 'root' }, { id: 'branch', state: 'fail', reason: treeReasons.configInvalid },
      { id: 'branch', state: 'not reached' }, { id: 'sibling', state: 'unchanged' },
    ]);
    expect(snapshot(deps, BRANCH)).toEqual(before);
  });

  it('does not register a schema 1 child or read its local file with yes', async () => {
    const deps = await setup();
    seedOld(deps, BRANCH, 'branch');
    withoutEntry(deps, BRANCH);
    const before = deps.files.get(INDEX);
    const reads: string[] = [];
    const { doc, exitCode } = await documentOf(withFsWatch(deps, (method, path) => { if (readsText(method)) reads.push(path); }), '--yes');
    expect(exitCode).toBe(4);
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'refused', reason: expect.stringContaining('factory upgrade --home <path>') });
    expect(deps.files.get(INDEX)).toBe(before);
    expect(reads).not.toContain(layoutOf(BRANCH).localConfigFile);
    const { stdout } = await cli(deps, '--yes');
    expect(stdout).toContain(treeReasons.unregistered);
  });

  it('does not register a schema 1 root named by the home flag with yes', async () => {
    const deps = legacyTree();
    withoutEntry(deps, ROOT);
    const before = snapshot(deps);
    const { exitCode, stderr } = await cli(deps, '--home', ROOT, '--yes');
    expect(exitCode).toBe(4);
    expect(stderr).toContain('factory upgrade --home <path>');
    expect(snapshot(deps)).toEqual(before);
  });

  it('upgrades the old parent before using the links from its new config', async () => {
    const deps = legacyTree();
    const configs = [layoutOf(ROOT).configFile, layoutOf(LEAF).configFile];
    const writes: string[] = [];
    const watched = withFsWatch(deps, (method, path) => { if (method.startsWith('writeText') && configs.includes(path)) writes.push(path); });
    const check = await runUpgrade(watched, { home: ROOT, dryRun: true, overwrite: [], yes: true }, specWithMigratedChild());
    expect(check.ok, JSON.stringify(check.ok ? null : check.error)).toBe(true);
    const result = await runUpgrade(watched, { home: ROOT, tree: true, dryRun: false, overwrite: [], yes: true }, specWithMigratedChild());
    expect(result.ok && result.value.json, JSON.stringify(result.ok ? result.value.json : result.error)).toMatchObject({ nodes: [{ id: 'root', state: 'changed' }, { id: 'leaf', state: 'changed' }] });
    expect(writes).toEqual(configs);
  });

  it('skips the subtree of an old child in a dry run', async () => {
    const deps = await setup();
    const root = await inspectConfig(deps, ROOT);
    if (root.kind !== 'valid') throw new Error('Expected a valid fixture');
    seedConfig(deps, ROOT, { ...root.value, core: { ...root.value.core, node: { id: 'root', layer: 2 }, children: [LEAF_LINK] } });
    expect((await deps.fs.remove(LEAF)).ok).toBe(true);
    seedOld(deps, LEAF, 'leaf');
    const before = snapshot(deps);
    const { doc, exitCode } = await documentOf(deps, '--dry-run', '--yes');
    expect(doc.nodes.slice(1)).toMatchObject([
      { id: 'leaf', state: 'changed', result: { dryRun: true, config: { from: 1, to: 2 } } },
      { id: 'leaf', state: 'not reached', result: null, reason: treeReasons.notReached },
    ]);
    expect(exitCode).toBe(1);
    expect(snapshot(deps)).toEqual(before);
  });

  it.each(['own', 'received'] as const)('refuses before home lookup in a session for a %s root', async (origin) => {
    const deps = await setup({ env: { [env.session]: 'root', [env.home]: ROOT } });
    registerRoot(deps, ROOT, 'root', [], origin);
    const before = snapshot(deps);
    const calls: string[] = [];
    const watched = withFsWatch(deps, (method) => { calls.push(method); });
    for (const args of [[], ['--dry-run'], ['--overwrite', 'safety']]) {
      const { exitCode, stderr } = await cli(watched, ...args);
      expect(exitCode).toBe(4);
      expect(stderr).toContain(treeReasons.sessionRefusal);
    }
    expect(calls).toEqual([]);
    expect(snapshot(deps)).toEqual(before);
  });

  it('rejects overwrite outside a session without any file change', async () => {
    const deps = await setup();
    const before = snapshot(deps);
    const { exitCode, stderr } = await cli(deps, '--overwrite', 'safety');
    expect(exitCode).toBe(2);
    expect(stderr).toContain(treeReasons.overwriteUsage);
    expect(snapshot(deps)).toEqual(before);
  });

  it('names how to give settings consent without a question or file change', async () => {
    const deps = await setup();
    const file = `${BRANCH}/coordinator${SETTINGS}`;
    oldSettings(deps, file);
    const prompt = vi.fn(async () => ok('y'));
    const before = snapshot(deps, BRANCH);
    const terminal = { ...deps, stdinIsTTY: true, stdoutIsTTY: true, prompt };
    const { doc } = await documentOf(terminal);
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'refused', reason: expect.stringContaining('--yes') });
    expect(prompt).not.toHaveBeenCalled();
    expect(snapshot(deps, BRANCH)).toEqual(before);
  });

  it('names how to accept changed setup text even when yes is set', async () => {
    const deps = await setup();
    const file = `${BRANCH}/setup/coordinator.md`;
    deps.seed(file, `${deps.files.get(file) ?? ''}\nA new instruction.\n`);
    const prompt = vi.fn(async () => ok('y'));
    const { doc } = await documentOf({ ...deps, stdinIsTTY: true, stdoutIsTTY: true, prompt }, '--yes');
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'refused', reason: expect.stringContaining('factory upgrade --home <path>') });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('uses the child guard record for the child setup text', async () => {
    const deps = await setup();
    const config = await inspectConfig(deps, BRANCH);
    if (config.kind !== 'valid') throw new Error('Expected a valid fixture');
    seedGuardedHome(deps, BRANCH, { config: config.value, origin: 'own', off: [guardIds.setupText] });
    const file = `${BRANCH}/setup/coordinator.md`;
    deps.seed(file, `${deps.files.get(file) ?? ''}\nA new instruction.\n`);
    const { exitCode, doc } = await documentOf(deps, '--yes');
    expect(exitCode).toBe(0);
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'changed' });
  });

  it('names settings already written if a later settings write fails', async () => {
    const deps = await setup();
    const copy = `${LEAF}/work-copies/web/alpha`;
    expect((await writeWorkerRecord(deps, LEAF, { id: 'alpha', project: 'web', branch: 'worker/alpha', workCopy: copy })).ok).toBe(true);
    const first = `${LEAF}/coordinator${SETTINGS}`;
    const last = `${copy}${SETTINGS}`;
    oldSettings(deps, first);
    oldSettings(deps, last);
    stateOld(deps, LEAF);
    const rename: FakeDeps['fs']['rename'] = async (from, to) => to === last ? failure('disk full') : deps.fs.rename(from, to);
    const { exitCode, doc } = await documentOf({ ...deps, fs: { ...deps.fs, rename } }, '--yes');
    expect(exitCode).toBe(1);
    expect(doc.nodes.find(({ id }) => id === 'leaf')).toMatchObject({
      state: 'fail', reason: treeReasons.upgradeFailed, result: { hookSettings: [first], backup: expect.stringMatching(/^\.factory\/backups\//) },
    });
  });

  it('does not put back an entry removed while an upgrade is in progress', async () => {
    const deps = await setup();
    stateOld(deps, BRANCH);
    const watched = withFsWatch(deps, (method, path) => {
      if (method.startsWith('writeText') && path === layoutOf(BRANCH).stateGitignoreFile) withoutEntry(deps, BRANCH);
    });
    const { doc } = await documentOf(watched, '--yes');
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'changed' });
    expect(deps.files.get(INDEX)).not.toContain(BRANCH);
  });

  it('names all changed settings files and previews the same files in a dry run', async () => {
    const deps = await setup();
    const copy = `${LEAF}/work-copies/web/alpha`;
    expect((await writeWorkerRecord(deps, LEAF, { id: 'alpha', project: 'web', branch: 'worker/alpha', workCopy: copy })).ok).toBe(true);
    const branchFile = `${BRANCH}/coordinator${SETTINGS}`;
    const leafFiles = [`${LEAF}/coordinator${SETTINGS}`, `${copy}${SETTINGS}`];
    for (const file of [branchFile, ...leafFiles]) oldSettings(deps, file);
    const before = snapshot(deps);
    const dry = await documentOf(deps, '--yes', '--dry-run');
    expect(snapshot(deps)).toEqual(before);
    const live = await documentOf(deps, '--yes');
    expect(live.exitCode).toBe(0);
    for (const { doc } of [dry, live]) {
      expect(doc.nodes.map((row) => row.result?.hookSettings)).toEqual([[], [branchFile], leafFiles, []]);
    }
    for (const file of [branchFile, ...leafFiles]) expect(deps.files.get(file)).toContain('idleCompaction');
  });

  it('skips a failed subtree, keeps its siblings, and retries only the old node with its own backup', async () => {
    const deps = await setup();
    for (const home of [BRANCH, SIBLING]) stateOld(deps, home);
    const first = await documentOf(withFailingWrites(deps, (path) => path === layoutOf(BRANCH).stateGitignoreFile), '--yes');
    expect(first.exitCode).toBe(1);
    expect(first.doc.nodes).toMatchObject([
      { id: 'root' }, { id: 'branch', state: 'fail', result: null }, { id: 'branch', state: 'not reached', reason: treeReasons.notReached },
      { id: 'sibling', state: 'changed', result: { backup: expect.stringMatching(/^\.factory\/backups\//) } },
    ]);
    const siblingBackup = first.doc.nodes.at(-1)?.result?.backup;
    expect(deps.dirs.has(`${SIBLING}/${siblingBackup}`)).toBe(true);
    deps.advance(1000);
    const again = await documentOf(deps, '--yes');
    expect(again.exitCode).toBe(0);
    expect(again.doc.nodes.map(({ state }) => state)).toEqual(['unchanged', 'changed', 'unchanged', 'unchanged']);
    const branchBackup = again.doc.nodes[1]?.result?.backup;
    expect(deps.dirs.has(`${BRANCH}/${branchBackup}`)).toBe(true);
  });

  it('keeps the mode of a group-readable child local file in a dry run', async () => {
    const deps = await setup();
    const local = layoutOf(BRANCH).localConfigFile;
    deps.modes.set(local, 0o640);
    const { exitCode, doc } = await documentOf(deps, '--dry-run');
    expect(exitCode).toBe(0);
    expect(doc.nodes.find(({ id }) => id === 'branch')?.result).not.toBeNull();
    expect(deps.modes.get(local)).toBe(0o640);
  });

  it('checks a current child owner before any settings, guard, list or file write', async () => {
    const deps = await setup({ os: 'darwin' });
    const config = await inspectConfig(deps, BRANCH);
    if (config.kind !== 'valid') throw new Error('Expected a valid fixture');
    seedConfig(deps, BRANCH, { ...config.value, core: { ...config.value.core, owner: { ...config.value.core.owner, display: 'Other owner' } } });
    deps.seed(GUARD_STORE, guardStoreText('branch', BRANCH.toUpperCase(), [], deps.now()));
    oldSettings(deps, `${BRANCH}/coordinator${SETTINGS}`);
    const before = snapshot(deps);
    const { doc, exitCode } = await documentOf(deps, '--yes');
    expect(exitCode).toBe(4);
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ reason: treeReasons.otherOwner, state: 'refused', result: null });
    expect(snapshot(deps)).toEqual(before);
  });

  it('does not copy a child failure into an error or hint and keeps the sibling row', async () => {
    const deps = await setup();
    const childText = `Bad child text\n${'X'.repeat(maxDisplayWidth)}`;
    const faulted = withFsWatch(deps, (method, path) => {
      if (method === 'readTextLimited' && path === layoutOf(BRANCH).localConfigFile) throw new Error(childText);
    });
    const { exitCode, stdout, stderr } = await cli(faulted);
    expect(exitCode).toBe(1);
    expect(stderr).toBe('');
    expect(stdout).toContain(treeReasons.unexpectedFailure);
    expect(stdout).toContain('sibling  layer 2');
    expect(stdout).not.toContain('Bad child text');
    expect(stdout.split('\n').every((line) => [...line].length <= maxDisplayWidth)).toBe(true);
  });
});
