import type { FactoryConfig } from '../../src/config/schema.js';
import { env } from '../../src/names.js';
import { createFakeDeps, registerRoot, type FakeDeps, type FakeOptions } from './fake-deps.js';
import { sampleConfig, seedConfig } from './sample-config.js';

/** The folder of the node that `listedNode` makes. */
export const LISTED_HOME = '/h/listed';

/** How the factory list and the config files hold a test node. */
export interface ListedSetup {
  /** The origin of the folder in the factory list. Default: none, so the folder counts as received. */
  readonly origin?: string;
  /** The node id of the entry in the factory list. Default: the node id of the config. */
  readonly listed?: string;
  /** The config of the node. Default: the sample config. */
  readonly config?: FactoryConfig;
}

/** Seed the two config files of the node at `home` and its entry in the factory list. */
export const seedListedNode = (deps: FakeDeps, home: string, setup: ListedSetup = {}): void => {
  const config = setup.config ?? sampleConfig();
  seedConfig(deps, home, config);
  registerRoot(deps, home, setup.listed ?? config.core.node.id, [], setup.origin);
};

export const listedNode = (options: FakeOptions = {}, setup: ListedSetup = {}): FakeDeps => {
  const deps = createFakeDeps({ cwd: '/w', ...options, env: { [env.stateHome]: '/state', ...options.env } });
  seedListedNode(deps, LISTED_HOME, setup);
  return deps;
};
