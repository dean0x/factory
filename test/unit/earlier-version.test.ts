import { describe, expect, it } from 'vitest';
import type { CliResult } from '../../src/cli/errors.js';
import { env, files, guardIds, guardKeys, guardValues, program, stateGuard } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { runDoctor, runInit, runStart, runUpgrade } from '../helpers/package-registry.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

const HOME = '/w/node';
const LAYOUT = layoutOf(HOME);
const STORE = `/state/${program}/${files.guardRecords}`;
const NOTICE = 'The key guards in factory.local.yaml has no effect now. You can delete it.';

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

/** A node in a terminal window, with the programs that `start` and `doctor` look for. */
const node = async () => {
  const git = gitHandler({ repos: { [HOME]: {} }, saves: { [LAYOUT.stateDir]: { files: {} } },
    hooksPath: { [LAYOUT.stateDir]: `${LAYOUT.stateDir}/.git/${stateGuard.folder}` } });
  const tmux = tmuxHandler();
  const deps = createFakeDeps({
    cwd: '/w', env: { PATH: '/bin', [env.stateHome]: '/state', [env.userHome]: '/users/me' }, stdinIsTTY: true, stdoutIsTTY: true,
    run: (call) => (call.command === 'git' ? git.handler(call) : tmux.handler(call)),
  });
  for (const tool of ['git', 'tmux', 'gh', 'claude']) deps.seed(`/bin/${tool}`, '');
  valueOf(await runInit(deps, {
    home: HOME, name: 'demo', ownerName: 'Test Owner', ownerGithub: undefined, projects: [], yes: true, recipe: undefined, layer: undefined, approval: [],
  }));
  return deps;
};

const everyGuard = (value: string) => Object.fromEntries(Object.values(guardIds).map((id) => [id, value]));
const recordOf = (value: string, prefixHash: string) => JSON.stringify({ schema: 1, records: [{
  node: 'demo', root: HOME, prefix: { hash: prefixHash, at: '2030-01-02T03:04:05.678Z' },
  values: Object.fromEntries(Object.values(guardIds).map((id) => [id, { value, at: '2030-01-02T03:04:05.678Z' }])),
}] });

describe('a folder of an earlier version', () => {
  it.each([guardValues.on, guardValues.off].flatMap((value) => [
    { value, name: 'a store with another prefix', store: recordOf(value, 'a'.repeat(64)) },
    { value, name: 'a broken store', store: '{broken' },
    { value, name: 'no store', store: null },
  ]))('runs start, doctor and upgrade with every guard $value and $name', async ({ value, store }) => {
    const deps = await node();
    const runs = async () => {
      deps.warned.length = 0;
      const start = valueOf(await runStart(deps, { home: HOME, dryRun: true, yes: false }));
      const startWarnings = [...deps.warned];
      const doctor = valueOf(await runDoctor(deps, { home: HOME }));
      const upgrade = valueOf(await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], yes: false }));
      const checks = doctor.json['checks'] as readonly { readonly id: string; readonly text: string }[];
      return { start, startWarnings, failed: doctor.failed, checks, upgrade: upgrade.json, lines: upgrade.lines.map(({ text }) => text) };
    };
    const plain = await runs();
    expect(plain.failed).toBe(false);

    const local = `${deps.files.get(LAYOUT.localConfigFile) ?? ''}\n# A note of the owner.\n${guardKeys.local}: ${JSON.stringify(everyGuard(value))}\n`;
    deps.seed(LAYOUT.localConfigFile, local);
    if (store !== null) deps.seed(STORE, store);
    const old = await runs();

    expect(old.start).toEqual(plain.start);
    expect(old.startWarnings.filter((line) => line !== NOTICE)).toEqual(plain.startWarnings);
    expect(old.startWarnings.filter((line) => line === NOTICE)).toHaveLength(1);
    expect(old.failed).toBe(false);
    expect(old.checks.filter(({ text }) => text !== NOTICE)).toEqual(plain.checks);
    expect(old.checks.filter(({ text }) => text === NOTICE)).toHaveLength(1);
    expect(old.upgrade).toEqual(plain.upgrade);
    expect(old.lines.filter((line) => line === NOTICE)).toHaveLength(1);
    expect(deps.files.get(LAYOUT.localConfigFile)).toBe(local);
    expect(deps.files.get(STORE)).toBe(store ?? undefined);
  });
});
