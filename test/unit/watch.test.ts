import { expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { runWatch } from '../../src/commands/watch.js';
import { ok } from '../../src/core/result.js';
import { recipes } from '../../src/recipes/index.js';
import { createFakeDeps, exited, registerRoot } from '../helpers/fake-deps.js';
import { seedConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { captureSink } from '../helpers/sink.js';

const home = '/placeholder/user';
const cwd = '/placeholder/project';
const at = Date.parse('2026-12-25T10:00:00Z');
const session = (pane: number, status = 'idle') => ({
  kind: 'interactive', pid: 4100 + pane, cwd, name: `demo_s${pane}`, status, waitingFor: null as string | null,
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
  const world = {
    rows: initial, listErrors: 0, folderQuestion: false, folderPanePid: null as number | null,
    unlistedPids: new Set<number>(), onSleep: () => {},
  };
  const fake = createFakeDeps({ cwd, env: { HOME: home }, now: new Date(at), run: ({ command, args }) => {
    if (command === 'claude') return world.listErrors-- > 0 ? exited(1) : exited(0, JSON.stringify(world.rows));
    if (command === 'ps') return exited(0, world.rows.map(({ pid }) => `${pid} 1 S`).join('\n'));
    if (command === 'tmux' && args[0] === 'capture-pane') return exited(0, world.folderQuestion ? recordedScreen('trust') : '');
    if (command === 'tmux' && args.some((arg) => arg.includes('session_name'))) {
      const pid = world.folderPanePid ?? (world.folderQuestion ? 4105 : null);
      return exited(0, pid === null ? '' : `%5|${pid}|0|demo|0|gamma`);
    }
    if (command === 'tmux') return exited(0, world.rows.map(({ pid }) => `%${pid - 4100}|${pid}|0|`).join('\n'));
    return exited(1);
  } });
  const deps = { ...fake, env: { ...fake.env, TMUX_PANE: pane },
    isRunning: (pid: number) => ok(world.unlistedPids.has(pid) || world.rows.some((row) => row.pid === pid)),
    sleep: async (ms: number) => {
      await fake.sleep(ms);
      world.onSleep();
    },
  };
  const answer = (row: Row, text: string, offset = 0, stopReason = 'end_turn') => {
    fake.seed(path(row), record(row, offset, 'assistant', { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text }] }));
  };
  const watch = (args: readonly string[] = ['--json'], from = pane) => call(['watch', ...args], { ...deps, env: { ...deps.env, TMUX_PANE: from } });
  return { world, fake, deps, answer, watch };
};

const run = async ({ deps }: ReturnType<typeof fixture>, ids: readonly string[] = []) => {
  const report = await runWatch(deps, ids, recipes);
  expect(report.ok).toBe(true);
  if (!report.ok) return null;
  expect((await report.value.afterOutput?.())?.ok).toBe(true);
  return report.value.json;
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
  expect((await watch(['%1'])).out).toBe('CHANGED:\ndemo_s1 (%1) done\n  Done.\n');
  expect((await watch(['%1'], '%8')).out).toContain('Done.');
});

