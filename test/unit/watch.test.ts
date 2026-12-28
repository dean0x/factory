import { expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { createFakeDeps, exited, registerRoot } from '../helpers/fake-deps.js';
import { seedConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { captureSink } from '../helpers/sink.js';

const home = '/placeholder/user';
const cwd = '/placeholder/project';
const at = Date.parse('2026-12-25T10:00:00Z');
const session = (pane: number, status = 'idle') => ({
  kind: 'interactive', pid: 4100 + pane, cwd, name: `demo_s${pane}`, status,
  sessionId: `00000000-0000-4000-8000-${String(pane).padStart(12, '0')}`,
});
type Row = ReturnType<typeof session>;
const path = (row: Row) => `${home}/.claude/projects/-placeholder-project/${row.sessionId}.jsonl`;
const alpha = session(1);
const beta = session(2);
const caller = session(9, 'waiting');
const busy = (row: Row) => ({ ...row, status: 'busy' });
const waits = (row: Row) => ({ ...row, status: 'waiting' });
const record = (row: Row, offset: number, type: string, message: unknown) =>
  `${JSON.stringify({ sessionId: row.sessionId, timestamp: new Date(at + offset).toISOString(), type, message })}\n`;

type Fake = ReturnType<typeof createFakeDeps>;
const call = async (args: readonly string[], deps: Fake) => {
  const sink = captureSink();
  const code = await runCli(args, deps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

const fixture = (initial: readonly Row[], pane = '%9') => {
  const world = { rows: initial, listErrors: 0, folderQuestion: false, onSleep: () => {} };
  const fake = createFakeDeps({ cwd, env: { HOME: home }, now: new Date(at), run: ({ command, args }) => {
    if (command === 'claude') return world.listErrors-- > 0 ? exited(1) : exited(0, JSON.stringify(world.rows));
    if (command === 'ps') return exited(0, world.rows.map(({ pid }) => `${pid} 1 S`).join('\n'));
    if (command === 'tmux' && args[0] === 'capture-pane') return exited(0, recordedScreen('trust'));
    if (command === 'tmux' && args.some((arg) => arg.includes('session_name'))) return exited(0, world.folderQuestion ? '%5|4105|0|demo|0|gamma' : '');
    if (command === 'tmux') return exited(0, world.rows.map(({ pid }) => `%${pid - 4100}|${pid}|0|`).join('\n'));
    return exited(1);
  } });
  const deps = { ...fake, env: { ...fake.env, TMUX_PANE: pane }, sleep: async (ms: number) => {
    await fake.sleep(ms);
    world.onSleep();
  } };
  const answer = (row: Row, text: string, offset = 0, stopReason = 'end_turn') => {
    fake.seed(path(row), record(row, offset, 'assistant', { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text }] }));
  };
  const watch = (args: readonly string[] = ['--json'], from = pane) => call(['watch', ...args], { ...deps, env: { ...deps.env, TMUX_PANE: from } });
  return { world, fake, deps, answer, watch };
};

const states = (out: string) => (JSON.parse(out) as { sessions: unknown }).sessions;
const memoryOf = (fake: Fake) => [...fake.files.entries()].find(([key]) => key.includes('/factory/'));

it.each(['idle', 'waiting', 'busy', 'shell'])('reports %s with the same answer as look', async (status) => {
  const row = session(1, status);
  const { answer, watch, deps } = fixture([row]);
  answer(row, 'Count complete.\r\nTwo boxes.');
  const look = await call(['look', '%1', '--full', '--json'], deps);
  const report = await watch(['%1', '--json']);
  expect(report.code).toBe(0);
  expect(states(report.out)).toMatchObject([{ pane: '%1', state: status === 'waiting' ? 'waits' : 'done', text: 'Count complete.\nTwo boxes.', cut: false }]);
  expect(states(look.out)).toMatchObject([{ text: 'Count complete.\nTwo boxes.', cut: false }]);
  if (status === 'shell') expect(states(look.out)).toMatchObject([{ state: 'background' }]);
});

it('keeps the conversation path across polls for a folder with non-ASCII characters', async () => {
  const row = { ...alpha, cwd: '/placeholder/café' };
  const { world, answer, watch, fake } = fixture([busy(row)]);
  answer(row, 'I started.', 0, 'tool_use');
  const search = vi.spyOn(fake.fs, 'listLimited');
  world.onSleep = () => {
    if (fake.sleeps.length === 1) return;
    world.rows = [row];
    answer(row, 'Count complete.', 40_000);
    if (fake.sleeps.length > 2) fake.setParentPid(1);
  };
  const report = await watch(['%1', '--json']);
  expect(report.code).toBe(0);
  expect(states(report.out)).toMatchObject([{ state: 'done', text: 'Count complete.' }]);
  expect(search).toHaveBeenCalledTimes(1);
});

it('reports a busy session that becomes idle without a session file', async () => {
  const { world, watch } = fixture([busy(alpha), beta]);
  world.onSleep = () => { world.rows = [alpha, beta]; };
  const report = await watch();
  expect(report.code).toBe(0);
  expect(states(report.out)).toEqual([expect.objectContaining({ pane: '%1', state: 'done', text: null })]);
});

it('reports the last answer when a session ends', async () => {
  const { world, answer, watch } = fixture([busy(alpha)]);
  answer(alpha, 'I started.', 0, 'tool_use');
  world.onSleep = () => { world.rows = []; };
  expect(states((await watch(['%1', '--json'])).out)).toMatchObject([{ state: 'ended', text: 'I started.' }]);
});

it.each(['%9', ''])('omits its caller for pane value %j', async (pane) => {
  const { watch, fake } = fixture([caller, waits(alpha)], pane);
  if (pane === '') fake.setParentPid(caller.pid);
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%1' })]);
  expect((await watch(['%9'])).code).toBe(2);
});

it('omits the caller even if a shell hides its pane from the session list', async () => {
  const { deps } = fixture([caller, waits(alpha)]);
  const report = await call(['watch', '--json'], { ...deps, run: async (command, args, options) => {
    if (command === 'ps' && !args.includes('stat=')) return exited(0, args[1] === String(deps.parentPid()) ? String(caller.pid) : '1');
    if (command === 'tmux' && !args.some((word) => word.includes('session_name'))) return exited(0, '%1|4101|0|');
    return deps.run(command, args, options);
  } });
  expect(states(report.out)).toEqual([expect.objectContaining({ pane: '%1' })]);
});

it('starts with only questions, then reports only a new finish', async () => {
  const { answer, watch, world } = fixture([alpha, waits(beta)]);
  answer(alpha, 'Old answer.');
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%2', state: 'waits' })]);
  world.onSleep = () => { answer(alpha, 'A new answer.', 20_000); };
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%1', state: 'done', text: 'A new answer.' })]);
});

it('keeps the first baseline if the watch stops before it can report', async () => {
  const { world, watch, answer, fake } = fixture([busy(alpha)]);
  world.onSleep = () => { throw new Error('watch stopped'); };
  await expect(watch()).rejects.toThrow('watch stopped');
  world.rows = [alpha];
  answer(alpha, 'Done before the next watch.');
  world.onSleep = () => fake.setParentPid(1);
  expect(states((await watch()).out)).toEqual([
    expect.objectContaining({ pane: '%1', state: 'done', text: 'Done before the next watch.' }),
  ]);
});

it('reports the same finish to two callers', async () => {
  const { watch, answer } = fixture([alpha]);
  answer(alpha, 'Done.');
  expect((await watch(['%1'])).out).toBe('CHANGED:\ndemo_s1 (%1) done\nDone.\n');
  expect((await watch(['%1'], '%8')).out).toContain('Done.');
});

it('does not mark a finish if stdout fails', async () => {
  const { answer, watch, deps } = fixture([alpha]);
  answer(alpha, 'Still here.');
  const sink = { ...captureSink(), confirmedStdout: async () => failure('closed') };
  expect(await runCli(['watch', '%1'], deps, sink)).toBe(1);
  expect(sink.out).toEqual([]);
  expect(sink.errors.join('')).toContain('closed');
  expect((await watch(['%1'])).out).toContain('Still here.');
});

it('ends at 24 hours with checks 20 seconds apart', async () => {
  const { watch, fake } = fixture([]);
  expect(await watch([])).toMatchObject({ code: 124, out: 'TIMEOUT: no new session state\n' });
  expect(fake.sleeps).toHaveLength(4320);
  expect(new Set(fake.sleeps)).toEqual(new Set([20_000]));
});

it('ends when its parent goes', async () => {
  const { world, watch, fake } = fixture([busy(alpha)]);
  world.onSleep = () => fake.setParentPid(1);
  expect(await watch([])).toMatchObject({ code: 3, out: 'PARENT-GONE: the parent process ended\n' });
});

it('reports a new idle worker and a folder question in one poll', async () => {
  const { watch, world } = fixture([]);
  world.onSleep = () => { world.rows = [alpha]; world.folderQuestion = true; };
  expect(states((await watch()).out)).toMatchObject([
    { name: 'demo_s1', state: 'ready', text: null },
    { name: 'demo_gamma', state: 'waits', waitingFor: 'folder question in pane %5; answer it there' },
  ]);
});

it('reports a second question even when the last text answer is the same', async () => {
  const { watch, fake, answer } = fixture([waits(alpha)]);
  answer(alpha, 'One answer.');
  expect(states((await watch(['%1', '--json'])).out)).toMatchObject([{ state: 'waits' }]);
  const old = await fake.fs.readText(path(alpha));
  if (!old.ok) throw new Error('missing fixture');
  fake.seed(path(alpha), old.value + record(alpha, 1000, 'user', { content: 'Yes' }) + record(alpha, 2000, 'assistant', {
    role: 'assistant', content: [{ type: 'tool_use', name: 'AskUserQuestion', input: { questions: [{ question: 'Which box?' }] } }],
  }));
  expect(states((await watch(['%1', '--json'])).out)).toMatchObject([{ state: 'waits', question: 'Which box?', text: 'One answer.' }]);
});

it('reports a question only once if the new conversation has no turn yet', async () => {
  const { world, answer, watch, fake } = fixture([alpha]);
  answer(alpha, 'Done.');
  await watch(['%1']);
  world.rows = [waits({ ...alpha, sessionId: beta.sessionId })];
  expect(states((await watch(['%1', '--json'])).out)).toMatchObject([{ state: 'waits' }]);
  world.onSleep = () => fake.setParentPid(1);
  expect((await watch(['%1'])).code).toBe(3);
});

it('does not report a clear of a known session as a finish', async () => {
  const { world, answer, watch } = fixture([alpha, waits(beta)]);
  answer(alpha, 'Before the clear.');
  await watch();
  world.rows = [{ ...alpha, sessionId: beta.sessionId }, waits(beta)];
  world.onSleep = () => { world.rows = [...world.rows, session(3)]; };
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%3', state: 'ready' })]);
});

it('does not report a clear during a watch as a finish', async () => {
  const { world, answer, watch } = fixture([busy(alpha)]);
  answer(alpha, 'I started.', 0, 'tool_use');
  world.onSleep = () => { world.rows = [{ ...alpha, sessionId: beta.sessionId }, session(3)]; };
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%3', state: 'ready' })]);
});

it('reports all finishes from one poll', async () => {
  const { world, answer, watch } = fixture([busy(alpha), busy(beta)]);
  world.onSleep = () => { world.rows = [alpha, beta]; answer(alpha, 'First.'); answer(beta, 'Second.'); };
  expect(states((await watch()).out)).toMatchObject([{ text: 'First.' }, { text: 'Second.' }]);
});

it('leaves the marks for other session IDs in place', async () => {
  const { fake, answer, watch } = fixture([alpha, beta]);
  answer(alpha, 'First.'); answer(beta, 'Second.');
  await watch(['%2']);
  const before = JSON.parse(memoryOf(fake)?.[1] ?? '{}') as Record<string, unknown>;
  answer(beta, 'A later answer.', 1000);
  await watch(['%1']);
  const memory = memoryOf(fake);
  const after = JSON.parse(memory?.[1] ?? '{}') as Record<string, unknown>;
  expect(before['%2:4102']).toEqual({ state: 'done', atMs: at });
  expect(after['%2:4102']).toEqual(before['%2:4102']);
  expect(memory?.[1]).not.toContain('Second.');
  expect(await fake.fs.statInfo(memory?.[0] ?? '')).toMatchObject({ value: { mode: 0o600 } });
});

it('keeps both marks when two watches of one caller finish at once', async () => {
  const { fake, answer, watch, deps } = fixture([alpha, beta]);
  answer(alpha, 'First.'); answer(beta, 'Second.');
  const sink = captureSink();
  await runCli(['watch', '%1'], deps, { ...sink, stdout: async (text) => {
    expect((await watch(['%2'])).out).toContain('Second.');
    await sink.stdout(text);
  } });
  expect(memoryOf(fake)?.[1]).toContain('4101');
  expect(memoryOf(fake)?.[1]).toContain('4102');
});

it('keeps caller memory if a clear changes its conversation ID', async () => {
  const { world, answer, watch } = fixture([caller, alpha, waits(beta)]);
  answer(alpha, 'Already seen.');
  await watch();
  world.rows = [{ ...caller, sessionId: session(8).sessionId }, alpha, waits(beta)];
  answer(alpha, 'Finish before the clear.', 10_000);
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ text: 'Finish before the clear.' })]);
});

