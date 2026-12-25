import type { CliResult } from '../../src/cli/errors.js';
import type { Deps, RunOutput } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { createFakeDeps, type FakeDeps, type RunCall } from './fake-deps.js';
import { gitHandler, type GitFixture } from './git-fake.js';

/** The paths of a fake node with a state repo, and the deps that see it. */

export const HOME = '/h/node';
export const STATE = `${HOME}/.factory`;
export const GIT_DIR = `${STATE}/.git`;

export interface Made {
  readonly deps: FakeDeps;
  readonly gitCommands: () => string[];
}

export interface MakeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly links?: Record<string, string>;
  readonly programArgv?: readonly string[];
  readonly fixture?: GitFixture;
  /** An answer for a git call that replaces the fake. Undefined: the fake answers. */
  readonly answer?: (call: RunCall) => CliResult<RunOutput> | undefined;
}

export const make = (options: MakeOptions = {}): Made => {
  const { handler, log } = gitHandler(options.fixture);
  const deps = createFakeDeps({
    cwd: HOME,
    run: (call) => options.answer?.(call) ?? handler(call),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.links === undefined ? {} : { links: options.links }),
    ...(options.programArgv === undefined ? {} : { programArgv: options.programArgv }),
  });
  deps.seedDir(GIT_DIR);
  return { deps, gitCommands: () => log.commands() };
};

/** A deps in which the path is a link, as `lstat` sees it. Everything else is as it was. */
export const linkAt = (deps: Deps, path: string): Deps => ({
  ...deps,
  fs: { ...deps.fs, lstat: async (target) => (target === path ? ok('link') : deps.fs.lstat(target)) },
});