it('sets answer lines apart from state rows in watch text only', async () => {
  const row = { ...alpha, name: 'Name\ncontinued' };
  const { answer, watch, deps } = fixture([row]);
  const text = 'Count complete.\n\ndemo_s2 (%2) ended';
  answer(row, text);
  const report = await watch(['%1']);
  expect(report.out).toBe('CHANGED:\nName continued (%1) done\n  Count complete.\n  \n  demo_s2 (%2) ended\n');
  expect(states((await watch(['%1', '--json'], '%8')).out)).toMatchObject([{ name: 'Name\ncontinued', text }]);
  expect((await call(['look', '%1', '--full'], deps)).out).toContain(`\n${text}\n`);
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

it('skips missed checks and waits 20 seconds after the check at wake', async () => {
  const { world, watch, fake } = fixture([]);
  world.onSleep = () => {
    if (fake.sleeps.length === 1) fake.advance(8 * 60 * 60_000 + 1_000);
    if (fake.sleeps.length === 2) world.rows = [alpha];
  };
  expect(states((await watch()).out)).toMatchObject([{ pane: '%1', state: 'ready' }]);
  expect(fake.calls.filter(({ command }) => command === 'claude')).toHaveLength(3);
  expect(fake.sleeps).toEqual([20_000, 20_000]);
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

it.each(['saved mark', 'previous poll'])('keeps the %s until the session starts after its folder question', async (source) => {
  const { world, watch, fake, answer } = fixture([]);
  const row = session(5);
  world.folderQuestion = true;
  expect(states((await watch()).out)).toMatchObject([{ pane: '%5', state: 'waits' }]);
  const saved = source === 'saved mark';
  world.folderQuestion = !saved;
  world.folderPanePid = row.pid;
  world.onSleep = () => {
    world.folderQuestion = false;
    if (fake.sleeps.length !== (saved ? 1 : 2)) return;
    world.rows = [row];
    answer(row, 'Ready for work.');
  };
  expect(states((await watch(saved ? ['--json'] : ['%5', '--json'])).out)).toEqual([
    expect.objectContaining({ pane: '%5', state: 'done', text: 'Ready for work.' }),
  ]);
});

it.each([
  ['folder question', 4105, 1], ['folder question', 4115, 0],
  ['listed session', 4105, 1], ['listed session', 4115, 0],
] as const)('reports the end of a %s with pane PID %i after %i more checks', async (source, pid, checks) => {
  const row = session(5);
  const folder = source === 'folder question';
  const { world, watch, fake } = fixture(folder ? [] : [waits(row)]);
  world.folderQuestion = folder;
  expect(states((await watch()).out)).toMatchObject([{ pane: '%5', state: 'waits' }]);
  world.folderQuestion = false;
  world.rows = [];
  world.folderPanePid = pid;
  world.onSleep = () => { if (fake.sleeps.length > 1) fake.setParentPid(1); };
  expect(states((await watch()).out)).toMatchObject([{ pane: '%5', pid: row.pid, state: 'ended' }]);
  expect(fake.sleeps).toHaveLength(checks);
});

const permission = { ...waits(alpha), waitingFor: 'permission prompt' };
const inputNeeded = { ...waits(alpha), waitingFor: 'input needed' };
const statusPath = `${home}/.claude/sessions/${alpha.pid}.json`;
const waitStatus = (fake: Fake, offset: number, overrides: object = {}) => {
  fake.seed(statusPath, JSON.stringify({ ...permission, statusUpdatedAt: at + offset, ...overrides }));
};
const toolCall = (id: string, name = 'Read') => ({ type: 'tool_use', id, name, input: {} });
const toolUse = (id: string, offset = 0) => record(alpha, offset, 'assistant', { role: 'assistant', content: [toolCall(id)] });
const toolReply = (id: string, offset = 1000) => record(alpha, offset, 'user', { content: [{ type: 'tool_result', tool_use_id: id }] });
const stopAfterNextPoll = (setup: ReturnType<typeof fixture>) => {
  const next = setup.fake.sleeps.length + 1;
  setup.world.onSleep = () => { if (setup.fake.sleeps.length >= next) setup.fake.setParentPid(1); };
};

it.each([
  ['main', false], ['subagent', false], ['main', true], ['subagent', true],
] as const)('reports the next %s permission dialog with the same reason (during a watch: %s)', async (source, duringWatch) => {
  const setup = fixture([permission]);
  if (source === 'main') setup.fake.seed(path(alpha), toolUse('first'));
  waitStatus(setup.fake, 0);
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits' }] });
  const next = () => {
    waitStatus(setup.fake, 1000);
    if (source === 'main') setup.fake.seed(path(alpha), toolUse('second', 1000));
  };
  if (duringWatch) {
    setup.world.onSleep = () => { if (setup.fake.sleeps.length === 1) next(); else setup.fake.setParentPid(1); };
  } else {
    next();
    stopAfterNextPoll(setup);
  }
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits', waitingFor: 'permission prompt' }] });
  expect(setup.fake.sleeps.length).toBe(duringWatch ? 1 : 0);
});

it.each([true, false])('reports a queued subagent dialog after the prior main tool result (status file: %s)', async (hasStatus) => {
  const setup = fixture([permission]);
  if (hasStatus) waitStatus(setup.fake, 0);
  setup.fake.seed(path(alpha), toolUse('main'));
  await run(setup);
  setup.fake.seed(path(alpha), toolUse('main') + toolReply('main') + toolUse('next', 2000));
  stopAfterNextPoll(setup);
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits', waitingFor: 'permission prompt' }] });
});

it.each(['missing', 'other session', 'broken'] as const)('uses the list reason when the status file is %s', async (kind) => {
  const setup = fixture([permission]);
  waitStatus(setup.fake, 0);
  if (kind === 'missing') setup.fake.files.delete(statusPath);
  await run(setup);
  if (kind === 'other session') waitStatus(setup.fake, 1000, { sessionId: beta.sessionId });
  if (kind === 'broken') setup.fake.seed(statusPath, '{');
  setup.world.onSleep = () => { setup.world.rows = [permission, beta]; };
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%2', state: 'ready' }] });
  setup.world.rows = [inputNeeded, beta];
  stopAfterNextPoll(setup);
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits', waitingFor: 'input needed' }] });
});

it.each([false, true])('learns a late tool ID without a repeat (same watch: %s)', async (sameWatch) => {
  const setup = fixture([permission]);
  waitStatus(setup.fake, 0);
  await run(setup);
  setup.world.onSleep = () => {
    const count = setup.fake.sleeps.length;
    if (count === 1) setup.fake.seed(path(alpha), toolUse('late'));
    if (count === 4 && sameWatch) setup.fake.seed(path(alpha), toolUse('late') + toolReply('late'));
    if (count === 4 && !sameWatch) setup.world.rows = [permission, beta];
    if (count > 4) setup.fake.setParentPid(1);
  };
  if (!sameWatch) {
    expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%2', state: 'ready' }] });
    setup.fake.seed(path(alpha), toolUse('late') + toolReply('late'));
  }
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits' }] });
  expect(setup.fake.sleeps.length).toBe(4);
});

it('does not repeat an open question after a parallel tool result', async () => {
  const setup = fixture([inputNeeded]);
  waitStatus(setup.fake, 0, { waitingFor: inputNeeded.waitingFor });
  const ask = record(alpha, 1000, 'assistant', { role: 'assistant', content: [
    { ...toolCall('question', 'AskUserQuestion'), input: { questions: [{ question: 'Which box?' }] } }, toolCall('parallel'),
  ] });
  setup.fake.seed(path(alpha), ask);
  expect(await run(setup)).toMatchObject({ sessions: [{ state: 'waits', question: 'Which box?' }] });
  setup.fake.seed(path(alpha), ask + toolReply('parallel', 2000));
  setup.world.onSleep = () => {
    if (setup.fake.sleeps.length === 1) setup.fake.seed(path(alpha), ask + toolReply('parallel', 2000) + record(alpha, 3000, 'user', {
      content: '<task-notification>Background task complete.</task-notification>',
    }));
    if (setup.fake.sleeps.length === 4) setup.world.rows = [inputNeeded, beta];
  };
  expect(await run(setup)).toMatchObject({ sessions: [expect.objectContaining({ pane: '%2', state: 'ready' })] });
  expect(setup.fake.sleeps.length).toBe(4);
});

it('reports an identical question again after a poll at work', async () => {
  const setup = fixture([waits(alpha)]);
  await run(setup);
  setup.world.rows = [busy(alpha)];
  setup.world.onSleep = () => { setup.world.rows = [waits(alpha)]; };
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits' }] });
});

it('keeps a question re-armed after a different session ends the watch', async () => {
  const setup = fixture([waits(alpha)]);
  await run(setup);
  setup.world.rows = [busy(alpha), beta];
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%2', state: 'ready' }] });
  setup.world.rows = [waits(alpha), beta];
  setup.world.onSleep = () => setup.fake.setParentPid(1);
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'waits' }] });
});

