import { describe, expect, it, vi } from 'vitest';
import { exitCodeFor, failure } from '../../src/cli/errors.js';
import { agreeWithLister, requireTreeOutsideSession, trustTreeTarget } from '../../src/comms/tree-target.js';
import { withGuards } from '../../src/core/deps.js';
import { err, ok } from '../../src/core/result.js';
import { address, env, guardIds, guardValues, treeReasons } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps as fakeDeps, type FakeOptions } from '../helpers/fake-deps.js';

const ROOT = '/nodes/root';
const CHILD = '/nodes/child';
const layout = layoutOf(CHILD);
const linkTo = (id: string, path: string) => ({ id, address: `${address.scheme}${path}` });
const entry = linkTo('child', CHILD);
const owner = { display: 'Alex', github: 'alex', prefix: '[From {owner}]' };
const child = { node: { id: entry.id, layer: 1 }, owner, parent: null };
const lister = { home: ROOT, layer: 2, listedId: entry.id };
const refused = (reason: string) => err({ reason, exitCode: 4 });

const depsWithTarget = (options?: FakeOptions) => {
  const deps = fakeDeps(options);
  deps.seed(layout.configFile, 'shared');
  deps.seed(layout.localConfigFile, 'local');
  deps.seedDir(layout.stateDir);
  return deps;
};

const withGuardValue = (deps: ReturnType<typeof depsWithTarget>, value: typeof guardValues.on | typeof guardValues.off) =>
  withGuards(deps, {
    read: async () => ({
      home: CHILD,
      state: null,
      values: Object.fromEntries(Object.values(guardIds).map((id) => [id, value])),
    }),
  });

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

describe.each([guardValues.on, guardValues.off])('tree target trust with guards %s', (value) => {
  it('returns the real home with one resolve and no text reads', async () => {
    const deps = depsWithTarget({ links: { '/alias': '/nodes' } });
    deps.seedDir('/alias/child');
    const realpath = vi.spyOn(deps.fs, 'realpath');
    const reads = contentReads(deps);

    expect(await trustTreeTarget(withGuardValue(deps, value), linkTo('child', '/alias/child'), ROOT)).toEqual(ok(CHILD));
    expect(realpath.mock.calls).toEqual([['/alias/child']]);
    expect(reads()).toEqual([]);
  });

  it('accepts a missing local file so a registered node with the first schema can be checked', async () => {
    const deps = depsWithTarget();
    deps.files.delete(layout.localConfigFile);

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(ok(CHILD));
  });

  it.each(['/nodes/../nodes/child', '/nodes/%child'])('refuses the address %s before it checks any path', async (path) => {
    const deps = depsWithTarget();
    const lstatInfo = vi.spyOn(deps.fs, 'lstatInfo');

    expect(await trustTreeTarget(withGuardValue(deps, value), linkTo('child', path), ROOT)).toEqual(refused(treeReasons.addressInvalid));
    expect(lstatInfo).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'home', path: CHILD },
    { name: 'shared file', path: layout.configFile },
    { name: 'local file', path: layout.localConfigFile },
    { name: 'state folder', path: layout.stateDir },
  ])('refuses a link at the $name without a text read', async ({ path }) => {
    const deps = depsWithTarget({ links: { [path]: '/other' } });
    const reads = contentReads(deps);

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.targetLink));
    expect(reads()).toEqual([]);
  });

  it.each(['/', '/.'])('refuses a link at the home with the suffix %s', async (suffix) => {
    const deps = depsWithTarget({ links: { [CHILD]: '/other' } });
    const realpath = vi.spyOn(deps.fs, 'realpath');

    expect(await trustTreeTarget(withGuardValue(deps, value), linkTo('child', CHILD + suffix), ROOT)).toEqual(refused(treeReasons.targetLink));
    expect(realpath).not.toHaveBeenCalled();
  });

  it('refuses a shared config that is not a regular file', async () => {
    const deps = depsWithTarget();
    deps.files.delete(layout.configFile);
    deps.seedDir(layout.configFile);

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.targetWrongKind));
  });

  it('refuses a local file of another account', async () => {
    const deps = depsWithTarget({ uid: 1000 });
    deps.owners.set(layout.localConfigFile, 1001);

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.targetOtherOwner));
  });

  it.each([0o720, 0o702])('refuses a state folder with unsafe mode %i', async (mode) => {
    const deps = depsWithTarget();
    deps.modes.set(layout.stateDir, mode);

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.targetWritable));
  });

  it('refuses a metadata fault with a fixed reason', async () => {
    const deps = depsWithTarget();
    vi.spyOn(deps.fs, 'lstatInfo').mockResolvedValueOnce(failure(`cannot check ${CHILD}`));

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.targetUnreadable));
  });

  it('refuses a shared file that cannot be opened', async () => {
    const deps = depsWithTarget();
    vi.spyOn(deps.fs, 'openChecked').mockResolvedValueOnce(failure(`cannot open ${layout.configFile}`));

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.targetUnreadable));
  });

  it('refuses a real path fault with a fixed reason', async () => {
    const deps = depsWithTarget();
    vi.spyOn(deps.fs, 'realpath').mockResolvedValueOnce(failure(`cannot resolve ${CHILD}`));

    expect(await trustTreeTarget(withGuardValue(deps, value), entry, ROOT)).toEqual(refused(treeReasons.realpathFailed));
  });

  it.each([
    { name: 'the root', rootReal: CHILD, os: 'linux' },
    { name: 'above the root', rootReal: `${CHILD}/root`, os: 'linux' },
    { name: 'inside the root', rootReal: '/nodes', os: 'linux' },
    { name: 'the root in another letter case', rootReal: '/nodes/Child', os: 'darwin' },
  ])('refuses a child that is $name', async ({ rootReal, os }) => {
    const deps = depsWithTarget({ os, links: { '/alias': '/nodes' } });
    deps.seedDir('/alias/child');

    expect(await trustTreeTarget(withGuardValue(deps, value), linkTo('child', '/alias/child'), rootReal)).toEqual(refused(treeReasons.rootOverlap));
  });
});

