import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { runCli } from '../../src/cli/run.js';
import type { CliResult } from '../../src/cli/errors.js';
import { refreshRunPath, refreshWait, type HookEvent } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeCoordinatorSession, writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { claimRefreshRun, readRefreshRun, scheduleRefreshRun, updateRefreshRun } from '../../src/workers/refresh-record.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { claudeFileText, noSetupTexts, workerFileText } from '../helpers/blocks.js';
import { CLAUDE_ENV, seedConversations } from '../helpers/conversation.js';
import { createFakeDeps, exited, FAKE_PROGRAM_ARGV, type FakeDeps, type RunCall } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { seedListedNode } from '../helpers/listed-node.js';
import { seedOwnHooks, settingsFileOf, STATE_ENV } from '../helpers/role-delivery.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { tmuxHandler, type TmuxFixture } from '../helpers/tmux-fake.js';
import { coordinatorWordsOf, launchWordsOf } from '../helpers/worker-launch-words.js';

const HOME = '/test/node with spaces';
const NODE = 'demo';
const COORDINATOR = '00000000-0000-4000-8000-000000000001';
const ALPHA = '00000000-0000-4000-8000-000000000002';
const BETA = '00000000-0000-4000-8000-000000000003';
const FILES = layoutOf(HOME);
const SETTINGS = settingsFileOf(FILES.coordinatorDir);
const RUN_FILE = join(HOME, refreshRunPath);
const CALLER = { caller: 'pane', coordinatorPane: true } as const;
const ALPHA_PANE = { id: '%10', session: NODE, pid: 4800, options: { '@worker': 'alpha' }, command: launchWordsOf(HOME, 'alpha') };
const OTHER_PANE = { ...ALPHA_PANE, id: '%12', session: 'other' };
const BETA_PANE = { ...ALPHA_PANE, id: '%11', pid: 4801, options: { '@worker': 'beta' }, command: launchWordsOf(HOME, 'beta') };

const value = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

interface Setup {
  readonly tmux?: TmuxFixture;
  readonly inside?: boolean;
  readonly claim?: boolean;
  readonly terminal?: boolean;
  /** True: the config names a proxy for each session. */
  readonly proxy?: boolean;
  readonly workerEvent?: HookEvent;
  /** A worker beta with this folder of the user, and a live pane. The home folder of the user is `/owner`. */
  readonly betaFolder?: string;
  /** True: the disk holds the conversation of beta. */
  readonly betaConversation?: boolean;
}