it('does not report an old answer again after a question', async () => {
  const setup = fixture([waits(alpha)]);
  setup.answer(alpha, 'Old answer.');
  await run(setup);
  setup.world.rows = [alpha];
  setup.world.onSleep = () => { setup.world.rows = [alpha, beta]; };
  expect(await run(setup)).toMatchObject({ sessions: [expect.objectContaining({ pane: '%2', state: 'ready' })] });
});

it('reports the end of a session seen only at work in a prior watch', async () => {
  const setup = fixture([]);
  setup.world.onSleep = () => { setup.world.rows = [busy(alpha), beta]; };
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%2', state: 'ready' }] });
  setup.world.rows = [beta];
  setup.world.onSleep = () => setup.fake.setParentPid(1);
  expect(await run(setup)).toMatchObject({ sessions: [{ pane: '%1', state: 'ended' }] });
});

it('uses the same caller mark outside tmux after the shell changes', async () => {
  const setup = fixture([caller, alpha], '');
  const { deps, fake, world } = setup;
  deps.run = (command, args, options) => {
    if (command === 'ps' && args.includes('lstart=')) return Promise.resolve(exited(0, 'Fri Dec 25 09:00:00 2026\n'));
    if (command === 'ps' && !args.includes('stat=')) {
      return Promise.resolve(exited(0, args[1] === String(deps.parentPid()) ? String(caller.pid) : '1'));
    }
    return fake.run(command, args, options);
  };
  setup.answer(alpha, 'Old answer.');
  await run(setup, ['%1']);
  fake.setParentPid(5300);
  world.onSleep = () => setup.answer(alpha, 'A new answer.', 20_000);
  expect(await run(setup, ['%1'])).toMatchObject({ sessions: [{ state: 'done', text: 'A new answer.' }] });
});