it('warns when the ID is both a session name and a worker ID', async () => {
  const { fake, watch } = fixture([{ ...alpha, name: 's1' }, { ...beta, name: 'demo_s1' }]);
  seedConfig(fake, cwd);
  registerRoot(fake, cwd, 'demo');
  const report = await watch(['s1']);
  expect(report).toMatchObject({ code: 0, out: 'CHANGED:\ns1 (%1) ready\n' });
  expect(report.err).toBe('warning: this is the session in %1; the ID is also the ID of the worker in %2\n');
});

it('resolves short worker names and rejects any missing ID before a report', async () => {
  const { fake, watch } = fixture([alpha]);
  seedConfig(fake, cwd);
  registerRoot(fake, cwd, 'demo');
  expect(await watch(['s1', 'missing'])).toMatchObject({ code: 2, out: '', err: expect.stringContaining('no session matches') });
  expect(states((await watch(['s1', '--json'])).out)).toMatchObject([{ state: 'ready' }]);
});

it('leaves a session with an unreadable transcript out of the report', async () => {
  const { fake, answer, watch } = fixture([waits(alpha), waits(beta)]);
  fake.seedDir(path(alpha));
  answer(beta, 'Available.');
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%2', text: 'Available.' })]);
});

it('uses an unchanged transcript only when a report needs its full text', async () => {
  const { fake, deps, world, answer } = fixture([busy(alpha), busy(beta)]);
  answer(alpha, 'Still at work.', 0, 'tool_use');
  answer(beta, 'The last answer.', 0, 'tool_use');
  const reads: string[] = [];
  const readTail = (file: string, maxBytes: number) => {
    reads.push(file);
    return fake.fs.readTail(file, maxBytes);
  };
  world.onSleep = () => { world.rows = [busy(alpha), beta]; };
  const report = await call(['watch', '--json'], { ...deps, fs: { ...fake.fs, readTail } });
  expect(states(report.out)).toEqual([expect.objectContaining({ pane: '%2', text: 'The last answer.' })]);
  expect(reads).toEqual([path(alpha), path(beta), path(beta)]);
});

