import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { exitCodeFor, failure, type CliResult } from '../../src/cli/errors.js';
import type { RunOutput } from '../../src/core/deps.js';
import { err, ok } from '../../src/core/result.js';
import { listLiveSessions, liveSessionNodeId, resolveLiveSession } from '../../src/sessions/live.js';
import { createFakeDeps, exited, registerRoot } from '../helpers/fake-deps.js';

const agents = readFileSync(new URL('../fixtures/claude/agents.json', import.meta.url), 'utf8');
const alpha = {
  kind: 'interactive', pid: 4101, cwd: '/placeholder/project',
  name: 'alpha', sessionId: '00000000-0000-4000-8000-000000000001', status: 'idle',
};
const panes = '%1|4101|0|\n%2|4010|0|\n%3|4000|0|\n';
const processes = ' 4101  1 S+\n 4102  4010 T\n 4103  4001 S\n';

const withList = (stdout = agents, tmux = exited(0, panes), ps?: CliResult<RunOutput>) =>
  createFakeDeps({ run: ({ command, args }) => {
    if (command === 'claude') return exited(0, stdout);
    if (command === 'tmux') return tmux;
    if (command === 'ps') {
      if (ps !== undefined) return ps;
      const pids = args[1]?.split(',') ?? [];
      const selected = processes.split('\n').filter((line) => pids.includes(line.trim().split(/\s+/)[0] ?? ''));
      return exited(0, selected.join('\n'));
    }
    return failure('unexpected program');
  } });

const rowsOf = async (deps = withList()) => {
  const found = await listLiveSessions(deps);
  if (!found.ok) throw new Error(found.error.message);
  return found.value;
};

it('resolves the interactive row when a background row has the same name', async () => {
  const rows = await rowsOf();
  expect(resolveLiveSession(rows, 'alpha')).toMatchObject({ ok: true, value: { pid: 4101, paneId: '%1', state: 'idle' } });
  expect(rows).toHaveLength(3);
});

it('names both panes on a tie and resolves a pane id before a name', async () => {
  const rows = await rowsOf(withList(JSON.stringify([alpha, { ...alpha, pid: 4102 }, { ...alpha, name: '%2', pid: 4103 }])));
  const tie = resolveLiveSession(rows, 'alpha');
  expect(tie).toMatchObject({ ok: false, error: { message: 'more than one session matches: %1, %2' } });
  if (!tie.ok) expect(exitCodeFor(tie.error)).toBe(2);
  expect(resolveLiveSession(rows, '%2')).toMatchObject({ ok: true, value: { pid: 4102 } });
});

it('maps only the process or its direct parent and gives the process state', async () => {
  const deps = withList();
  const rows = await rowsOf(deps);
  expect(rows.map(({ name, paneId, stat, waitingFor }) => [name, paneId, stat, waitingFor])).toEqual([
    ['alpha', '%1', 'S+', null], ['beta', '%2', 'T', null], ['gamma', null, 'S', 'input needed'],
  ]);
  expect(deps.calls.map(({ command, args }) => [command, args])).toEqual([
    ['claude', ['agents', '--json']],
    ['tmux', ['list-panes', '-a', '-F', '#{pane_id}|#{pane_pid}|#{pane_dead}|']],
    ['ps', ['-p', '4101,4102,4103', '-o', 'pid=', '-o', 'ppid=', '-o', 'stat=']],
  ]);
  expect(deps.calls.every(({ timeoutMs }) => timeoutMs !== undefined && timeoutMs > 0)).toBe(true);
});

it('ignores a dead pane', async () => {
  const deps = withList(agents, ok({ exitCode: 0, stdout: '%1|4101|1|\n', stderr: '' }));
  expect((await rowsOf(deps))[0]).toMatchObject({ name: 'alpha', paneId: null });
});

it.each([
  'no server running on /placeholder/tmux',
  'error connecting to /placeholder/tmux (No such file or directory)',
  'error connecting to /placeholder/tmux (Connection refused)',
])('keeps sessions without a tmux server: %s', async (stderr) => {
  const result = await listLiveSessions(withList(agents, exited(1, '', stderr)));
  expect(result).toMatchObject({ ok: true, value: [{ paneId: null }, { paneId: null }, { paneId: null }] });
});

