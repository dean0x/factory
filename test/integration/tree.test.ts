import { chmod, lstat, readFile, readdir, readlink, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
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
