import { chmod, lstat, readFile, readdir, readlink, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { makeSandbox, removeOpenSandboxes, type Sandbox } from './harness.js';

let box: Sandbox;
let root: string;
let child: string;
let store: string;

const init = async (home: string, name: string, layer: string) => {
  const result = await box.run(['init', '--yes', '--home', home, '--name', name, '--owner-name', 'Test Owner', '--layer', layer]);
  expect(result.code, result.stderr).toBe(0);
};

beforeEach(async () => {
  box = await makeSandbox();
  const base = await realpath(box.root);
  root = join(base, 'parent');
  child = join(base, 'child');
  store = join(base, 'home', '.local', 'state', 'factory');
  await init(root, 'parent', '2');
  await init(child, 'child', '1');
  const added = await box.run(['node', 'add-child', child, '--home', root]);
  expect(added.code, added.stderr).toBe(0);
});
afterEach(async () => { await box.remove(); });
afterAll(removeOpenSandboxes);

/** Include all paths in the three small fixture folders, also their Git files. */
const snapshot = async () => {
  const entries = [];
  for (const home of [root, child, store]) {
    for (const name of ['', ...(await readdir(home, { recursive: true })).sort()]) {
      const path = join(home, name);
      const info = await lstat(path);
      const contents = info.isFile() ? (await readFile(path)).toString('base64') : info.isSymbolicLink() ? await readlink(path) : null;
      entries.push({ path, mode: info.mode, contents });
    }
  }
  return entries;
};

describe('read-only tree commands (built binary)', () => {
  it('leaves both nodes, the factory list and the guard store intact during doctor', async () => {
    await chmod(layoutOf(child).localConfigFile, 0o640);
    const before = await snapshot();
    const result = await box.run(['doctor', '--tree', '--home', root, '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: 'factory.doctor-tree/v1', nodes: [{ id: 'parent', result: { ok: true } }, { id: 'child', result: { ok: true } }],
    });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['../child', '%child'])('refuses a bad child address at config load: %s', async (suffix) => {
    const local = layoutOf(root).localConfigFile;
    const text = await readFile(local, 'utf8');
    const address = `file://${child}`;
    expect(text).toContain(address);
    await writeFile(local, text.replace(address, `${address}/${suffix}`));
    const before = await snapshot();
    for (const command of ['doctor', 'upgrade']) {
      const result = await box.run([command, '--tree', '--home', root, '--json']);
      expect(result.stderr).toBe('');
      expect(result.code).toBe(4);
      expect(JSON.parse(result.stdout)).toMatchObject({ nodes: [
        { state: 'refused', reason: treeReasons.addressInvalid, exitCode: 4, result: null },
        { state: 'not reached', reason: treeReasons.notReached },
      ] });
    }
    expect(await snapshot()).toEqual(before);
  });

  it('reports a local mode change in the preview and in one upgrade only', async () => {
    const local = layoutOf(child).localConfigFile;
    await chmod(local, 0o640);
    for (const [args, state, mode] of [[['--dry-run'], 'changed', 0o640], [[], 'changed', 0o600], [[], 'unchanged', 0o600]] as const) {
      const result = await box.run(['upgrade', '--tree', '--home', root, '--json', ...args]);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ nodes: [{ id: 'parent' }, { id: 'child', state }] });
      expect((await lstat(local)).mode & 0o777).toBe(mode);
    }
  });

  it('upgrades a child behind a link whose owner has another name', async () => {
    const alias = join(box.root, 'alias');
    await symlink(child, alias);
    const local = layoutOf(root).localConfigFile;
    await writeFile(local, (await readFile(local, 'utf8')).replace(`file://${child}`, `file://${alias}`));
    const childLocal = layoutOf(child).localConfigFile;
    await writeFile(childLocal, (await readFile(childLocal, 'utf8')).replace('Test Owner', 'Other Owner'));
    await writeFile(layoutOf(child).stateGitignoreFile, 'state/\nlocks/\nbackups/\n');
    const { stateDir } = layoutOf(child);
    expect((await box.git(stateDir, ['commit', '-q', '-m', 'drop the inbox line', '--', '.gitignore'])).code).toBe(0);
    const result = await box.run(['upgrade', '--tree', '--home', root, '--json']);
    expect(result.code, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ nodes: [{ id: 'parent' }, { id: 'child', home: child, state: 'changed', reason: null }] });
    expect(await readFile(layoutOf(child).stateGitignoreFile, 'utf8')).toContain('inbox/\n');
  });

  it('leaves both old nodes, the factory list and the guard store intact during a dry run', async () => {
    for (const home of [root, child]) await writeFile(layoutOf(home).stateGitignoreFile, 'state/\nlocks/\nbackups/\n');
    await chmod(layoutOf(child).localConfigFile, 0o640);
    const before = await snapshot();
    const result = await box.run(['upgrade', '--tree', '--home', root, '--dry-run', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schema: 'factory.upgrade-tree/v1', nodes: [
        { id: 'parent', state: 'changed', result: { dryRun: true } },
        { id: 'child', state: 'changed', result: { dryRun: true } },
      ],
    });
    expect(await snapshot()).toEqual(before);
  });
});