it.each([
  ['a tmux error', exited(1, '', 'error connecting to /placeholder/tmux (Permission denied)'), undefined, 'cannot read the list of panes'],
  ['a malformed process row', undefined, exited(0, '4101 1 S\n4102 4010 T\n4103 4001 0\n'), 'cannot read the session processes'],
  ['an unrequested process row', undefined, exited(0, '4101 1 S\n4102 4010 T\n4199 4001 S\n'), 'cannot read the session processes'],
] as const)('fails on %s', async (_name, tmux, ps, message) => {
  expect(await listLiveSessions(withList(agents, tmux, ps))).toMatchObject({ ok: false, error: { message } });
});

it('keeps the pane that a linked window lists twice', async () => {
  const tmux = exited(0, '%1|4101|0|\n%1|4101|0|\n');
  const result = await listLiveSessions(withList(JSON.stringify([alpha]), tmux));
  expect(result).toMatchObject({ ok: true, value: [{ paneId: '%1' }] });
});

it('gives no pane when two panes have the same process ID', async () => {
  const tmux = exited(0, '%1|4101|0|\n%2|4101|0|\n%3|4010|0|\n');
  const result = await listLiveSessions(withList(JSON.stringify([alpha]), tmux, exited(0, '4101 4010 S\n')));
  expect(result).toMatchObject({ ok: true, value: [{ paneId: null }] });
});

it('keeps all session rows when ps has no rows and exits with code 1', async () => {
  const result = await listLiveSessions(withList(agents, exited(0), exited(1)));
  expect(result).toMatchObject({ ok: true, value: [
    { name: 'alpha', paneId: null, stat: null },
    { name: 'beta', paneId: null, stat: null },
    { name: 'gamma', paneId: null, stat: null },
  ] });
});

it('keeps sessions without a tmux program', async () => {
  const deps = withList(agents, failure('cannot run tmux: ENOENT'));
  expect((await rowsOf(deps)).map(({ paneId }) => paneId)).toEqual([null, null, null]);
});

it('keeps sessions with a new state, but marks the state unknown', async () => {
  const rows = await rowsOf(withList(JSON.stringify([{ ...alpha, status: 'new-state' }])));
  expect(rows).toMatchObject([{ name: 'alpha', state: 'unknown' }]);
});

it.each([{ pid: 0 }, { pid: undefined }, { cwd: 'relative' }, { name: 7 }])('skips a row with %j', async (change) => {
  const rows = await rowsOf(withList(JSON.stringify([alpha, { ...alpha, ...change }])));
  expect(rows.map(({ name }) => name)).toEqual(['alpha']);
});

it.each(['{', '{}', JSON.stringify(Array.from({ length: 257 }, () => alpha))])('refuses an invalid list (%#)', async (text) => {
  expect(await listLiveSessions(withList(text))).toMatchObject({ ok: false, error: { message: 'cannot read the session list' } });
});

it('uses the node prefix only after the exact name', async () => {
  const rows = await rowsOf(withList(JSON.stringify([alpha, { ...alpha, name: 'demo_alpha', pid: 4102 }])));
  expect(resolveLiveSession(rows, 'alpha', 'demo')).toMatchObject({ ok: true, value: { name: 'alpha' } });
  const named = rows.filter(({ name }) => name !== 'alpha');
  expect(resolveLiveSession(named, 'alpha', 'demo')).toMatchObject({ ok: true, value: { name: 'demo_alpha' } });
  expect(resolveLiveSession(named, 'alpha')).toMatchObject({ ok: false, error: { kind: 'usage' } });
});

it('loses only the node prefix when no Factory folder exists', async () => {
  const deps = createFakeDeps();
  const identity = async () => err('no config file');
  expect(await liveSessionNodeId(deps, undefined, identity, 'doctor')).toEqual({ ok: true, value: null });
  expect(await liveSessionNodeId(deps, '/missing', identity, 'doctor')).toMatchObject({ ok: false });
});

it('uses the id of a checked Factory folder', async () => {
  const deps = createFakeDeps({ env: { HOME: '/placeholder/user' } });
  deps.seed('/placeholder/node/factory.yaml', 'node config');
  registerRoot(deps, '/placeholder/node', 'demo');
  const identity = async () => ok({ id: 'demo', schema: 2 });
  expect(await liveSessionNodeId(deps, '/placeholder/node', identity, 'doctor')).toEqual({ ok: true, value: 'demo' });
});

it('keeps the list when a process is about to exit', async () => {
  const deps = withList(agents, undefined, exited(0, ' 4101  1 ?Es\n 4102  4010 T\n 4103  4001 S\n'));
  expect((await rowsOf(deps)).map(({ stat }) => stat)).toEqual(['?Es', 'T', 'S']);
});
