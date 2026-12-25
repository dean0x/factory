import { describe, expect, it, vi } from 'vitest';
import type { RequestState } from '../../src/board/decide.js';
import { exitCodeOf, failure, safetyRefusal, type CliResult } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { commandTable } from '../../src/cli/table.js';
import type { WorkerOptions } from '../../src/commands/worker.js';
import { hookSettingsPlaceOf, ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { launchArgv } from '../../src/launch/argv.js';
import { paneBindArgs } from '../../src/launch/tmux.js';
import { env, files, guardIds, relayedMarker, type HookEvent } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { relayOutput, relayWorker } from '../../src/workers/relay.js';
import { summonWorker } from '../../src/workers/slot.js';
import { APPROVAL_ID, approvalRequest } from '../helpers/approval-go.js';
import { boardText } from '../helpers/board-node.js';
import { withChecksOff } from '../helpers/checks-off.js';
import { FOLDER_ORIGINS, createFakeDeps, exited, registerRoot, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { runWorker } from '../helpers/package-registry.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';
import { HOME, NODE, workerPane } from '../helpers/slot-fixture.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture } from '../helpers/tmux-fake.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';
import { atWait, endsPane, withProgram, type Program } from '../helpers/worker-program.js';

const WORKER = 'alpha';
const PANE = '%3';
const SESSION = 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const OTHER_SESSION = 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd';
const COPY = `${HOME}/work-copies/web/${WORKER}`;
const SETTINGS = hookSettingsPlaceOf(COPY).file;
const LAYOUT = layoutOf(HOME);
const LAST_SEEN = `${LAYOUT.heartbeatDir}/${SESSION}`;
const NOW = Date.parse('2030-01-03T00:00:00Z');
const IDLE_AT = NOW - 60_000;
const EXPECTED_LINE = 'The request D-1 is closed. Read the answer: factory decide read D-1';
const { title } = approvalRequest();
const ANSWERED: RequestState = { kind: 'answered', date: '2030-01-02', request: null };

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const coordinatorWords = () => {
  const argv = launchArgv({ home: HOME, coordinatorDir: LAYOUT.coordinatorDir, stateDir: LAYOUT.stateDir,
    sessionId: NODE, projects: [], effort: 'high', model: 'default', proxyBaseUrl: null, path: '/bin', agent: 'claude' });
  if (!argv.ok) throw new Error(argv.error);
  return argv.value;
};

const writesLine = (event: HookEvent, sessionId = SESSION): Program => async ({ deps }) => {
  if (sessionId !== SESSION) valueOf(await writeWorkerSession(deps, HOME, WORKER, sessionId));
  valueOf(await writeLastSeen(deps, HOME, sessionId, { kind: 'event', event }, WORKER));
};

interface Setup {
  readonly pane?: Partial<PaneFixture>;
  readonly tmux?: TmuxFixture;
  readonly rebind?: { readonly field: number; readonly value: string };
}

const validRelay = async (setup: Setup = {}) => {
  const config = sampleConfig();
  const server = tmuxHandler({ sessions: { [NODE]: HOME }, coordinatorCommands: { [NODE]: coordinatorWords() },
    panes: [workerPane(WORKER, { pid: 4777, screen: 'Task done.\n\n> ', ...setup.pane })], ...setup.tmux });
  const git = gitHandler();
  const order: string[] = [];
  const bind = paneBindArgs(PANE, WORKER);
  if (!bind.ok) throw new Error(bind.error);
  let binds = 0;
  const deps = withFsWatch(createFakeDeps({ cwd: '/w', os: 'darwin', now: new Date(IDLE_AT),
    env: { PATH: '/bin', [env.stateHome]: '/state', [env.tmuxPane]: '%2', [env.session]: 'beta' },
    run: (call) => {
      if (call.command === 'ps') return exited(0, '10:00\n');
      if (call.command === 'git') return git.handler(call);
      if (call.command !== 'tmux') return failure('unexpected command');
      if (call.args[0] === 'send-keys') order.push('keys');
      if (call.args[0] === 'capture-pane') order.push('screen');
      if (call.args.includes('#{pane_synchronized}')) order.push('single input');
      const result = server.handler(call);
      if (call.args.join(' ') !== bind.value.join(' ')) return result;
      order.push('bind');
      binds += 1;
      const change = setup.rebind;
      if (!result.ok || binds !== 2 || change === undefined) return result;
      const fields = result.value.stdout.split('|');
      fields[change.field] = change.value;
      return exited(result.value.exitCode, fields.join('|'), result.value.stderr);
    },
  }), (method, path) => {
    if (method === 'readTextLimited' && path === LAST_SEEN) order.push('last seen');
  });
  deps.seed(SETTINGS, JSON.stringify(ownSettingsEntries));
  deps.mtimes.set(SETTINGS, NOW - 3_600_000);
  valueOf(await writeWorkerRecord(deps, HOME, { id: WORKER, project: 'web', workCopy: COPY, branch: `worker/${WORKER}` }));
  valueOf(await writeWorkerSession(deps, HOME, WORKER, SESSION));
  valueOf(await writeLastSeen(deps, HOME, SESSION, { kind: 'event', event: 'Stop' }, WORKER));
  await deps.sleep(60_000);
  deps.sleeps.length = 0;
  order.length = 0;
  const readState = vi.fn<(id: string) => Promise<CliResult<RequestState>>>().mockResolvedValue(ok(ANSWERED));
  const run = (using = deps, id = APPROVAL_ID) => relayWorker(using, { home: HOME, config, workerId: WORKER, id }, readState);
  return { deps, tmux: server.log, config, order, readState, run };
};

type World = Awaited<ReturnType<typeof validRelay>>;

const sendCalls = (world: World) => world.tmux.calls.filter(({ args }) => args[0] === 'send-keys');

const expectRefusal = (result: CliResult<unknown>, code: number, message: string, remedy: string | undefined) => {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(exitCodeOf[result.error.kind], result.error.message).toBe(code);
  expect(result.error.message).toContain(message);
  if (remedy !== undefined) expect(result.error.hint ?? '').toContain(remedy);
};

const refuses = async (world: World, code: number, message: string, remedy: string, using = world.deps) => {
  const result = await world.run(using);
  expectRefusal(result, code, message, remedy);
  expect(sendCalls(world)).toEqual([]);
  return result;
};

const confirms = (world: World, using = world.deps, event: HookEvent = 'UserPromptSubmit') =>
  world.run(withProgram(using, world.tmux, atWait(1, writesLine(event))));

type Origin = (typeof FOLDER_ORIGINS)[number][1];
const LOG = `${LAYOUT.stateDir}/${files.decisionLog}`;
const WAITING = `${LAYOUT.stateDir}/${files.waiting}`;
const CLOSED = { item: `${APPROVAL_ID}: ${title}`, date: '2030-01-02', decision: 'Use the plan' };
const PASSED_ON = 'owner answer, passed on, caller not checked, no owner proof';
const CLOSED_ROWS = [
  { name: 'an answer of the owner', row: { ...CLOSED, by: 'owner', request: 'Private request text' } },
  { name: 'a relayed close', row: { ...CLOSED, decider: 'coordinator', relayed: relayedMarker } },
  { name: 'a plain close of the coordinator', row: { ...CLOSED, decider: 'coordinator' } },
  { name: 'a close with no decider', row: CLOSED },
  { name: 'a passed-on answer', row: { ...CLOSED, passed_on: PASSED_ON, relayed_by: 'session-2' } },
] as const;

const seedLog = (deps: FakeDeps, ...rows: readonly Record<string, unknown>[]) => deps.seed(LOG, JSON.stringify({ rows }));
const seedWaiting = (deps: FakeDeps, ...items: readonly Record<string, unknown>[]) => deps.seed(WAITING, JSON.stringify({ intro: '', groups: [], items }));

const validCommandRelay = async (origin: Origin, setup?: Setup) => {
  const world = await validRelay(setup);
  const { deps, config } = world;
  seedConfig(deps, HOME, config);
  registerRoot(deps, HOME, NODE, [], origin);
  deps.seed(`${LAYOUT.stateDir}/${files.board}`, boardText());
  seedWaiting(deps);
  seedLog(deps, CLOSED_ROWS[0].row);
  return world;
};

const relayOptions = { words: ['relay', WORKER], home: HOME, project: undefined, duration: undefined, yes: false, decision: APPROVAL_ID };
type Change = (world: World) => FakeDeps | void | Promise<FakeDeps | void>;
interface CommandRefusal {
  readonly name: string;
  readonly code: number;
  readonly message: string;
  readonly remedy: string | undefined;
  readonly change?: Change;
  readonly setup?: Setup;
  readonly options?: Partial<WorkerOptions>;
  readonly keyCalls?: number;
}
const refusal = (name: string, code: number, message: string, remedy: string | undefined, details?: Omit<CommandRefusal, 'name' | 'code' | 'message' | 'remedy'>): CommandRefusal =>
  ({ name, code, message, remedy, ...details });
const pastKeys = (world: World, action: Program) => withProgram(world.deps, world.tmux, atWait(1, action));

describe.each(FOLDER_ORIGINS)('worker relay in %s', (_title, origin) => {
  it.each(CLOSED_ROWS)('points a worker to $name from the session of another worker, and reports success in JSON', async ({ row }) => {
    const world = await validCommandRelay(origin);
    seedLog(world.deps, row);
    const sink = captureSink();
    const deps = pastKeys(world, writesLine('UserPromptSubmit'));
    const code = await runCli(['worker', 'relay', WORKER, '--decision', APPROVAL_ID, '--home', HOME, '--json'], deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toEqual({ schema: 'factory.worker-relay/v1', id: WORKER, decision: APPROVAL_ID, pane: PANE, confirmed: true });
    expect(world.tmux.typed().find(({ literal }) => literal)?.text).toBe(EXPECTED_LINE);
  });

  it.each([
    refusal('a noncanonical id', 2, 'canonical decision id', 'Use an id of the form D-1', { options: { decision: 'D-03' } }),
    refusal('a missing worker record', 2, 'worker alpha has no record', 'factory worker relay ID --decision D-1', {
      change: ({ deps }) => { deps.files.delete(workerPathsOf(HOME, WORKER).recordFile); },
    }),
    refusal('an unknown id', 2, 'there is no request D-2', 'factory request list', { options: { decision: 'D-2' } }),
    refusal('an open request', 1, 'request D-1 is still open', 'factory decide D-1 <option>', {
      change: ({ deps }) => { seedWaiting(deps, approvalRequest()); seedLog(deps); },
    }),
    refusal('an answer that also holds the passed-on key', 1, 'holds the key passed_on and also the key by', 'factory request add', {
      change: ({ deps }) => seedLog(deps, { ...CLOSED_ROWS[0].row, passed_on: PASSED_ON }),
    }),
    refusal('a damaged decision log', 1, files.decisionLog, undefined, { change: ({ deps }) => deps.seed(LOG, '{') }),
    refusal('an unbound pane', 4, 'did not start it for that worker', 'clear its mark', { setup: { pane: { command: ['sh'] } } }),
    refusal('a pane in view', 3, 'a summon shows it there', 'factory layout', {
      change: async ({ deps }) => { valueOf(await summonWorker(deps, { home: HOME, session: NODE, workerId: WORKER, minutes: 15 })); },
    }),
    refusal('settings that changed after the session started', 3, 'changed after the session started', 'factory restart alpha', {
      change: ({ deps }) => { deps.mtimes.set(SETTINGS, NOW); },
    }),
    refusal('a missing last-seen line', 3, 'cannot use the last-seen line', 'Wait until the session reports', {
      change: ({ deps }) => { deps.files.delete(LAST_SEEN); },
    }),
    ...([
      ['PreToolUse', 'is busy', 'Wait until it waits at its prompt'], ['Notification', 'waits for an answer', 'answer the dialog'],
    ] as const).map(([event, message, remedy]) => refusal(event, 1, message, remedy, {
      change: async ({ deps }) => { valueOf(await writeLastSeen(deps, HOME, SESSION, { kind: 'event', event }, WORKER)); },
    })),
    refusal('a pane with synchronized input', 4, 'single-pane input', 'synchronize-panes is off', {
      setup: { tmux: { synchronizedPanes: [PANE] } }, change: ({ deps }) => withChecksOff(deps, [guardIds.paneSafety]),
    }),
    refusal('a pane process change', 3, 'process of the pane %3 changed', 'Look at the pane %3 in tmux', { setup: { rebind: { field: 1, value: '4778' } } }),
    refusal('a pane end during the checks', 3, 'ended while the checks ran', 'factory worker resume alpha', { setup: { rebind: { field: 2, value: '1' } } }),
    refusal('a pane in tmux mode', 3, 'is in a mode of tmux', 'Press q', { setup: { tmux: { panesInMode: [PANE] } } }),
    refusal('a numbered list of choices', 3, 'numbered list of choices', 'answer the dialog there', {
      setup: { pane: { screen: 'Choose:\n❯ 1. Yes\n  2. No' } }, change: ({ deps }) => withChecksOff(deps, [guardIds.paneSafety]),
    }),
    refusal('a key run fault', 1, 'send-keys failed', undefined, {
      setup: { tmux: { failing: 'send-keys' } }, keyCalls: 2,
    }),
    refusal('no later turn', 3, 'typed, not confirmed', 'factory worker summon alpha', { keyCalls: 1 }),
    refusal('a pane end after the keys', 1, 'pane %3 of the worker alpha is gone', 'factory worker resume alpha', {
      change: (world) => pastKeys(world, endsPane), keyCalls: 1,
    }),
  ])('refuses $name with exit $code', async ({ setup, change, options, code, message, remedy, keyCalls = 0 }) => {
    const world = await validCommandRelay(origin, setup);
    const deps = (await change?.(world)) ?? world.deps;
    expectRefusal(await runWorker(deps, { ...relayOptions, ...options }), code, message, remedy);
    expect(sendCalls(world)).toHaveLength(keyCalls);
  });
});

it('shows the exact relay usage in worker help', () => {
  expect(commandTable.find(({ name }) => name === 'worker')?.usage).toContain('factory worker relay ID --decision D-n [--home DIR]');
});

it('types one literal line for the confirmed decision and prints only its identifiers', async () => {
  const world = await validRelay();
  const result = await confirms(world);
  expect(result.ok, result.ok ? undefined : result.error.message).toBe(true);
  if (!result.ok) return;
  const output = relayOutput(result.value);
  expect(world.readState).toHaveBeenCalledExactlyOnceWith('D-1');
  expect(world.tmux.typed()).toEqual([
    { pane: PANE, literal: false, text: 'C-u' }, { pane: PANE, literal: true, text: EXPECTED_LINE }, { pane: PANE, literal: false, text: 'Enter' },
  ]);
  expect(sendCalls(world)).toHaveLength(1);
  expect(world.deps.calls.filter(({ command }) => command === 'git')).toEqual([]);
  expect(world.order.slice(0, world.order.indexOf('keys') + 1)).toEqual([
    'bind', 'last seen', 'screen', 'single input', 'bind', 'last seen', 'keys',
  ]);
  expect(output.lines).toHaveLength(2);
  expect(output.lines[0]).toMatchObject({ level: 'ok', text: 'Pointed the worker alpha to D-1 in pane %3.' });
  expect(output.json).toEqual({ schema: 'factory.worker-relay/v1', id: WORKER, decision: 'D-1', pane: PANE, confirmed: true });
  expect(JSON.stringify(output)).not.toMatch(/Private|\.factory/);
});

it('matches the measured size and stays within the budget for a relay', async () => {
  const world = await validRelay();
  const output = relayOutput(valueOf(await confirms(world)));
  const tokens = tokensOf(plainText(output));
  const row = budgetRow(12);
  expect(row.measured).toBe(tokens);
  expect(tokens).toBeLessThanOrEqual(row.budget);
});

it.each(['d-3', 'D-03', 'D-0', 'D-1 D-2', 'D-1\n'])('refuses a noncanonical id %j before any read', async (id) => {
  const world = await validRelay();
  const before = world.deps.calls.length;
  expectRefusal(await world.run(world.deps, id), 2, 'canonical decision id', 'Use an id of the form D-1');
  expect(world.readState).not.toHaveBeenCalled();
  expect(world.deps.calls).toHaveLength(before);
});

it('refuses an absent worker record before the board read', async () => {
  const world = await validRelay();
  world.deps.files.delete(workerPathsOf(HOME, WORKER).recordFile);
  await refuses(world, 2, 'worker alpha has no record', 'factory worker relay ID --decision D-1');
  expect(world.readState).not.toHaveBeenCalled();
});

it.each([
  [{ kind: 'open' }, 1, 'request D-1 is still open', 'factory decide D-1 <option>'],
  [{ kind: 'unknown' }, 2, 'there is no request D-1', 'factory request list'],
] as const)('refuses the request state %j before a worker pane read', async (state, code, message, remedy) => {
  const world = await validRelay();
  world.readState.mockResolvedValue(ok(state));
  await refuses(world, code, message, remedy);
  expect(world.order).toEqual([]);
});

it('passes through a fault of the board read', async () => {
  const world = await validRelay();
  const error = safetyRefusal('the board guard is off', 'Check the board.');
  world.readState.mockResolvedValue(error);
  expect(await refuses(world, 4, 'the board guard is off', 'Check the board.')).toEqual(error);
});

describe.each([false, true])('without the checks of the other worker commands: %s', (off) => {
  const using = (world: World, guard: string) => off ? withChecksOff(world.deps, [guard]) : world.deps;

  it.each([
    ['PreToolUse', 'is busy', 'Wait until it waits at its prompt'],
    ['Notification', 'waits for an answer', 'answer the dialog'],
  ] as const)('refuses a last-seen line with %s', async (event, message, hint) => {
    const world = await validRelay();
    valueOf(await writeLastSeen(world.deps, HOME, SESSION, { kind: 'event', event }, WORKER));
    await refuses(world, 1, message, hint, using(world, guardIds.paneSafety));
  });

  it('refuses a numbered choice list', async () => {
    const world = await validRelay({ pane: { screen: 'Choose:\n❯ 1. Yes\n  2. No' } });
    await refuses(world, 3, 'numbered list of choices', 'answer the dialog there', using(world, guardIds.paneSafety));
  });

  it('refuses a pane in view', async () => {
    const world = await validRelay();
    valueOf(await summonWorker(world.deps, { home: HOME, session: NODE, workerId: WORKER, minutes: 15 }));
    await refuses(world, 3, 'a summon shows it there', 'factory layout', using(world, guardIds.paneSafety));
  });

  it('refuses an unbound pane', async () => {
    const world = await validRelay({ pane: { command: ['sh'] } });
    await refuses(world, 4, 'did not start it for that worker', 'clear its mark', using(world, guardIds.paneSafety));
  });
});

it('does its work for a caller with no session, no tmux pane and no terminal', async () => {
  const world = await validRelay();
  const deps = { ...world.deps, stdinIsTTY: false, stdoutIsTTY: false,
    env: { ...world.deps.env, [env.session]: undefined, [env.tmuxPane]: undefined, [env.claudeCode]: '1' } };
  expect((await confirms(world, deps)).ok).toBe(true);
});

it.each([false, true])('refuses a missing last-seen line before the final bind, without the pane checks: %s', async (off) => {
  const world = await validRelay();
  world.deps.files.delete(LAST_SEEN);
  const using = off ? withChecksOff(world.deps, [guardIds.paneSafety]) : world.deps;
  await refuses(world, 3, 'cannot use the last-seen line', 'Wait until the session reports', using);
  expect(world.order.filter((event) => event === 'bind')).toHaveLength(1);
});

it('refuses settings that changed after the session started', async () => {
  const world = await validRelay();
  world.deps.mtimes.set(SETTINGS, NOW);
  await refuses(world, 3, 'changed after the session started', 'factory restart alpha');
});

it.each([
  [{ field: 1, value: '4778' }, 3, 'process of the pane %3 changed', 'Look at the pane %3 in tmux'],
  [{ field: 2, value: '1' }, 3, 'ended while the checks ran', 'factory worker resume alpha'],
] as const)('refuses a final pane read that shows %s', async (rebind, code, message, hint) => {
  const world = await validRelay({ rebind });
  await refuses(world, code, message, hint);
  expect(world.order).toEqual(['bind', 'last seen', 'screen', 'single input', 'bind']);
});

it('refuses tmux mode', async () => {
  await refuses(await validRelay({ tmux: { panesInMode: [PANE] } }), 3, 'is in a mode of tmux', 'Press q');
});

it.each([
  ['a prompt submit', SESSION, 'UserPromptSubmit', NOW],
  ['a later stop', SESSION, 'Stop', NOW],
  ['a session change with the same event time', OTHER_SESSION, 'Stop', IDLE_AT],
] as const)('refuses %s during the screen check without keys or a confirm wait', async (_name, sessionId, event, at) => {
  const world = await validRelay();
  const deps: FakeDeps = { ...world.deps, run: async (command, args, options) => {
    if (command === 'tmux' && args[0] === 'capture-pane') {
      const eventDeps = { ...world.deps, now: () => new Date(at) };
      valueOf(await writeLastSeen(eventDeps, HOME, sessionId, { kind: 'event', event }, WORKER));
      if (sessionId !== SESSION) valueOf(await writeWorkerSession(world.deps, HOME, WORKER, sessionId));
    }
    return world.deps.run(command, args, options);
  } };
  await refuses(world, 3, 'the last-seen line of the worker alpha changed', 'factory worker relay alpha --decision D-1', deps);
  expect(world.deps.sleeps).toEqual([]);
});

it.each(['PreToolUse', 'Stop'] as const)('confirms on a later %s from the same session', async (event) => {
  const world = await validRelay();
  expect((await confirms(world, world.deps, event)).ok).toBe(true);
  expect(world.deps.sleeps).toEqual([1000]);
});

it.each([
  ['an older turn', undefined, 'came before the typed line'],
  ['another session', writesLine('UserPromptSubmit', OTHER_SESSION), 'another session'],
  ['a notification from another session', writesLine('Notification', OTHER_SESSION), 'another session'],
  ['Notification', writesLine('Notification'), 'last event is Notification'],
  ['SessionStart', writesLine('SessionStart'), 'last event is SessionStart'],
] as const)('does not confirm on %s', async (_name, action, reason) => {
  const world = await validRelay();
  const deps = action === undefined ? world.deps : withProgram(world.deps, world.tmux, atWait(1, action));
  const result = await world.run(deps);
  expectRefusal(result, 3, 'typed, not confirmed', 'factory worker summon alpha');
  if (!result.ok) {
    expect(result.error.message).toContain(reason);
    expect(result.error.hint).toContain('types the line again');
  }
  expect(world.deps.sleeps).toEqual(Array.from({ length: 10 }, () => 1000));
  expect(sendCalls(world)).toHaveLength(1);
});

it('refuses after the pane ends during confirmation', async () => {
  const world = await validRelay();
  const result = await world.run(withProgram(world.deps, world.tmux, atWait(1, endsPane)));
  expectRefusal(result, 1, 'pane %3 of the worker alpha is gone', 'factory worker resume alpha');
  expect(world.deps.sleeps).toEqual([1000]);
  expect(sendCalls(world)).toHaveLength(1);
});

it('makes one clean-up call after the key run fails and does not poll for confirmation', async () => {
  const world = await validRelay({ tmux: { failing: 'send-keys' } });
  const result = await world.run();
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(exitCodeOf[result.error.kind]).toBe(1);
    expect(result.error.message).toContain('send-keys failed');
  }
  expect(sendCalls(world)).toHaveLength(2);
  expect(sendCalls(world)[1]?.args).toEqual(['send-keys', '-t', PANE, 'C-u']);
  expect(world.deps.sleeps).toEqual([]);
});