const make = async (setup: Setup = {}) => {
  const { handler, log } = tmuxHandler({
    sessions: { [NODE]: HOME, other: '/test/other' },
    coordinatorCommands: { [NODE]: coordinatorWordsOf(HOME, NODE) },
    panes: [ALPHA_PANE, ...(setup.betaFolder === undefined ? [] : [BETA_PANE]), OTHER_PANE],
    ...setup.tmux,
  });
  const coordinator = log.panes().find((pane) => pane.session === NODE && pane.window === 'view');
  const git = gitHandler({ repos: { [HOME]: {}, [FILES.stateDir]: {} } });
  const calls: RunCall[] = [];
  const renderedBeforeWindow: string[] = [];
  const base = createFakeDeps({
    cwd: '/test', os: 'darwin', stdinIsTTY: setup.terminal ?? false, stdoutIsTTY: setup.terminal ?? false,
    prompt: () => ({ ok: true, value: 'y' }),
    env: {
      ...STATE_ENV, PATH: '/bin:/path with spaces', TMUX_PANE: setup.inside === true ? coordinator?.id : OTHER_PANE.id,
      ...(setup.betaFolder === undefined ? {} : { HOME: '/owner' }),
      ...(setup.betaConversation === true ? CLAUDE_ENV : {}),
    },
  });
  const deps: FakeDeps = {
    ...base,
    run: async (command, args, options) => {
      const call = { command, args, cwd: options?.cwd };
      calls.push(call);
      if (call.command === 'git') return git.handler(call);
      if (call.command === 'ps' && call.args[1] === 'lstart=') return exited(0, 'Wed Jan  2 03:00:00 2030\n');
      if (call.command === 'ps' && call.args[1] === 'etime=') return exited(0, '08:00:00\n');
      if (call.command === 'tmux' && call.args[0] === 'new-window') {
        renderedBeforeWindow.push(deps.files.get(SETTINGS) ?? '');
        if (setup.claim === true) {
          const record = value(await readRefreshRun(deps, HOME));
          if (record === null) throw new Error('no refresh record before the runner started');
          value(await claimRefreshRun(deps, HOME, record.token));
        }
      }
      return handler(call);
    },
  };
  const sample = sampleConfig();
  const proxied = setup.proxy === true ? {
    session: { ...sample.core.session, proxy: 'local' },
    proxies: [{ id: 'local', base_url: 'http://127.0.0.1:8080', health: '/health', on_fail: 'direct' as const }],
  } : {};
  const config = {
    ...sample, core: { ...sample.core, owner: { display: 'factory' }, ...proxied },
  };
  seedListedNode(deps, HOME, config);
  for (const tool of ['tmux', 'claude']) deps.seed(`/bin/${tool}`, '');
  deps.seedDir(join(FILES.stateDir, '.git'));
  deps.seedDir(join(HOME, 'web'));
  deps.seed(FILES.claudeMd, claudeFileText(config));
  deps.seed(FILES.workerMd, workerFileText(config, noSetupTexts));
  seedOwnHooks(deps, FILES.coordinatorDir);
  const workCopy = join(HOME, 'work-copies/web/alpha');
  seedOwnHooks(deps, workCopy);
  value(await writeWorkerRecord(deps, HOME, { id: 'alpha', project: 'web', workCopy, branch: 'worker/alpha' }));
  value(await writeWorkerSession(deps, HOME, 'alpha', ALPHA));
  value(await writeLastSeen(deps, HOME, ALPHA, { kind: 'event', event: setup.workerEvent ?? 'Stop' }, 'alpha'));
  value(await writeCoordinatorSession(deps, HOME, COORDINATOR));
  value(await writeLastSeen(deps, HOME, COORDINATOR, { kind: 'event', event: 'Stop' }, NODE));
  if (setup.betaFolder !== undefined) {
    seedOwnHooks(deps, setup.betaFolder);
    value(await writeWorkerRecord(deps, HOME, { id: 'beta', folder: setup.betaFolder }));
    value(await writeWorkerSession(deps, HOME, 'beta', BETA));
    value(await writeLastSeen(deps, HOME, BETA, { kind: 'event', event: 'Stop' }, 'beta'));
  }
  if (setup.betaConversation === true) seedConversations(deps, BETA);
  const run = async (...args: string[]) => {
    const sink = captureSink();
    const code = await runCli(['refresh', '--home', HOME, ...args], deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };
  const changes = () => calls.filter(({ command, args }) => command === 'tmux' &&
    ['new-window', 'split-window', 'respawn-pane', 'kill-pane', 'send-keys', 'set-option'].includes(args[0] ?? ''));
  return { deps, run, changes, coordinator, renderedBeforeWindow };
};

type Lab = Awaited<ReturnType<typeof make>>;
const expectNoAct = (lab: Lab): void => {
  expect(lab.deps.terminated).toEqual([]);
  expect(lab.changes()).toEqual([]);
};

const refuse = async (lab: Lab, code: number, reason: string, remedy: string, ...args: string[]) => {
  const before = [...lab.deps.files];
  const result = await lab.run(...args);
  expect(result.code, result.err).toBe(code);
  expect(result.err).toContain(reason);
  expect(result.err).toContain(`"factory ${remedy}"`);
  expect([...lab.deps.files]).toEqual(before);
  expectNoAct(lab);
};

const warning = 'background tasks, crons and watches';
const draftLimit = 'Refresh cannot see unsent drafts or menus that send no hook event.\n';
const draftAdvice = 'Save drafts before refresh. Do not type in the panes until it ends.';

it('warns in the dry run that drafts and menus can go unseen', async () => {
  const lab = await make();
  const result = await lab.run('--dry-run');
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain(draftLimit);
  expect(result.out).toContain(draftAdvice);
});

it('shows pane, state, resume id state, order, caps and the folder count without a change', async () => {
  const lab = await make({ inside: true, terminal: true, workerEvent: 'PreToolUse' });
  const { statusLine: _, ...settings } = ownSettingsEntries;
  lab.deps.seed(SETTINGS, JSON.stringify(settings));
  const before = [...lab.deps.files];
  const result = await lab.run('--dry-run');
  expect(result.code, result.err).toBe(0);
  expect(result.out).toMatch(/1\. worker alpha: pane %10; busy; resume id owned/);
  expect(result.out).toContain(`2. coordinator ${NODE}: pane ${lab.coordinator?.id}; idle; resume id owned`);
  for (const line of ['Caller: pane (coordinator)', '60 min per phase', '10 s', 'Folder questions: up to 5', warning]) {
    expect(result.out).toContain(line);
  }
  expect(result.out).not.toContain(OTHER_PANE.id);
  expect([...lab.deps.files]).toEqual(before);
  expect(lab.deps.prompts).toEqual([]);
  expectNoAct(lab);
});

it('shows only live targets, and names a bound pane with no record as skipped', async () => {
  const ghost = { ...ALPHA_PANE, id: '%11', options: { '@worker': 'ghost' }, command: launchWordsOf(HOME, 'ghost') };
  const lab = await make({ tmux: { panes: [ghost, OTHER_PANE] } });
  const result = await lab.run('--dry-run');
  expect(result.code, result.err).toBe(0);
  expect(result.out).not.toContain('worker alpha');
  expect(result.out).toContain('worker ghost: pane %11; unknown; resume id missing; skip');
  expect(result.err).toContain('The worker ghost is not restarted: it has no record.');
  expectNoAct(lab);
});

it('saves a skip for a live pane with no worker record without an idle wait', async () => {
  const ghost = { ...ALPHA_PANE, id: '%11', options: { '@worker': 'ghost' }, command: launchWordsOf(HOME, 'ghost') };
  const lab = await make({ tmux: { panes: [ghost, OTHER_PANE] } });
  await lab.run();
  expect(lab.deps.warned).toContain('The worker ghost is not restarted: it has no record. Check its pane. Run "factory refresh" again.');
  expect(lab.deps.sleeps).not.toContain(refreshWait.intervalMs);
  expect(lab.deps.terminated).not.toContain(ghost.pid);
  expect(value(await readRefreshRun(lab.deps, HOME))).toMatchObject({
    workerIds: [],
    outcomes: expect.arrayContaining([{
      role: 'worker', id: 'ghost', status: 'skipped', warning: 'The worker ghost is not restarted: it has no record.',
      remedy: 'Check its pane. Run "factory refresh" again.',
    }]),
  });
});

it('says that nothing runs when the node has no session', async () => {
  const lab = await make({ tmux: { sessions: {}, panes: [] } });
  const result = await lab.run();
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('nothing runs');
  expect(lab.deps.files.has(RUN_FILE)).toBe(false);
  expectNoAct(lab);
});

it('renders start files before it starts one detached runner with argument words', async () => {
  const lab = await make({ inside: true, claim: true, terminal: true });
  const { statusLine: _, ...settings } = ownSettingsEntries;
  lab.deps.seed(SETTINGS, JSON.stringify(settings));
  const result = await lab.run();
  const record = value(await readRefreshRun(lab.deps, HOME));
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain(`SCHEDULED: ${record?.runId}`);
  expect(result.out).toContain('"factory refresh --result"');
  expect(lab.deps.warned.join('\n')).toContain(warning);
  expect(lab.deps.warned).toContain(draftAdvice);
  expect(result.out).not.toContain(record?.token);
  const windows = lab.changes().filter(({ args }) => args[0] === 'new-window');
  expect(windows).toHaveLength(1);
  const args = windows[0]?.args ?? [];
  expect(args.slice(args.indexOf('--') + 1)).toEqual([...FAKE_PROGRAM_ARGV, 'refresh', '--runner', record?.token, '--home', HOME]);
  expect(lab.changes().map(({ args }) => args[0])).toEqual(['new-window', 'set-option']);
  expect(lab.renderedBeforeWindow[0]).toContain('"statusLine"');
  expect(record).toMatchObject({ ...CALLER, state: 'waiting', workerIds: ['alpha'] });
  expect(lab.deps.terminated).toEqual([]);
});

it.each([['does not track', false], ['tracks', true]])('asks the proxy in the runner only from an own local file: git %s it', async (_case, tracked) => {
  const lab = await make({ proxy: true });
  lab.deps.seedDir(join(HOME, '.git'));
  const { run } = lab.deps;
  Object.assign(lab.deps, {
    run: ((command, args, options) => (tracked && args.at(-1) === ':(top,icase,literal)factory.local.yaml'
      ? Promise.resolve(exited(0, 'factory.local.yaml\0'))
      : run(command, args, options))) satisfies FakeDeps['run'],
  });
  const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER, { workerIds: ['alpha'], skipped: [] }));
  await lab.run('--runner', token);
  expect(value(await readRefreshRun(lab.deps, HOME))?.state).toBe('done');
  expect(lab.deps.fetched.length > 0).toBe(!tracked);
});

