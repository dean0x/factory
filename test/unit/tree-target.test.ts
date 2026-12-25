import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { agreeWithLister, locateTreeTarget } from '../../src/comms/tree-target.js';
import { err, ok } from '../../src/core/result.js';
import { address, treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { FOLDER_ORIGINS, createFakeDeps, registerRoot, withFsWatch, type FakeDeps, type FakeOptions } from '../helpers/fake-deps.js';
import { seedConfig } from '../helpers/sample-config.js';
import { BRANCH, LEAF, ROOT, SIBLING, link, patchNode, setup } from '../helpers/tree.js';

const CHILD = '/nodes/child';
const layout = layoutOf(CHILD);
const linkTo = (id: string, path: string) => ({ id, address: `${address.scheme}${path}` });
const entry = linkTo('child', CHILD);
const child = { node: { id: entry.id, layer: 1 } };
const lister = { layer: 2, listedId: entry.id };
const refused = (reason: string) => err({ reason, exitCode: 4 });

const depsWithTarget = (options?: FakeOptions) => {
  const deps = createFakeDeps(options);
  deps.seed(layout.configFile, 'shared');
  deps.seed(layout.localConfigFile, 'local');
  deps.seedDir(layout.stateDir);
  return deps;
};

const contentReads = (deps: ReturnType<typeof depsWithTarget>) => {
  const text = vi.spyOn(deps.fs, 'readText');
  const limited = vi.spyOn(deps.fs, 'readTextLimited');
  const digest = vi.spyOn(deps.fs, 'digestFile');
  const checked = vi.spyOn(deps.fs, 'openChecked');
  return () => [
    ...text.mock.calls, ...limited.mock.calls, ...digest.mock.calls,
    ...checked.mock.calls.filter(([, request]) => request.maxBytes !== null),
  ];
};

describe('tree target paths', () => {
  it('returns the real home with one resolve and no text reads', async () => {
    const deps = depsWithTarget({ links: { '/alias': '/nodes' } });
    deps.seedDir('/alias/child');
    const realpath = vi.spyOn(deps.fs, 'realpath');
    const reads = contentReads(deps);

    expect(await locateTreeTarget(deps, linkTo('child', '/alias/child'), ROOT)).toEqual(ok(CHILD));
    expect(realpath.mock.calls).toEqual([['/alias/child']]);
    expect(reads()).toEqual([]);
  });

  it('does not probe a child in the user settings folder, by path or by alias', async () => {
    const hidden = '/user/.claude/node';
    const deps = depsWithTarget({ env: { HOME: '/user' }, links: { '/alias': '/user/.claude' } });
    deps.seedDir('/alias/node');
    const touched: string[] = [];
    const watched = withFsWatch(deps, (_method, path) => { touched.push(path); });
    for (const path of [hidden, '/alias/node']) {
      expect(await locateTreeTarget(watched, linkTo('child', path), ROOT)).toEqual(refused(treeReasons.registrationRefused));
    }
    expect(touched.filter((path) => path.startsWith('/user/.claude'))).toEqual([]);
  });

  it('accepts a missing local file so a registered node with the first schema can be checked', async () => {
    const deps = depsWithTarget();
    deps.files.delete(layout.localConfigFile);

    expect(await locateTreeTarget(deps, entry, ROOT)).toEqual(ok(CHILD));
  });

  it.each(['/nodes/../nodes/child', '/nodes/%child'])('refuses the address %s before it checks any path', async (path) => {
    const deps = depsWithTarget();
    const lstat = vi.spyOn(deps.fs, 'lstat');

    expect(await locateTreeTarget(deps, linkTo('child', path), ROOT)).toEqual(refused(treeReasons.addressInvalid));
    expect(lstat).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'home', path: CHILD },
    { name: 'shared file', path: layout.configFile },
    { name: 'local file', path: layout.localConfigFile },
    { name: 'state folder', path: layout.stateDir },
  ])('accepts another owner and a group write bit at the $name', async ({ path }) => {
    const deps = depsWithTarget({ uid: 1000 });
    deps.owners.set(path, 1001);
    deps.modes.set(path, 0o770);

    expect(await locateTreeTarget(deps, entry, ROOT)).toEqual(ok(CHILD));
  });

  it.each([layout.configFile, layout.localConfigFile, layout.stateDir])('accepts a link at %s', async (path) => {
    expect(await locateTreeTarget(depsWithTarget({ links: { [path]: '/other' } }), entry, ROOT)).toEqual(ok(CHILD));
  });

  it.each(['', '/', '/.'])('gives the real home for a link at the home with the suffix "%s"', async (suffix) => {
    const deps = depsWithTarget({ links: { '/alias': CHILD } });
    deps.seedDir('/alias');

    expect(await locateTreeTarget(deps, linkTo('child', `/alias${suffix}`), ROOT)).toEqual(ok(CHILD));
  });

  it.each([
    { name: 'home', remove: CHILD },
    { name: 'shared file', remove: layout.configFile },
    { name: 'state folder', remove: layout.stateDir },
  ])('refuses a missing $name', async ({ remove }) => {
    const deps = depsWithTarget();
    expect((await deps.fs.remove(remove)).ok).toBe(true);

    expect(await locateTreeTarget(deps, entry, ROOT)).toEqual(refused(treeReasons.targetUnreadable));
  });

  it('refuses a shared config that is not a regular file', async () => {
    const deps = depsWithTarget();
    deps.files.delete(layout.configFile);
    deps.seedDir(layout.configFile);

    expect(await locateTreeTarget(deps, entry, ROOT)).toEqual(refused(treeReasons.targetWrongKind));
  });

  it.each(['lstat', 'stat'] as const)('refuses a fault of %s with a fixed reason', async (method) => {
    const deps = depsWithTarget();
    vi.spyOn(deps.fs, method).mockResolvedValueOnce(failure(`cannot check ${CHILD}`));

    expect(await locateTreeTarget(deps, entry, ROOT)).toEqual(refused(treeReasons.targetUnreadable));
  });

  it('refuses a real path fault with a fixed reason', async () => {
    const deps = depsWithTarget();
    vi.spyOn(deps.fs, 'realpath').mockResolvedValueOnce(failure(`cannot resolve ${CHILD}`));

    expect(await locateTreeTarget(deps, entry, ROOT)).toEqual(refused(treeReasons.realpathFailed));
  });

  it.each([
    { name: 'the root', rootReal: CHILD, os: 'linux' },
    { name: 'above the root', rootReal: `${CHILD}/root`, os: 'linux' },
    { name: 'inside the root', rootReal: '/nodes', os: 'linux' },
    { name: 'the root in another letter case', rootReal: '/nodes/Child', os: 'darwin' },
  ])('refuses a child that is $name', async ({ rootReal, os }) => {
    const deps = depsWithTarget({ os, links: { '/alias': '/nodes' } });
    deps.seedDir('/alias/child');

    expect(await locateTreeTarget(deps, linkTo('child', '/alias/child'), rootReal)).toEqual(refused(treeReasons.rootOverlap));
  });
});

