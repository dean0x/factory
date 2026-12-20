import { delimiter, join } from 'node:path';
import type { CliResult } from '../../src/cli/errors.js';
import type { RunOptions, RunOutput } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { usageNames } from '../../src/names.js';
import { homeTagFileOf, layoutOf } from '../../src/state/layout.js';
import { exited, type FakeDeps } from './fake-deps.js';
import { tokenmeterSyncRun } from './tokenmeter-fake.js';

export const meterTag = '0a1b2c3d';
const root = '/meter';
const bin = join(root, 'bin');
const entry = join(root, usageNames.npmEntry);
const link = join(bin, usageNames.program);

type MeterReply = (args: readonly string[], options?: RunOptions) => CliResult<RunOutput> | Promise<CliResult<RunOutput>>;

export const withUsageMeter = (
  deps: FakeDeps, home: string, reply: MeterReply = tokenmeterSyncRun, version = '0.11.0',
) => {
  const calls: { command: string; args: readonly string[]; options?: RunOptions | undefined }[] = [];
  deps.seed(join(root, usageNames.npmManifest), JSON.stringify({
    name: usageNames.npmPackage, version, bin: { [usageNames.program]: usageNames.npmEntry },
  }));
  deps.seed(link, '');
  deps.modes.set(link, 0o755);
  deps.seed(homeTagFileOf(layoutOf(home)), `${meterTag}\n`);
  const runtime: FakeDeps = {
    ...deps,
    env: { ...deps.env, PATH: [bin, deps.env.PATH ?? '/bin'].join(delimiter) },
    platform: { ...deps.platform, os: 'darwin' },
    fs: { ...deps.fs, realpath: (path) => path === link ? Promise.resolve(ok(entry)) : deps.fs.realpath(path) },
    run: async (command, args, options) => {
      if (command === 'ps' && args[1] === 'lstart=') return exited(0, 'Wed Jan  2 03:04:05 2030\n');
      if (command !== entry && command !== link && command !== usageNames.program) return deps.run(command, args, options);
      calls.push({ command, args, options });
      return reply(args, options);
    },
  };
  return { runtime, calls, program: link, entry };
};
