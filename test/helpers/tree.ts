import { expect } from 'vitest';
import type { CoreConfig, LinkConfig } from '../../src/config/schema.js';
import { createFakeDeps, exited, type FakeDeps, type FakeOptions } from './fake-deps.js';
import { gitHandler, type GitFixture } from './git-fake.js';
import { inspectConfig, runInit } from './package-registry.js';
import { seedConfig } from './sample-config.js';

export const ROOT = '/nodes/root';
export const BRANCH = '/nodes/branch';
export const LEAF = '/nodes/leaf';
export const SIBLING = '/nodes/sibling';
export const DECOY = '/nodes/decoy';
export const link = (id: string, home: string): LinkConfig => ({ id, address: `file://${home}` });
export const LEAF_LINK = link('leaf', LEAF);

export const patchNode = async (deps: FakeDeps, home: string, patch: (core: CoreConfig) => CoreConfig) => {
  const config = await inspectConfig(deps, home);
  if (config.kind !== 'valid') throw new Error('Expected a valid fixture');
  const next = { ...config.value, core: patch(config.value.core) };
  seedConfig(deps, home, next);
  return next;
};

/** The links of `setupLoop`: one to the start folder and one to the branch. */
export const ROOT_ALIAS = '/alias/root';
const BRANCH_ALIAS = '/alias/branch';

/** The tree of `setup`, where the leaf lists the start and the branch again: by their real paths, or by a link to each. */
export const setupLoop = async (listed: 'real paths' | 'links'): Promise<FakeDeps> => {
  const deps = await setup({ links: { [ROOT_ALIAS]: ROOT, [BRANCH_ALIAS]: BRANCH } });
  for (const alias of [ROOT_ALIAS, BRANCH_ALIAS]) deps.seedDir(alias);
  await patchNode(deps, LEAF, (core) => ({
    ...core, children: listed === 'links' ? [link('root', ROOT_ALIAS), link('branch', BRANCH_ALIAS)] : [link('root', ROOT), link('branch', BRANCH)],
  }));
  return deps;
};

/** A registered tree with one grandchild. Apply the session environment only after init. */
export const setup = async (options: FakeOptions = {}, fixture: GitFixture = {}): Promise<FakeDeps> => {
  const homes = [ROOT, BRANCH, LEAF, SIBLING];
  const git = gitHandler({
    ...fixture,
    saves: { ...Object.fromEntries(homes.map((home) => [`${home}/.factory`, { files: {} }])), ...fixture.saves },
  });
  const deps = createFakeDeps({
    cwd: ROOT, ...options, env: { PATH: '/bin', XDG_STATE_HOME: '/state' },
    run: (call) => {
      if (call.command === 'claude') return exited(0, '2.1.224 (Claude Code)\n');
      if (call.command === 'tmux') return exited(0, 'tmux 3.4\n');
      return git.handler(call);
    },
  });
  const seed = async (home: string, name: string, layer: number, children: LinkConfig[]) => {
    const init = await runInit(deps, {
      home, name, layer: String(layer), ownerName: 'Alex', ownerGithub: undefined, projects: [], recipe: undefined,
    });
    expect(init.ok).toBe(true);
    await patchNode(deps, home, (core) => ({ ...core, children }));
  };
  await seed(ROOT, 'root', 3, [link('branch', BRANCH), link('sibling', SIBLING)]);
  await seed(BRANCH, 'branch', 2, [LEAF_LINK]);
  await seed(LEAF, 'leaf', 1, []);
  await seed(SIBLING, 'sibling', 2, []);
  return { ...deps, env: { ...deps.env, ...options.env } };
};