it('saves a failed run when the runner does not claim in time', async () => {
  const lab = await make({ inside: true });
  const result = await lab.run();
  expect(result.code, result.err).toBe(1);
  expect(result.err).toContain('did not claim');
  expect(result.err).toContain('"factory refresh --result"');
  expect(lab.deps.sleeps).toEqual(Array.from({ length: refreshWait.claimChecks }, () => refreshWait.claimIntervalMs));
  expect(lab.deps.terminated).toEqual([]);
  expect(value(await readRefreshRun(lab.deps, HOME))).toMatchObject({
    state: 'failed', runner: null,
    fault: { warning: expect.stringContaining('did not claim'), remedy: 'Run "factory refresh" again.' },
  });
  const shown = await lab.run('--result');
  expect(shown.code).toBe(1);
  expect(shown.out).toContain('failed');
});

it('runs in the foreground from a pane of another session and returns the saved verdict', async () => {
  const lab = await make({ workerEvent: 'PreToolUse' });
  const result = await lab.run();
  expect(result.code, result.err).toBe(1);
  expect(lab.deps.warned.join('\n')).toContain(warning);
  expect(lab.deps.warned).toContain(draftAdvice);
  expect(result.out).toContain('worker alpha was not idle');
  expect(lab.changes().map(({ args }) => args[0])).not.toContain('new-window');
  expect(value(await readRefreshRun(lab.deps, HOME))).toMatchObject({ caller: 'terminal', state: 'done' });
  expect(lab.deps.terminated).not.toContain(ALPHA_PANE.pid);
});