describe('tree lister agreement', () => {
  it('accepts an unset parent link', async () => {
    expect(await agreeWithLister(fakeDeps(), child, lister, { owner })).toEqual(ok(undefined));
  });

  it('accepts a parent link that resolves to the real home of the lister', async () => {
    const deps = fakeDeps({ links: { '/parent': ROOT } });
    deps.seedDir('/parent');
    const linked = { ...child, parent: linkTo('root', '/parent') };

    expect(await agreeWithLister(deps, linked, lister, { owner })).toEqual(ok(undefined));
  });

  it.each([
    { name: 'listed id', config: { ...child, node: { ...child.node, id: 'other' } }, reason: treeReasons.otherId },
    { name: 'layer', config: { ...child, node: { ...child.node, layer: lister.layer } }, reason: treeReasons.otherLayer },
    { name: 'owner display name', config: { ...child, owner: { ...owner, display: 'alex' } }, reason: treeReasons.otherOwner },
    { name: 'owner GitHub login', config: { ...child, owner: { ...owner, github: 'Alex' } }, reason: treeReasons.otherOwner },
    { name: 'owner prefix', config: { ...child, owner: { ...owner, prefix: '[By {owner}]' } }, reason: treeReasons.otherOwner },
  ])('refuses a mismatch of the $name', async ({ config, reason }) => {
    expect(await agreeWithLister(fakeDeps(), config, lister, { owner })).toEqual(refused(reason));
  });

  it('refuses a parent link that resolves to a different folder', async () => {
    const deps = fakeDeps();
    deps.seedDir(CHILD);
    const linked = { ...child, parent: linkTo('root', CHILD) };

    expect(await agreeWithLister(deps, linked, lister, { owner })).toEqual(refused(treeReasons.otherParent));
  });

  it('refuses an unresolved parent link even when it names the lister', async () => {
    const deps = fakeDeps();
    const linked = { ...child, parent: linkTo('root', ROOT) };

    expect(await agreeWithLister(deps, linked, lister, { owner })).toEqual(refused(treeReasons.otherParent));
  });
});

describe('tree upgrade session refusal', () => {
  it('allows a run outside a factory session', () => {
    expect(requireTreeOutsideSession({ env: {} })).toEqual(ok(undefined));
  });

  it('refuses a run in a factory session with exit 4 and a fixed remedy', () => {
    const result = requireTreeOutsideSession({ env: { [env.session]: 'session' } });

    expect(result).toEqual(err({
      kind: 'safety', message: treeReasons.sessionRefusal, hint: 'Run the command in a terminal window outside the factory session.',
    }));
    if (!result.ok) expect(exitCodeFor(result.error)).toBe(4);
  });
});