it('does not report the same answer twice if the transcript changes during a poll', async () => {
  const { fake, deps, watch, world, answer } = fixture([alpha]);
  answer(alpha, 'First.');
  let reads = 0;
  const readTail = (file: string, maxBytes: number) => {
    if (file === path(alpha) && ++reads === 2) answer(alpha, 'Second answer.', 1000);
    return fake.fs.readTail(file, maxBytes);
  };
  const report = await call(['watch', '%1', '--json'], { ...deps, fs: { ...fake.fs, readTail } });
  expect(states(report.out)).toEqual([expect.objectContaining({ text: 'Second answer.' })]);
  world.onSleep = () => fake.setParentPid(1);
  expect((await watch(['%1'])).code).toBe(3);
});

it('starts again if the memory contains invalid text', async () => {
  const { fake, answer, watch } = fixture([alpha, waits(beta)]);
  answer(alpha, 'Done.');
  await watch(['%1']);
  const file = memoryOf(fake)?.[0];
  if (file === undefined) throw new Error('missing fixture');
  fake.seed(file, '{');
  expect(states((await watch()).out)).toEqual([expect.objectContaining({ pane: '%2', state: 'waits' })]);
});

it('drops marks of absent sessions on a watch with no IDs', async () => {
  const { fake, world, answer, watch } = fixture([alpha, beta]);
  answer(alpha, 'Done.');
  await watch(['%1']);
  world.rows = [waits(beta)];
  await watch();
  expect(memoryOf(fake)?.[1]).not.toContain('4101');
});

