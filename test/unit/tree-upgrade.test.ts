import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { isRecord } from '../../src/migrate/inspect.js';
import { claudeSettingKeys, env, guardIds, maxDisplayWidth, reportLimits, schemaIds, stateGuard, treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import * as upgradeSpec from '../../src/upgrade/spec.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { createFakeDeps, exited, registerRoot, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { GUARD_STORE, guardStoreText, seedGuardedHome, withFirstConfigReadFault } from '../helpers/guarded-node.js';
import { currentSpec, inspectConfig, runInit, runUpgrade } from '../helpers/package-registry.js';
import { seedConfig } from '../helpers/sample-config.js';
import { OLD_ROADMAPS_README, schema1Doc, seedSchema1Node } from '../helpers/schema1.js';
import { ACCEPTANCES } from '../helpers/setup-acceptance.js';
import { BRANCH, DECOY, LEAF, LEAF_LINK, ROOT, SIBLING, link, patchNode, setup } from '../helpers/tree.js';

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

const seedOld = (deps: FakeDeps, home: string, id: string, display = 'Alex') => {
  const { owner } = schema1Doc();
  seedSchema1Node(deps, home, { ...schema1Doc(), node: { id, role: 'coordinator' }, owner: { ...owner, display } });
};

const legacyTree = (childOwner = 'Alex') => {
  const files = { 'roadmaps/README.md': OLD_ROADMAPS_README };
  const git = gitHandler({ saves: Object.fromEntries([ROOT, LEAF, DECOY].map((home) => [layoutOf(home).stateDir, { files }])) });
  const deps = createFakeDeps({ cwd: ROOT, env: { PATH: '/bin', XDG_STATE_HOME: '/state' }, run: git.handler });
  seedOld(deps, ROOT, 'root');
  seedOld(deps, LEAF, 'leaf', childOwner);
  seedOld(deps, DECOY, 'descendant');
  registerRoot(deps, ROOT, 'root', [], 'own');
  registerRoot(deps, LEAF, 'leaf', [], 'own');
  registerRoot(deps, DECOY, 'descendant', [], 'own');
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
      if (node['id'] === 'root') return ok({ ...result.value, node: { ...node, layer: 3 }, children: [LEAF_LINK] });
      if (node['id'] === 'leaf') return ok({ ...result.value, node: { ...node, layer: 2 }, children: [link('descendant', DECOY)] });
      return result;
    } }] },
  };
};

const LONG_LEAF = `/nodes/${'long-'.repeat(24)}leaf`;
const setupLongLeaf = async () => {
  const deps = await setup();
  withoutEntry(deps, LEAF);
  expect((await runInit(deps, {
    home: LONG_LEAF, name: 'leaf', layer: '1', yes: true, ownerName: 'Alex', ownerGithub: undefined, projects: [], recipe: undefined, approval: [],
  })).ok).toBe(true);
  await patchNode(deps, BRANCH, (core) => ({ ...core, children: [link('leaf', LONG_LEAF)] }));
  return deps;
};