it('does not report an old session to a new caller that reuses a PID', async () => {
  const setup = fixture([alpha], '');
  const { deps, fake, world } = setup;
  let start = 'Fri Dec 25 09:00:00 2026\n';
  deps.run = (command, args, options) => command === 'ps' && args.includes('lstart=')
    ? Promise.resolve(exited(0, start)) : fake.run(command, args, options);
  await run(setup, ['%1']);
  start = 'Fri Dec 25 09:30:00 2026\n';
  world.rows = [waits(beta)];
  expect(await run(setup)).toMatchObject({ sessions: [expect.objectContaining({ pane: '%2', state: 'waits' })] });
});

it.each([false, true])('does not repeat an answer after a refresh (late listing: %s)', async (late) => {
  const setup = fixture([alpha]);
  setup.answer(alpha, 'Before refresh.');
  await run(setup, ['%1']);
  const refreshed = { ...alpha, pid: 4103 };
  setup.world.rows = late ? [] : [refreshed];
  expect(await run(setup)).toMatchObject({ sessions: [expect.objectContaining({ pid: alpha.pid, state: 'ended' })] });
  setup.world.rows = [refreshed];
  setup.world.onSleep = () => setup.answer(refreshed, 'After refresh.', 20_000);
  expect(await run(setup)).toMatchObject({ sessions: [{ pid: refreshed.pid, state: 'done', text: 'After refresh.' }] });
});

it('does not share an answer with a second process while the first still runs', async () => {
  const setup = fixture([alpha]);
  setup.answer(alpha, 'First answer.');
  await run(setup, ['%1']);
  setup.world.rows = [{ ...alpha, pid: 4103 }];
  setup.world.unlistedPids.add(alpha.pid);
  setup.world.onSleep = () => setup.fake.setParentPid(1);
  expect(await run(setup, ['%3'])).toMatchObject({ sessions: [{ pane: '%3', state: 'done', text: 'First answer.' }] });
});

it('reports a second question even when the last text answer is the same', async () => {
  const { watch, fake, answer } = fixture([inputNeeded]);
  answer(alpha, 'One answer.');
  waitStatus(fake, 0, { waitingFor: inputNeeded.waitingFor });
  expect(states((await watch(['%1', '--json'])).out)).toMatchObject([{ state: 'waits' }]);
  waitStatus(fake, 2000, { waitingFor: inputNeeded.waitingFor });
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
  const before = JSON.parse(memoryOf(fake)?.[1] ?? '{}') as { marks: Record<string, unknown> };
  answer(beta, 'A later answer.', 1000);
  await watch(['%1']);
  const memory = memoryOf(fake);
  const after = JSON.parse(memory?.[1] ?? '{}') as { marks: Record<string, unknown> };
  expect(before.marks['%2:4102']).toEqual({ state: 'done', atMs: at, sessionId: beta.sessionId, question: null });
  expect(after.marks['%2:4102']).toEqual(before.marks['%2:4102']);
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