it('starts fresh when a new tmux server reuses the caller pane ID', async () => {
  const { world, deps } = fixture([alpha, waits(beta)]);
  const run = (pid: number) => call(['watch', '--json'], { ...deps, env: { ...deps.env, TMUX: `/socket,${pid},0` } });
  await run(9100);
  world.rows = [session(3), waits(session(4))];
  expect(states((await run(9101)).out)).toEqual([expect.objectContaining({ pane: '%4', state: 'waits' })]);
});

it('reports a saved session that ended before the first poll', async () => {
  const { fake, world, answer, watch, deps } = fixture([alpha]);
  answer(alpha, 'Earlier answer.');
  await watch(['%1']);
  world.rows = [waits(beta)];
  const sink = captureSink();
  expect(await runCli(['watch', '--json'], deps, { ...sink, stdout: async (text) => {
    expect(memoryOf(fake)?.[1]).toContain('4101');
    await sink.stdout(text);
  } })).toBe(0);
  expect(states(sink.out.join(''))).toEqual([
    expect.objectContaining({ name: null, pane: '%1', pid: 4101, state: 'ended', text: null }),
    expect.objectContaining({ pane: '%2', state: 'waits' }),
  ]);
  expect(memoryOf(fake)?.[1]).not.toContain('4101');
});