it('prints a saved fault, the acting worker and its remedy, but no token or runner identity', async () => {
  const lab = await make();
  const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
  value(await claimRefreshRun(lab.deps, HOME, token));
  value(await updateRefreshRun(lab.deps, HOME, token, { kind: 'acting', role: 'worker', id: 'alpha' }));
  value(await updateRefreshRun(lab.deps, HOME, token, {
    kind: 'failed', fault: { warning: 'the runner ended', remedy: 'Run "factory refresh --result".' },
  }));
  const text = await lab.run('--result');
  const json = await lab.run('--result', '--json');
  expect(text.code).toBe(1);
  expect(json.code).toBe(1);
  expect(text.out).toContain('the runner ended');
  expect(text.out).toContain('acting: worker alpha');
  expect(text.out).toContain('"factory worker resume alpha"');
  for (const out of [text.out, json.out]) {
    for (const hidden of [token, 'pid', 'startMs', String(lab.deps.pid)]) expect(out).not.toContain(hidden);
  }
  expectNoAct(lab);
});

it('shows session notices in the result text and JSON without the run token', async () => {
  const lab = await make();
  const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
  const record = value(await claimRefreshRun(lab.deps, HOME, token));
  lab.deps.seed(RUN_FILE, JSON.stringify({ ...record, state: 'done', outcomes: [
    { role: 'worker', id: 'alpha', status: 'resumed', notices: [`Direct launch: ${token}`] },
  ] }));

  const text = await lab.run('--result');
  const json = await lab.run('--result', '--json');

  expect(text.code).toBe(0);
  expect(text.out).toContain('worker alpha: Direct launch: [private]');
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out)).toMatchObject({ outcomes: [{ id: 'alpha', notices: ['Direct launch: [private]'] }] });
  expect(`${text.out}${text.err}${json.out}${json.err}`).not.toContain(token);
});

