import type { FactoryConfig } from '../../src/config/schema.js';
import { env } from '../../src/names.js';
import { createFakeDeps, registerRoot, type FakeDeps, type FakeOptions } from './fake-deps.js';
import { sampleConfig, seedConfig } from './sample-config.js';

/** The folder of the node that `listedNode` makes. */
export const LISTED_HOME = '/h/listed';

/** Seed the two config files of the node at `home` and its entry in the factory list. */
export const seedListedNode = (deps: FakeDeps, home: string, config: FactoryConfig = sampleConfig()): void => {
  seedConfig(deps, home, config);
  registerRoot(deps, home, config.core.node.id);
};

export const listedNode = (options: FakeOptions = {}, config?: FactoryConfig): FakeDeps => {
  const deps = createFakeDeps({ cwd: '/w', ...options, env: { [env.stateHome]: '/state', ...options.env } });
  seedListedNode(deps, LISTED_HOME, config);
  return deps;
};
