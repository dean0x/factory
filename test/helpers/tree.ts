import { expect } from 'vitest';
import type { CoreConfig, LinkConfig } from '../../src/config/schema.js';
import { createFakeDeps, exited, type FakeDeps, type FakeOptions } from './fake-deps.js';
import { gitHandler } from './git-fake.js';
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

/** A registered tree with one grandchild. Apply the session environment only after init. */
export const setup = async (options: FakeOptions = {}): Promise<FakeDeps> => {
  const homes = [ROOT, BRANCH, LEAF, SIBLING];
  const git = gitHandler({
    hooksPath: Object.fromEntries(homes.map((home) => [`${home}/.factory`, `${home}/.factory/.git/factory-guard`])),
    saves: Object.fromEntries(homes.map((home) => [`${home}/.factory`, { files: {} }])),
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
      home, name, layer: String(layer), yes: true, ownerName: 'Alex', ownerGithub: undefined, projects: [], recipe: undefined, approval: [],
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