describe('tree lister agreement', () => {
  it('accepts the listed id on the layer below', () => {
    expect(agreeWithLister(child, lister)).toEqual(ok(undefined));
  });

  it.each([
    { name: 'listed id', node: { ...child.node, id: 'other' }, reason: treeReasons.otherId },
    { name: 'layer', node: { ...child.node, layer: lister.layer }, reason: treeReasons.otherLayer },
  ])('refuses a mismatch of the $name', ({ node, reason }) => {
    expect(agreeWithLister({ node }, lister)).toEqual(refused(reason));
  });
});

const checkTree = async (deps: FakeDeps) => {
  let stdout = '';
  let stderr = '';
  const exit = await runCli(['upgrade', '--tree', '--dry-run', '--yes', '--json'], deps, {
    isTTY: false, stdout: async (text) => { stdout += text; }, stderr: async (text) => { stderr += text; },
  });
  expect(stderr).toBe('');
  return { exit, doc: JSON.parse(stdout) as unknown };
};

const expectRefusal = async (deps: FakeDeps, reason: string, id = 'branch') => {
  const below: string[] = [];
  const result = await checkTree(withFsWatch(deps, (method, path) => {
    if (method.startsWith('read') && path.startsWith(`${LEAF}/`)) below.push(path);
  }));
  expect(result.exit).toBe(4);
  expect(result.doc).toMatchObject({ nodes: [
    { id: 'root', exitCode: 0 }, { id, state: 'refused', reason, exitCode: 4, result: null },
    { id, state: 'not reached', reason: treeReasons.notReached }, { id: 'sibling', exitCode: 0 },
  ] });
  expect(below).toEqual([]);
};

describe.each(FOLDER_ORIGINS)('tree target checks from %s', (_label, origin) => {
  it('walks a child whose folders have another owner and can be written by a group', async () => {
    const deps = await setup();
    registerRoot(deps, ROOT, 'root', [], origin);
    const paths = layoutOf(BRANCH);
    for (const path of [BRANCH, paths.configFile, paths.stateDir]) {
      deps.owners.set(path, 1001);
      deps.modes.set(path, 0o770);
    }
    const { exit, doc } = await checkTree(deps);
    expect(exit).toBe(0);
    expect(doc).toMatchObject({ nodes: [{ id: 'root' }, { id: 'branch' }, { id: 'leaf' }, { id: 'sibling' }] });
  });

  it('refuses each overlap with the root before it can read a child config', async () => {
    const deps = await setup();
    registerRoot(deps, ROOT, 'root', [], origin);
    for (const home of [ROOT, `${ROOT}/inside`, '/nodes']) {
      const realpath: FakeDeps['fs']['realpath'] = async (path) => path === BRANCH ? ok(home) : deps.fs.realpath(path);
      await expectRefusal({ ...deps, fs: { ...deps.fs, realpath } }, treeReasons.rootOverlap);
    }
    const realpath: FakeDeps['fs']['realpath'] = async (path) => path === BRANCH ? failure('not found') : deps.fs.realpath(path);
    await expectRefusal({ ...deps, fs: { ...deps.fs, realpath } }, treeReasons.realpathFailed);
  });

  it('checks the listed id before it visits the next layer', async () => {
    const deps = await setup();
    registerRoot(deps, ROOT, 'root', [], origin);
    await patchNode(deps, ROOT, (core) => ({ ...core, children: [link('wrong', BRANCH), link('sibling', SIBLING)] }));
    await expectRefusal(deps, treeReasons.otherId, 'wrong');
  });

  it('checks the layer, and accepts another owner name and any parent', async () => {
    const deps = await setup();
    registerRoot(deps, ROOT, 'root', [], origin);
    const valid = await patchNode(deps, BRANCH, (core) => ({ ...core, parent: null }));
    const { node, owner } = valid.core;
    for (const change of [{}, { owner: { ...owner, display: 'Other' } }, { parent: link('root', SIBLING) }]) {
      seedConfig(deps, BRANCH, { ...valid, core: { ...valid.core, ...change } });
      expect((await checkTree(deps)).exit).toBe(0);
    }
    seedConfig(deps, BRANCH, { ...valid, core: { ...valid.core, node: { ...node, layer: 3 } } });
    await expectRefusal(deps, treeReasons.otherLayer);
  });
});