describe('refresh --result after a folder question', () => {
  const WAIT = { status: 'trust-wait', warning: 'worker alpha: waits on a folder question', remedy: 'Answer the question.' } as const;
  const RESUMED = { role: 'coordinator', id: NODE, status: 'resumed' } as const;
  const START = Date.parse('2030-01-02T03:00:00Z');
  const waiting = async (lab: Lab, outcomes: readonly object[]) => {
    const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
    const record = value(await claimRefreshRun(lab.deps, HOME, token));
    lab.deps.seed(RUN_FILE, JSON.stringify({ ...record, state: 'done', outcomes }));
  };
  const event = async (lab: Lab, session: string, name: HookEvent, owner: string) => {
    lab.deps.advance(Math.max(0, START + 60_000 - lab.deps.now().getTime()));
    value(await writeLastSeen(lab.deps, HOME, session, { kind: 'event', event: name }, owner));
  };

  it('keeps the question as the reason while the session wrote no later event', async () => {
    const lab = await make();
    await waiting(lab, [{ role: 'worker', id: 'alpha', ...WAIT }]);
    await event(lab, ALPHA, 'SessionStart', 'alpha');
    const result = await lab.run('--result');
    expect(result.code).toBe(3);
    expect(result.out).toContain('Answer the question.');
    expect(result.out).toContain('The coordinator is not restarted. When no folder question is open, run "factory refresh" again.');
  });

  it('shows the later resume of a worker, and that the coordinator is left', async () => {
    const lab = await make();
    await waiting(lab, [{ role: 'worker', id: 'alpha', ...WAIT }]);
    await event(lab, ALPHA, 'UserPromptSubmit', 'alpha');
    const before = lab.deps.files.get(RUN_FILE);
    const result = await lab.run('--result');
    const json = await lab.run('--result', '--json');
    expect(result.code).toBe(3);
    expect(result.out).toContain('worker alpha: the folder question is answered, and the session runs again.');
    expect(result.out).not.toContain('Answer the question.');
    expect(result.out).toContain('The coordinator is not restarted.');
    expect(JSON.parse(json.out)).toMatchObject({ outcomes: [{ id: 'alpha', status: 'trust-wait', answered: true }] });
    expect(lab.deps.files.get(RUN_FILE)).toBe(before);
    expectNoAct(lab);
  });

  it('exits 0 when the coordinator runs again after its question', async () => {
    const lab = await make();
    await waiting(lab, [{ role: 'worker', id: 'alpha', status: 'resumed' }, { ...RESUMED, ...WAIT }]);
    await event(lab, COORDINATOR, 'Stop', NODE);
    const result = await lab.run('--result');
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain(`coordinator ${NODE}: the folder question is answered, and the session runs again.`);
    expect(result.out).not.toContain('is not restarted');
  });
});

it('tells the owner how to inspect and recover an interrupted coordinator action', async () => {
  const lab = await make();
  const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
  value(await claimRefreshRun(lab.deps, HOME, token));
  value(await updateRefreshRun(lab.deps, HOME, token, { kind: 'wait-coordinator' }));
  value(await updateRefreshRun(lab.deps, HOME, token, { kind: 'acting', role: 'coordinator', id: NODE }));
  value(await updateRefreshRun(lab.deps, HOME, token, { kind: 'failed', fault: { warning: 'The runner ended.', remedy: 'Check the result.' } }));

  const result = await lab.run('--result');

  expect(result.out).toContain('Check the coordinator pane in the view window. If it still runs, leave the session open.');
  expect(result.out).toContain('If the coordinator pane is dead, save work and make the workers safe first.');
  expect(result.out).toContain('"factory shutdown"');
  expect(result.out).toContain('"factory start"');
  expectNoAct(lab);
});

it('cancels a scheduled run without a pane operation', async () => {
  const lab = await make();
  value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
  expect((await lab.run('--cancel')).code).toBe(0);
  expect(value(await readRefreshRun(lab.deps, HOME))).toMatchObject({ state: 'cancelled' });
  expectNoAct(lab);
});

