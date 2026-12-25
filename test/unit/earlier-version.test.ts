import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import type { CliResult } from '../../src/cli/errors.js';
import { env, files, ignoredKeys, program } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { runDoctor, runInit, runStart, runUpgrade } from '../helpers/package-registry.js';
import { captureSink } from '../helpers/sink.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

const HOME = '/w/node';
const LAYOUT = layoutOf(HOME);
const STORE = `/state/${program}/${files.guardRecords}`;
const NOTICE = 'The key guards in factory.local.yaml has no effect now. You can delete it.';

/** Each id that version 0.7.0 wrote under the key `guards`, in the order of its source. */
const OLD_IDS = [
  'approval-delegation', 'board-edits', 'settings-check', 'settings-write', 'clone-rules', 'context-limits', 'delete-guard', 'dismiss',
  'file-link-safety', 'folder-trust', 'git-safety', 'hook-runtime', 'launch-commands', 'machine-limits', 'task-files', 'session-checks',
  'owner-go', 'pane-safety', 'permission-mode', 'proxy', 'resume-routines', 'root-scan', 'safety-block', 'secrets', 'setup-text', 'spend',
  'work-conduct', 'install-rules', 'admin-merge', 'approval-merge', 'approval-release', 'merge-quality', 'pr-rules',
];

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

/** A node in a terminal window, with the programs that `start` and `doctor` look for. */
const node = async () => {
  const git = gitHandler({ repos: { [HOME]: {} }, saves: { [LAYOUT.stateDir]: { files: {} } } });
  const tmux = tmuxHandler();
  const deps = createFakeDeps({
    cwd: '/w', env: { PATH: '/bin', [env.stateHome]: '/state', [env.userHome]: '/users/me' }, stdinIsTTY: true, stdoutIsTTY: true,
    run: (call) => (call.command === 'git' ? git.handler(call) : tmux.handler(call)),
  });
  for (const tool of ['git', 'tmux', 'gh', 'claude']) deps.seed(`/bin/${tool}`, '');
  valueOf(await runInit(deps, {
    home: HOME, name: 'demo', ownerName: 'Test Owner', ownerGithub: undefined, projects: [], yes: true, recipe: undefined, layer: undefined,
  }));
  return deps;
};

const everyOldValue = (value: string) => Object.fromEntries(OLD_IDS.map((id) => [id, value]));
const recordOf = (value: string, prefixHash: string) => JSON.stringify({ schema: 1, records: [{
  node: 'demo', root: HOME, prefix: { hash: prefixHash, at: '2030-01-02T03:04:05.678Z' },
  values: Object.fromEntries(OLD_IDS.map((id) => [id, { value, at: '2030-01-02T03:04:05.678Z' }])),
}] });

describe('a folder of an earlier version', () => {
  it.each(['on', 'off'].flatMap((value) => [
    { value, name: 'a store with another prefix', store: recordOf(value, 'a'.repeat(64)) },
    { value, name: 'a broken store', store: '{broken' },
    { value, name: 'no store', store: null },
  ]))('runs start, doctor and upgrade with every old id $value and $name', async ({ value, store }) => {
    const deps = await node();
    const runs = async () => {
      deps.warned.length = 0;
      const start = valueOf(await runStart(deps, { home: HOME, dryRun: true }));
      const startWarnings = [...deps.warned];
      const doctor = valueOf(await runDoctor(deps, { home: HOME }));
      const upgrade = valueOf(await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], yes: false }));
      const checks = doctor.json['checks'] as readonly { readonly id: string; readonly text: string }[];
      return { start, startWarnings, failed: doctor.failed, checks, upgrade: upgrade.json, lines: upgrade.lines.map(({ text }) => text) };
    };
    const plain = await runs();
    expect(plain.failed).toBe(false);

    const local = `${deps.files.get(LAYOUT.localConfigFile) ?? ''}\n# A note of the owner.\n${ignoredKeys.guards}: ${JSON.stringify(everyOldValue(value))}\n`;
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

  it('runs each command with the approval modes and the owner prefix in the local file, and keeps both keys', async () => {
    const deps = await node();
    const config = `${deps.files.get(LAYOUT.configFile) ?? ''}\nboard:\n  states: [open, doing, done]\n  in_progress: doing\n  closed: done\n`;
    deps.seed(LAYOUT.configFile, config);
    const plain = deps.files.get(LAYOUT.localConfigFile) ?? '';
    const local = `${plain.replace(/^owner:\n/m, 'owner:\n  prefix: "Note for {owner}" # my text\n')}\napproval:\n  merge: delegated\n  land: each\n`;
    expect(local).toContain('Note for {owner}');
    deps.seed(LAYOUT.localConfigFile, local);
    deps.seed('/state/factory/owner-records.json', '{broken');
    const line = 'The keys approval in factory.local.yaml and owner.prefix in factory.local.yaml have no effect now. You can delete them.';

    deps.warned.length = 0;
    valueOf(await runStart(deps, { home: HOME, dryRun: true }));
    expect(deps.warned.filter((text) => text.includes('no effect'))).toEqual([line]);
    const doctor = valueOf(await runDoctor(deps, { home: HOME }));
    expect(doctor.lines.filter(({ text }) => text.includes('no effect')).map(({ text }) => text)).toEqual([expect.stringContaining(line)]);
    const upgrade = valueOf(await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], yes: false }));
    expect(upgrade.lines.filter(({ text }) => text.includes('no effect')).map(({ text }) => text)).toEqual([line]);
    for (const words of [
      ['init', '--yes'], ['request', 'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Yes', '--option', 'b=No'],
      ['decide', 'D-1', 'a'], ['item', 'list'],
    ]) {
      const sink = captureSink();
      expect(await runCli([...words, '--home', HOME], deps, sink), `${words[0]}: ${sink.errors.join('')}`).toBe(0);
    }
    expect(deps.files.get(LAYOUT.localConfigFile)).toBe(local);
    expect(deps.files.get('/state/factory/owner-records.json')).toBe('{broken');
  });
});