describe('upgrade --tree', () => {
  it.each(['late edit', 'dirty status', 'changed bytes', 'kept edit'])('checks child template notices: %s', async (edit) => {
    const deps = await setupLongLeaf();
    const dir = `${LONG_LEAF}/.factory`;
    const path = `${dir}/roadmaps/README.md`;
    const kept = edit === 'kept edit';
    const original = kept ? `${OLD_ROADMAPS_README}\nOwner note.\n` : OLD_ROADMAPS_README;
    const saved = kept || edit === 'late edit' ? original : 'Previously saved text.\n';
    deps.seed(path, original);
    const before = snapshot(deps, LONG_LEAF);
    const git = gitHandler({ saves: { [dir]: { files: { 'roadmaps/README.md': saved } } },
      hooksPath: { [dir]: `${dir}/.git/factory-guard` }, status: edit === 'dirty status' ? { [dir]: ' M roadmaps/README.md\0' } : {} });
    const tracked = { ...deps, run: async (command: string, args: readonly string[], options?: Parameters<FakeDeps['run']>[2]) => {
      if (command !== 'git' || args[1] !== dir) return deps.run(command, args, options);
      if (edit === 'late edit' && args.includes('status')) deps.seed(path, 'Late edit.\n');
      return git.handler({ command, args, cwd: options?.cwd, ...options });
    } };
    const spec = { ...currentSpec, templateFiles: currentSpec.templateFiles.map((file) => file.name === 'roadmaps-readme'
      ? { ...file, version: 3, bases: [file.text, OLD_ROADMAPS_README] } : file) };
    const mock = vi.spyOn(upgradeSpec, 'specFor').mockReturnValueOnce(spec);
    const { exitCode, stdout } = await cli(tracked, kept ? '--quiet' : '--yes');
    mock.mockRestore();
    expect(exitCode).toBe(kept ? 0 : 1);
    if (edit === 'late edit') {
      expect(deps.files.get(path)).toBe('Late edit.\n');
      expect(stdout).not.toContain('changed during the run');
      expect(stdout).toContain('leaf  layer 1  fail  Run "factory upgrade --home <path>" to check the upgrade failure.\n      leaf  layer 1  not reached');
      return;
    }
    expect(snapshot(deps, LONG_LEAF)).toEqual(before);
    const leaf = kept ? stdout : stdout.slice(stdout.indexOf('leaf  layer 1  fail'), stdout.indexOf('sibling  layer 2'));
    const gitPrefix = `git -C ${LONG_LEAF}/.factory --work-tree=.`;
    const command = kept ? `factory upgrade --home ${LONG_LEAF}`
      : `${gitPrefix} add -f -- roadmaps/README.md && ${gitPrefix} commit -m 'Keep my edit' -- roadmaps/README.md`;
    expect(leaf.split('\n').find((line) => line.includes('roadmaps/README.md'))).toContain(`Run "${command}"`);
  });

  it('updates an intact child file and leaves a merge for the edited child at home', async () => {
    const deps = await setup();
    const path = 'roadmaps/README.md';
    const base = 'Old rule.\nShared line.\n';
    const next = 'New rule.\nShared line.\n';
    const edited = `${base}Owner note.\n`;
    const marker = layoutOf(LEAF).nodeJson;
    const node = JSON.parse(deps.files.get(marker) ?? '') as { blocks: Record<string, number> };
    delete node.blocks['roadmaps-readme'];
    deps.seed(marker, JSON.stringify(node));
    for (const [home, content] of [[ROOT, next], [BRANCH, next], [SIBLING, base], [LEAF, edited]] as const) {
      deps.seed(`${home}/.factory/${path}`, content);
    }
    const saves = { [`${LEAF}/.factory`]: { files: { [path]: edited } }, [`${SIBLING}/.factory`]: { files: { [path]: base } } };
    const git = gitHandler({ saves, hooksPath: Object.fromEntries(Object.keys(saves).map((dir) => [dir, `${dir}/.git/factory-guard`])) });
    const tracked = { ...deps, run: async (command: string, args: readonly string[], options?: Parameters<FakeDeps['run']>[2]) =>
      Object.hasOwn(saves, args[1] ?? '') && command === 'git' ? git.handler({ command, args, cwd: options?.cwd, ...options }) : deps.run(command, args, options) };
    const spec = (version: number, text: string, bases: string[]) => ({ ...currentSpec, templateFiles: currentSpec.templateFiles.map((file) =>
      file.name === 'roadmaps-readme' ? { ...file, version, text, bases } : file) });
    const options = { home: ROOT, tree: true, dryRun: false, overwrite: [], yes: true };
    const later = spec(3, next, [base, base]);
    const tree = await runUpgrade(tracked, options, later);
    if (!tree.ok) throw new Error(tree.error.message);
    expect(tree.value.json).toMatchObject({ ok: true, nodes: [{ id: 'root' }, { id: 'branch' },
      { id: 'leaf', result: { replaces: [{ path: `.factory/${path}`, action: 'keep' }] } },
      { id: 'sibling', result: { replaces: [{ path: `.factory/${path}`, action: 'replace' }] } },
    ] });
    expect(tree.value.lines.filter(({ text }) => text.includes(`.factory/${path}`))).toMatchObject([
      { level: 'warn', text: expect.stringContaining('Run "factory upgrade --home /nodes/leaf"') },
    ]);
    const leaf = `${LEAF}/.factory/${path}`;
    expect([deps.files.get(leaf), deps.files.get(marker), deps.files.get(`${SIBLING}/.factory/${path}`)]).toEqual([edited, JSON.stringify(node), next]);
    const home = { ...options, home: LEAF, tree: false };
    expect(await runUpgrade(tracked, home, spec(1, base, []))).toMatchObject({ ok: true, value: { warnings: [], json: { changed: false, replaces: [] } } });
    expect(await runUpgrade(tracked, home, later)).toMatchObject({ ok: true, value: { json: { replaces: [{ action: 'merge' }] } } });
    expect(deps.files.get(leaf)).toBe(`${next}Owner note.\n`);
  });

  it('names the state ignore file and line without its text', async () => {
    const deps = await setup();
    const file = layoutOf(ROOT).stateGitignoreFile;
    deps.seed(file, 'state/\r\nmerge/\r\n!merge/local-only\r\n');
    const reason = 'Rule on line 3 of .factory/.gitignore includes the merge folder. Remove that line, then run "factory upgrade" again.';
    const json = await documentOf(deps, '--dry-run');
    expect(json.doc.nodes[0]).toMatchObject({ state: 'refused', reason });
    const text = await cli(deps, '--dry-run');
    expect(text.stdout.split('\n')).toContain(reason);
    expect(deps.files.get(file)).toBe('state/\r\nmerge/\r\n!merge/local-only\r\n');
  });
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
    const configs = [ROOT, LEAF, DECOY].map((home) => layoutOf(home).configFile);
    const writes: string[] = [];
    const watched = withFsWatch(deps, (method, path) => { if (method.startsWith('writeText') && configs.includes(path)) writes.push(path); });
    const check = await runUpgrade(watched, { home: ROOT, dryRun: true, overwrite: [], yes: true }, specWithMigratedChild());
    expect(check.ok, JSON.stringify(check.ok ? null : check.error)).toBe(true);
    const result = await runUpgrade(watched, { home: ROOT, tree: true, dryRun: false, overwrite: [], yes: true }, specWithMigratedChild());
    expect(result.ok && result.value.json, JSON.stringify(result.ok ? result.value.json : result.error)).toMatchObject({
      nodes: [{ id: 'root', state: 'changed' }, { id: 'leaf', state: 'changed' }, { id: 'descendant', state: 'changed' }],
    });
    expect(writes).toEqual(configs);
  });

  it.each([false, true])('refuses an old child with a different owner before any write (dry run: %s)', async (dryRun) => {
    const deps = legacyTree('Other owner');
    // A dry run cannot use a migrated root's links. Use its current config to reach the old child.
    if (dryRun) {
      const root = await runUpgrade(deps, { home: ROOT, dryRun: false, overwrite: [], yes: true }, specWithMigratedChild());
      expect(root.ok).toBe(true);
    }
    const prefix = dryRun ? '' : LEAF;
    const before = snapshot(deps, prefix);
    const result = await runUpgrade(deps, { home: ROOT, tree: true, dryRun, overwrite: [], yes: true }, specWithMigratedChild());
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.exitCode).toBe(4);
    expect(result.value.json).toMatchObject({
      nodes: [
        { id: 'root' },
        { id: 'leaf', state: 'refused', reason: treeReasons.otherOwner, exitCode: 4 },
        { id: 'leaf', state: 'not reached' },
      ],
    });
    expect(snapshot(deps, prefix)).toEqual(before);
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
    const before = snapshot(deps, BRANCH);
    const prompt = vi.fn(async () => ok('y'));
    const { doc, exitCode } = await documentOf({ ...deps, stdinIsTTY: true, stdoutIsTTY: true, prompt }, '--yes');
    expect(exitCode).toBe(4);
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'refused', reason: treeReasons.setupConsent, exitCode: 4 });
    expect(prompt).not.toHaveBeenCalled();
    expect(snapshot(deps, BRANCH)).toEqual(before);
  });

  it('refuses setup text that the owner did not accept, even when yes is set', async () => {
    const deps = await setup();
    const store = JSON.parse(deps.files.get(ACCEPTANCES) ?? '') as { readonly acceptances: readonly { readonly root: string }[] };
    const acceptances = store.acceptances.filter(({ root }) => root !== BRANCH);
    expect(acceptances).toHaveLength(store.acceptances.length - 1);
    deps.seed(ACCEPTANCES, JSON.stringify({ ...store, acceptances }));
    const before = snapshot(deps);
    const { doc, exitCode } = await documentOf(deps, '--yes');
    expect(exitCode).toBe(4);
    expect(doc.nodes.find(({ id }) => id === 'branch')).toMatchObject({ state: 'refused', reason: treeReasons.setupFirstConsent, exitCode: 4 });
    expect(snapshot(deps)).toEqual(before);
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

  it.each([false, true])('counts affected guard paths without their names (dry run: %s)', async (dryRun) => {
    const deps = await setup();
    const guard = `${layoutOf(LEAF).stateDir}/.git/${stateGuard.folder}`;
    deps.seed(`${guard}/owner-only-hook`, 'owner hook');
    const args = ['--yes', ...(dryRun ? ['--dry-run'] : [])];
    const { exitCode, stdout, stderr } = await cli(deps, ...args);
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('The delete guard replaces or stops 1 path.');
    expect(stdout).not.toContain('owner-only-hook');
    const saved = '.factory/backups/2030-01-02T03-04-05-678Z-delete-guard';
    expect(stdout.includes(`Kept the old text of the delete guard in ${saved}.`)).toBe(!dryRun);
    if (!dryRun) {
      deps.seed(`${guard}/owner-only-hook`, 'owner hook');
      expect((await deps.fs.remove(`${LEAF}/${saved}`)).ok).toBe(true);
    }
    const json = await documentOf(deps, ...args);
    expect(json.doc.nodes.find(({ id }) => id === 'leaf')).toMatchObject({
      result: { stateGuardAffectedPaths: 1, ...(dryRun ? {} : { stateGuardBackup: saved }) },
    });
    expect(json.stdout).not.toContain('owner-only-hook');
  });

  it.each([false, true])('gives the backup after a write fails (guard installed: %s)', async (guardInstalled) => {
    const deps = await setup();
    const layout = layoutOf(LEAF);
    const extra = `${layout.stateDir}/.git/${stateGuard.folder}/owner-local-hook`;
    deps.seed(extra, 'owner hook');
    stateOld(deps, LEAF);
    const file = guardInstalled ? layout.stateGitignoreFile : `${layout.stateDir}/.git/${stateGuard.folder}/${stateGuard.hookFiles[1]}`;
    const failing = withFailingWrites(deps, (path, attempt) => path === file && attempt === 1);
    const json = await documentOf(failing, '--yes');
    expect(json.exitCode).toBe(1);
    expect(json.doc.nodes.find(({ id }) => id === 'leaf')).toMatchObject({
      state: 'fail', result: { backup: '.factory/backups/2030-01-02T03-04-05-678Z',
        ...(guardInstalled ? { stateGuard: 'install', stateGuardAffectedPaths: 1 } : { stateGuard: 'unsupported' }) },
    });
    expect(json.stdout).not.toContain('owner-local-hook');
    expect(deps.files.has(extra)).toBe(!guardInstalled);
  });

  it('gives the advice for a part, and no command, if a child upgrade goes back only in part', async () => {
    const deps = await setup();
    stateOld(deps, LEAF);
    const file = layoutOf(LEAF).stateGitignoreFile;
    const target = withFailingWrites<FakeDeps>({ ...deps, run: (command, args, options) =>
      args.includes('update-ref') ? Promise.resolve(exited(1)) : deps.run(command, args, options) }, (path, attempt) => path === file && attempt === 2);
    const { exitCode, stdout } = await cli(target, '--yes');
    expect(exitCode).toBe(1);
    const words = stdout.replace(/\s+/g, ' ');
    expect(words).toContain('Only a part of the failed upgrade went back. Do not commit yet.');
    expect(words).toContain('Make the files fit together with all the old text or all the new text.');
    expect(words).not.toMatch(/Run "|again/);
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

  it.each([false, true])('names the writes that stay after a settings failure (state changes: %s)', async (stateChanges) => {
    const deps = await setup();
    const layout = layoutOf(LEAF);
    const file = `${layout.coordinatorDir}${SETTINGS}`;
    const hook = `${layout.stateDir}/.git/${stateGuard.folder}/${stateGuard.hookFiles[0]}`;
    expect(deps.files.delete(hook)).toBe(true);
    oldSettings(deps, file);
    if (stateChanges) {
      stateOld(deps, LEAF);
      const claude = deps.files.get(layout.claudeMd) ?? '';
      deps.seed(layout.claudeMd, claude.replace('Write your own text', 'Edited setup block'));
    }
    const rename: FakeDeps['fs']['rename'] = async (from, to) => to === file ? failure('disk full') : deps.fs.rename(from, to);
    const { exitCode, stdout, stderr } = await cli({ ...deps, fs: { ...deps.fs, rename } }, '--yes');
    expect(exitCode).toBe(1);
    expect(stderr).toBe('');
    const leaf = stdout.slice(stdout.indexOf('leaf  layer 1  fail'), stdout.indexOf('sibling  layer 2'));
    expect(leaf).toContain(treeReasons.upgradeFailed);
    expect(leaf).toContain('Wrote the delete guard in .factory/.git/factory-guard. It stays.');
    expect(leaf).not.toContain('disk full');
    if (stateChanges) {
      expect(leaf).toContain('The state upgrade is done and committed. The backup is in .factory/backups/');
      expect(leaf).toMatch(/Kept the old text of block setup in \.factory\/backups\/[^\n]+-block-setup\.md\./);
    } else {
      expect(leaf).not.toContain('The state upgrade is done');
    }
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

  it.each([
    { args: ['--dry-run'], state: 'changed  dry run' },
    { args: ['--yes'], state: 'changed' },
  ])('shows Claude settings changes in the node row with $args', async ({ args, state }) => {
    const deps = await setup();
    const file = `${BRANCH}/coordinator${SETTINGS}`;
    oldSettings(deps, file);
    const { exitCode, stdout, stderr } = await cli(deps, ...args);
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const branch = stdout.slice(stdout.indexOf(`branch  layer 2  ${state}`), stdout.indexOf('leaf  layer 1'));
    expect(branch).toContain(`This changes the settings of Claude Code in ${file}:`);
    expect(branch).toContain(`${claudeSettingKeys.idleCompaction}: set to `);
    expect(branch).not.toContain('asks before it writes');
    if (args.includes('--dry-run')) expect(branch).toContain(treeReasons.settingsConsent);
    else expect(branch).toContain(`Changed the hook settings in ${file}.`);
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
    for (const { doc, stdout } of [dry, live]) {
      expect(doc.nodes.map((row) => row.result?.hookSettings)).toEqual([[], [branchFile], leafFiles, []]);
      expect(stdout).not.toContain('This changes the settings of Claude Code');
      expect(stdout).not.toContain(`${claudeSettingKeys.idleCompaction}: set to `);
    }
    for (const file of [branchFile, ...leafFiles]) expect(deps.files.get(file)).toContain('idleCompaction');
  });

  it('skips a failed subtree, keeps its siblings, and retries only the old node with its own backup', async () => {
    const deps = await setup();
    for (const home of [BRANCH, SIBLING]) stateOld(deps, home);
    const first = await documentOf(withFailingWrites(deps, (path) => path === layoutOf(BRANCH).stateGitignoreFile), '--yes');
    expect(first.exitCode).toBe(1);
    expect(first.doc.nodes).toMatchObject([
      { id: 'root' },
      { id: 'branch', state: 'fail', result: { changed: false, committed: false, backup: expect.stringMatching(/^\.factory\/backups\//) } },
      { id: 'branch', state: 'not reached', reason: treeReasons.notReached },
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