describe('refresh', () => {
  it('reports a missing launch PATH and leaves the worker live', async () => {
    const alpha = { ...ALPHA_PANE, command: ALPHA_PANE.command.filter((word) => !word.startsWith('PATH=')) };
    const lab = await make({ tmux: { panes: [alpha, OTHER_PANE] } });

    const result = await lab.run();

    expect(result.out).toContain('pane start command has no PATH value for refresh');
    expect(result.out).toContain('"factory refresh --result"');
    expect(lab.deps.terminated).not.toContain(alpha.pid);
  });

  it('skips a worker with a second live pane, and stops neither pane', async () => {
    const lab = await make({ tmux: { panes: [ALPHA_PANE, { ...ALPHA_PANE, id: '%11', pid: 4811 }, OTHER_PANE] } });
    const result = await lab.run();
    expect(result.out).toContain('The worker alpha is not restarted: it has 2 live panes.');
    expect(lab.deps.terminated).not.toContain(ALPHA_PANE.pid);
    expect(lab.deps.terminated).not.toContain(4811);
  });

  it('refuses a session with another factory home', async () => {
    const lab = await make({ tmux: { sessions: { [NODE]: '/test/foreign', other: '/test/other' } } });
    await refuse(lab, 3, 'belongs to another factory folder', 'refresh');
  });

  it.each([
    { problem: 'absent', reason: 'the session pointer is absent' },
    { problem: 'invalid', reason: 'the pointer does not hold a session id' },
  ])('skips the coordinator when its session id is $problem', async ({ problem, reason }) => {
    const lab = await make();
    if (problem === 'absent') lab.deps.files.delete(FILES.coordinatorLastSessionFile);
    if (problem === 'invalid') lab.deps.seed(FILES.coordinatorLastSessionFile, 'bad id\n');

    const result = await lab.run();

    expect(result.code, result.err).toBe(1);
    expect(result.out).toContain(`The coordinator ${NODE} is not restarted: ${reason}.`);
    expect(lab.deps.terminated).toEqual([ALPHA_PANE.pid]);
  });

  it('refuses a dead coordinator pane', async () => {
    const lab = await make({ tmux: { endedCoordinators: [NODE] } });
    await refuse(lab, 3, `the tmux session ${NODE} has no live pane of the coordinator`, 'start');
  });

  it.each(['worker', 'coordinator'] as const)('shows the %s with every hook off as skipped in the plan and result', async (role) => {
    const lab = await make();
    const id = role === 'worker' ? 'alpha' : NODE;
    const pid = role === 'worker' ? ALPHA_PANE.pid : lab.coordinator?.pid;
    const file = role === 'worker' ? settingsFileOf(join(HOME, 'work-copies/web/alpha')) : SETTINGS;
    lab.deps.seed(file, JSON.stringify({ ...ownSettingsEntries, disableAllHooks: true }));

    const dry = await lab.run('--dry-run', '--json');
    const result = await lab.run();

    expect(JSON.parse(dry.out)).toMatchObject({ rows: expect.arrayContaining([{
      role, id, state: 'unknown', pane: expect.any(String), resume: 'owned', skip: expect.stringContaining('disableAllHooks'),
    }]) });
    expect(result.out).toContain(`The ${role} ${id} is not restarted:`);
    expect(lab.deps.terminated).not.toContain(pid);
  });

  it('reports a late skip in the detached result', async () => {
    const lab = await make({ inside: true, claim: true });
    await lab.run();
    const record = value(await readRefreshRun(lab.deps, HOME));
    if (record === null) throw new Error('no run');
    lab.deps.seed(RUN_FILE, JSON.stringify({ ...record, state: 'done', outcomes: [{
      role: 'coordinator', id: NODE, status: 'skipped',
      warning: `The coordinator ${NODE} is not restarted: the last-seen line is not later than the start of the session.`,
      remedy: 'Check its pane. Run "factory refresh" again.',
    }] }));

    const result = await lab.run('--result');

    expect(result.out.split('\n').filter((line) => line.includes('not restarted'))).toEqual([
      `The coordinator ${NODE} is not restarted: the last-seen line is not later than the start of the session. Check its pane. Run "factory refresh" again.`,
    ]);
  });

  it('keeps the gate and the targets', async () => {
    const lab = await make({ workerEvent: 'Notification' });
    const result = await lab.run('--dry-run');
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('worker alpha: pane %10; waits; resume id owned');
    expect(result.out).not.toContain(OTHER_PANE.id);
    expectNoAct(lab);
  });

  it.each([
    { problem: 'no record', reason: 'it has no record' },
    { problem: 'a record that is not valid', reason: 'its record is not valid' },
    { problem: 'no session id', reason: 'it has no session id' },
    { problem: 'a folder that is gone', reason: 'the folder /owner/work of the worker beta is not a folder' },
  ])('restarts the others and leaves a worker with $problem as it is', async ({ problem, reason }) => {
    const folder = '/owner/work';
    const lab = await make({ betaFolder: folder });
    const beta = workerPathsOf(HOME, 'beta');
    if (problem === 'no record') lab.deps.files.delete(beta.recordFile);
    if (problem === 'a record that is not valid') lab.deps.seed(beta.recordFile, 'not a record\n');
    if (problem === 'no session id') lab.deps.files.delete(beta.lastSessionFile);
    if (problem === 'a folder that is gone') value(await lab.deps.fs.remove(folder));

    const dry = await lab.run('--dry-run');
    expect(dry.code, dry.err).toBe(0);
    expect(dry.err).toContain(`The worker beta is not restarted: ${reason}`);
    expectNoAct(lab);

    const result = await lab.run();
    expect(result.out).toContain(`The worker beta is not restarted: ${reason}`);
    expect(value(await readRefreshRun(lab.deps, HOME))).toMatchObject({ workerIds: ['alpha'] });
    expect(lab.deps.terminated).toContain(ALPHA_PANE.pid);
    expect(lab.deps.terminated).not.toContain(BETA_PANE.pid);
  });

  it.each([
    { lost: 'empty', lose: (lab: Lab, line: string) => lab.deps.seed(line, '') },
    { lost: 'gone', lose: (lab: Lab, line: string) => lab.deps.files.delete(line) },
  ])('names worker resume for a line that is $lost while the conversation is on disk', async ({ lose }) => {
    const lab = await make({ betaFolder: '/owner/work', betaConversation: true });
    lose(lab, join(FILES.heartbeatDir, BETA));
    const skip = 'The worker beta is not restarted: The last-seen line of the worker beta is lost, but its conversation is on disk. ' +
      'Run "factory worker stop beta". Then run "factory worker resume beta" to continue that conversation.';

    const dry = await lab.run('--dry-run');
    expect(dry.code, dry.err).toBe(0);
    expect(dry.err).toContain(skip);
    expectNoAct(lab);

    const result = await lab.run();
    expect(result.out).toContain(skip);
    expect(value(await readRefreshRun(lab.deps, HOME))).toMatchObject({ workerIds: ['alpha'] });
    expect(lab.deps.terminated).not.toContain(BETA_PANE.pid);
    expect(lab.changes().filter(({ args }) => args.includes(BETA_PANE.id))).toEqual([]);
  });

  it('keeps the usual text for a lost line with no conversation on disk', async () => {
    const lab = await make({ betaFolder: '/owner/work' });
    lab.deps.files.delete(join(FILES.heartbeatDir, BETA));

    const dry = await lab.run('--dry-run');

    expect(dry.err).toContain('The worker beta is not restarted: it has no session id: ');
    expect(dry.err).toContain('Check its pane. Run "factory refresh" again.');
    expect(dry.err).not.toContain('worker resume');
    expectNoAct(lab);
  });

  it('starts the runner without a terminal when the settings need a write', async () => {
    const lab = await make({ inside: true });
    const { statusLine: _, ...settings } = ownSettingsEntries;
    lab.deps.seed(SETTINGS, JSON.stringify(settings));
    const result = await lab.run('--dry-run');
    expect(result.code, result.err).toBe(0);
  });

  it('refuses another run while the record is live and names both remedies', async () => {
    const lab = await make();
    value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
    const result = await lab.run('--dry-run');
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain('a refresh run is already live');
    for (const form of ['--result', '--cancel']) expect(result.err).toContain(`"factory refresh ${form}"`);
    expectNoAct(lab);
  });

  it.each(['unknown', 'used', 'extra word', 'extra flag', 'help flag', 'repeated home'])('refuses a runner with %s', async (problem) => {
    const lab = await make();
    const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
    if (problem === 'used') value(await claimRefreshRun(lab.deps, HOME, token));
    const extra = { 'extra word': ['stray'], 'extra flag': ['--json'], 'help flag': ['--help'], 'repeated home': ['--home', HOME] };
    const noToken = problem === 'unknown' || problem === 'used';
    await refuse(lab, noToken ? 1 : 2, noToken ? 'does not own a live token' : 'takes only',
      'refresh --result', '--runner', problem === 'unknown' ? '0'.repeat(32) : token, ...extra[problem as keyof typeof extra] ?? []);
  });

  it('refuses cancel after the coordinator act starts', async () => {
    const lab = await make();
    const { token } = value(await scheduleRefreshRun(lab.deps, HOME, CALLER));
    value(await claimRefreshRun(lab.deps, HOME, token));
    value(await updateRefreshRun(lab.deps, HOME, token, { kind: 'wait-coordinator' }));
    value(await updateRefreshRun(lab.deps, HOME, token, { kind: 'acting', role: 'coordinator', id: NODE }));
    await refuse(lab, 1, 'cannot cancel refresh after the coordinator act has started', 'refresh --result', '--cancel');
  });
});