const withOtherWatch = (setup: ReturnType<typeof fixture>, onRead: number) => {
  const { fake, deps, watch } = setup;
  let reads = 0;
  const readTail = async (file: string, maxBytes: number) => {
    if (file === path(alpha) && ++reads === onRead) {
      expect((await watch(['%1'])).out).toContain('First.');
    }
    return fake.fs.readTail(file, maxBytes);
  };
  return { ...deps, fs: { ...fake.fs, readTail } };
};

it('omits a change that another watch reported before this output', async () => {
  const setup = fixture([alpha, beta]);
  setup.answer(alpha, 'First.');
  setup.answer(beta, 'Second.');
  const report = await call(['watch', '%1', '%2', '--json'], withOtherWatch(setup, 2));
  expect(states(report.out)).toEqual([expect.objectContaining({ pane: '%2', text: 'Second.' })]);
});

it('continues when another watch reported every change from the first poll', async () => {
  const setup = fixture([alpha]);
  setup.answer(alpha, 'First.');
  setup.world.onSleep = () => { setup.answer(alpha, 'Next answer.', 20_000); };
  const report = await call(['watch', '%1', '--json'], withOtherWatch(setup, 1));
  expect(states(report.out)).toEqual([expect.objectContaining({ pane: '%1', text: 'Next answer.' })]);
  expect(setup.fake.sleeps).toEqual([20_000]);
});

it('uses the normal error document after three consecutive list faults', async () => {
  const { world, watch, fake } = fixture([alpha]);
  world.listErrors = 3;
  const result = await watch(['%1', '--json']);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({ schema: 'factory.error/v1', error: { message: 'cannot read the session list' } });
  expect(fake.sleeps).toEqual([20_000, 20_000]);
});
