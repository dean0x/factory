import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { stopFallback, stopPoll, stopWay, stopWays, schemaIds, type HookEvent, type StopCase } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { writeWorkerSession } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { stopWorker, wayFor, type StopOutcome } from '../../src/workers/stop.js';
import { paneListArgs, type PaneRow } from '../../src/launch/tmux.js';
import { listPanes } from '../../src/workers/panes.js';
import { createFakeDeps, exited, missingProgram, type FakeDeps, type RunCall } from '../helpers/fake-deps.js';
import { seedListedNode } from '../helpers/listed-node.js';
import { psPanes } from '../helpers/ps-fake.js';
import { seedOwnHooks } from '../helpers/role-delivery.js';
import { draftScreen } from '../helpers/screens.js';
import { captureSink } from '../helpers/sink.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { launchWordsOf } from '../helpers/worker-launch-words.js';

const HOME = '/w/node';
const NODE = 'demo';
const SESSION = 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const PANE = '%3';
const PID = 4777;
const AT = '2030-01-02T03:04:05.678Z';

/** The pane of alpha: the launch of alpha made it, so its start command is the launch words. */
const alphaPane = (change: Partial<PaneFixture> = {}): PaneFixture => ({
  id: PANE,
  session: NODE,
  options: { '@worker': 'alpha' },
  pid: PID,
  command: launchWordsOf(HOME, 'alpha'),
  ...change,
});

interface Setup {
  readonly panes?: readonly PaneFixture[];
  readonly tmux?: TmuxFixture;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly termEndsAfterChecks?: number;
  readonly terminateFails?: string;
  /** The start of the process of each pane. Default: long before every event. Undefined: the process is gone. */
  readonly startOf?: (pid: number) => number | undefined;
  /** Changes the text that the read of one pane prints. */
  readonly rewriteRead?: (stdout: string) => string;
  /** True: tmux removes the pane when its process ends, as it does with no remain-on-exit. */
  readonly paneVanishes?: boolean;
  /** True: the pane ends between the list and the read of the pane, and tmux removes it. */
  readonly paneGoneAtRead?: boolean;
  /** A summon before the stop: the pane is swapped with the board pane, and the board pane gets the summon mark. */
  readonly summoned?: { readonly pane: string; readonly mark: string };
  /** Pane options that a program in a pane sets before the stop, on any pane: the pane, the option and the value. */
  readonly marks?: readonly (readonly [pane: string, option: string, value: string])[];
}

/** The board pane of the fixture: the three panes of the session come after the pane %3, so the board pane is %5. */
const BOARD = '%5';

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  /** What happened, in order: the tmux commands and the `terminate` calls. */
  readonly events: string[];
}

const make = (setup: Setup = {}): Made => {
  const { handler, log } = tmuxHandler({ sessions: { demo: HOME }, panes: setup.panes ?? [alphaPane()], ...setup.tmux });
  if (setup.summoned !== undefined) {
    handler({ command: 'tmux', args: ['swap-pane', '-d', '-s', setup.summoned.pane, '-t', BOARD], cwd: undefined });
    handler({ command: 'tmux', args: ['set-option', '-p', '-t', BOARD, '@slot_summon', setup.summoned.mark], cwd: undefined });
  }
  for (const [pane, option, value] of setup.marks ?? []) {
    handler({ command: 'tmux', args: ['set-option', '-p', '-t', pane, option, value], cwd: undefined });
  }
  const events: string[] = [];
  const base = createFakeDeps({
    cwd: '/w',
    env: { ...setup.env },
    run: (call: RunCall) => {
      if (call.command === 'ps') return psPanes(setup.startOf)(call);
      if (call.command !== 'tmux') return missingProgram(call.command);
      events.push(`tmux ${call.args.includes('capture-pane') ? 'capture-pane' : call.args[0]}`);
      if (call.args[0] === 'display-message' && setup.paneGoneAtRead === true) {
        handler({ command: 'tmux', args: ['kill-pane', '-t', PANE], cwd: undefined });
      }
      const result = handler(call);
      if (!result.ok || call.args[0] !== 'display-message' || setup.rewriteRead === undefined) return result;
      return exited(result.value.exitCode, setup.rewriteRead(result.value.stdout), result.value.stderr);
    },
    ...(setup.termEndsAfterChecks === undefined ? {} : { termEndsAfterChecks: setup.termEndsAfterChecks }),
    ...(setup.terminateFails === undefined ? {} : { terminateFails: setup.terminateFails }),
  });
  const deps: FakeDeps = {
    ...base,
    terminate: (pid) => {
      events.push(`terminate ${pid}`);
      const sent = base.terminate(pid);
      if (setup.paneVanishes === true) handler({ command: 'tmux', args: ['kill-pane', '-t', PANE], cwd: undefined });
      return sent;
    },
  };
  return { deps, tmux: log, events };
};

interface Seed {
  readonly event?: HookEvent | null;
  readonly eventAt?: string;
  /** The session marker of the line. Null: the line has none. Default: alpha. */
  readonly marker?: string | null;
  readonly startSource?: 'startup' | 'compact';
  /** False: the worker has no pointer. */
  readonly pointer?: boolean;
  /** The text of the line file, in place of the line that the other fields make. Null: the session has no line file. */
  readonly text?: string | null;
  /** True: the other worker has a pointer to the same session. */
  readonly shared?: boolean;
}

const record = (id: string) => ({ id, project: 'web', workCopy: `/w/node/work-copies/web/${id}`, branch: `worker/${id}` });

const seed = async (deps: FakeDeps, change: Seed = {}): Promise<void> => {
  for (const id of ['alpha', 'beta']) {
    seedOwnHooks(deps, record(id).workCopy);
    const written = await writeWorkerRecord(deps, HOME, record(id));
    if (!written.ok) throw new Error(written.error.message);
  }
  if (change.pointer !== false) await writeWorkerSession(deps, HOME, 'alpha', SESSION);
  if (change.shared === true) await writeWorkerSession(deps, HOME, 'beta', SESSION);
  const event = change.event === undefined ? 'Stop' : change.event;
  const marker = change.marker === undefined ? 'alpha' : change.marker;
  const line = {
    schema: schemaIds.lastSeen,
    session_id: SESSION,
    event,
    event_at: event === null ? null : (change.eventAt ?? AT),
    context_pct: event === null ? 40 : null,
    pct_at: event === null ? AT : null,
    ...(marker === null ? {} : { session_marker: marker }),
    ...(change.startSource === undefined ? {} : { start_source: change.startSource }),
  };
  if (change.text !== null) deps.seed(`${layoutOf(HOME).heartbeatDir}/${SESSION}`, change.text ?? `${JSON.stringify(line)}\n`);
};

const run = (made: Made) => stopWorker(made.deps, { home: HOME, session: NODE, workerId: 'alpha' });

const succeeded = async (made: Made): Promise<StopOutcome> => {
  const result = await run(made);
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const failed = async (made: Made): Promise<CliError> => {
  const result = await run(made);
  if (result.ok) throw new Error(`the stop should have failed, it gave ${JSON.stringify(result.value)}`);
  return result.error;
};

const killed = (made: Made): string[] => made.tmux.commands().filter((command) => command.startsWith('kill-pane'));

describe('the way to stop a session in the code and in the table of docs/session-stop.md', () => {
  const doc = readFileSync(join(__dirname, '..', '..', 'docs', 'session-stop.md'), 'utf8');
  const sectionOf = (heading: string): string => {
    const start = doc.indexOf(`## ${heading}`);
    if (start < 0) throw new Error(`the doc has no section ${heading}`);
    const rest = doc.slice(start + heading.length + 3);
    const next = rest.indexOf('\n## ');
    return next < 0 ? rest : rest.slice(0, next);
  };
  const firstWayOf = (section: string, label: string): string => {
    const found = new RegExp(`^- ${label}: \`([^\`]+)\``, 'm').exec(section);
    if (found?.[1] === undefined) throw new Error(`the section names no way for ${label}`);
    return found[1];
  };
  /** The ways of the rows of the table that have the verdict safe, by case. */
  const safeRows = (): Record<string, string[]> => {
    const result: Record<string, string[]> = { idle: [], busy: [] };
    for (const row of sectionOf('The table').split('\n')) {
      const cells = row.split('|').map((cell) => cell.trim());
      const [, way, kase, , , , , verdict] = cells;
      if (way === undefined || kase === undefined || verdict !== 'safe') continue;
      result[kase]?.push(way.replaceAll('`', ''));
    }
    return result;
  };
  const safeSection = sectionOf('The safe way for each case');

  it('has the safe way of the idle case in the code', () => {
    expect(stopWays.idle).toBe(firstWayOf(safeSection, 'Idle'));
  });

  it('has the safe way of the busy case in the code', () => {
    expect(stopWays.busy).toBe(firstWayOf(safeSection, 'Busy'));
  });

  it('has the prompt fallback of the doc in the code', () => {
    const found = /the stop code uses `([^`]+)` as the prompt fallback/.exec(safeSection);
    expect(found?.[1]).toBe(stopFallback);
  });

  it('uses, for each case, a way that has the verdict safe in the table', () => {
    const rows = safeRows();
    expect(rows['idle']).toContain(stopWays.idle);
    expect(rows['busy']).toContain(stopWays.busy);
  });

  it('knows no way but TERM, because the table has no other way that the code runs', () => {
    expect(Object.values(stopWay)).toEqual(['kill -TERM']);
  });

  it('uses the fallback for a case that has no safe way', () => {
    expect(wayFor('busy', { idle: null, busy: null })).toBe(stopFallback);
    expect(wayFor('idle', { idle: null, busy: stopWay.term })).toBe(stopFallback);
  });

  it('uses the safe way of the case when it has one', () => {
    expect(wayFor('idle')).toBe(stopWays.idle);
    expect(wayFor('busy')).toBe(stopWays.busy);
  });
});

describe('worker stop: a session at the prompt', () => {
  it('sends TERM to the pane pid, and closes the pane by its id after the process ends', async () => {
    const made = make();
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({
      kind: 'stopped',
      paneId: PANE,
      pid: PID,
      way: stopWay.term,
      state: 'idle',
      pane: 'closed',
    });
    expect(made.deps.terminated).toEqual([PID]);
    expect(killed(made)).toEqual([`kill-pane -t ${PANE}`]);
    expect(made.events.indexOf(`terminate ${PID}`)).toBeLessThan(made.events.lastIndexOf('tmux kill-pane'));
  });

  it('stops a session that started and got no prompt as the idle case', async () => {
    const made = make();
    await seed(made.deps, { event: 'SessionStart' });
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', state: 'idle' });
  });

  it('takes the pid from the read of the pane at stop time, not from the list', async () => {
    const made = make({ rewriteRead: (stdout) => stdout.replace(`|${PID}|`, '|4888|') });
    await seed(made.deps);
    const outcome = await succeeded(made);
    expect(made.deps.terminated).toEqual([4888]);
    expect(outcome).toMatchObject({ kind: 'stopped', pid: 4888 });
  });

  it('lists the panes once, and reads the one pane by its id once before the signal', async () => {
    const made = make();
    await seed(made.deps);
    await succeeded(made);
    const paneList = JSON.stringify(paneListArgs(NODE));
    expect(made.deps.calls.filter((call) => JSON.stringify(call.args) === paneList)).toHaveLength(1);
    const beforeSignal = made.events.slice(0, made.events.indexOf(`terminate ${PID}`));
    expect(beforeSignal.filter((event) => event === 'tmux display-message')).toHaveLength(1);
  });

  it.each(['UserPromptSubmit', 'PreCompact'] as const)('sends TERM to a busy session too (the last event is %s)', async (event) => {
    const made = make();
    await seed(made.deps, { event });
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', way: stopWay.term, state: 'busy' });
    expect(made.deps.terminated).toEqual([PID]);
  });

  it.each(['Notification', 'PreToolUse'] as const)('sends TERM to a session as the busy case (the last event is %s)', async (event) => {
    const made = make();
    await seed(made.deps, { event });
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', way: stopWay.term, state: 'busy' });
    expect(made.deps.terminated).toEqual([PID]);
  });

  it.each([
    ['SessionStart', 'startup', 'idle'], ['SessionStart', 'compact', 'busy'], ['SessionStart', undefined, 'idle'], ['Stop', undefined, 'idle'],
  ] as const)('reports %s with source %s as %s', async (event, startSource, state) => {
    const made = make();
    await seed(made.deps, { event, ...(startSource === undefined ? {} : { startSource }) });
    expect(await run(made)).toMatchObject({ ok: true, value: { state } });
  });

  it('sends no signal but TERM, and starts no program but tmux and ps', async () => {
    const made = make();
    await seed(made.deps);
    await succeeded(made);
    expect(made.deps.calls.every((call) => call.command === 'tmux' || call.command === 'ps')).toBe(true);
    expect(made.deps.terminated).toEqual([PID]);
  });

  it('is done when tmux has removed the pane already', async () => {
    const made = make({ paneVanishes: true });
    await seed(made.deps);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pane: 'gone' });
  });

  it('fails when the pane stays and cannot be closed, and says that the process ended', async () => {
    const made = make({ tmux: { failing: 'kill-pane' } });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(PANE);
    expect(made.deps.terminated).toEqual([PID]);
  });

  it('does not wait when no process has the pid any more at the signal', async () => {
    const made = make();
    await seed(made.deps);
    made.deps.terminate(PID);
    made.deps.isRunning(PID);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pane: 'closed' });
    expect(made.deps.sleeps).toEqual([]);
  });
});

describe('worker stop: a state that is not known', () => {
  it.each<[string, Seed]>([
    ['no pointer', { pointer: false }],
    ['a pointer to a session with no line', { text: null }],
    ['a line that is not valid', { text: 'not json\n' }],
    ['a line that is empty, which a launch may resume by the id only', { text: '' }],
    ['a line with no event', { event: null }],
  ])('sends TERM and closes the pane for %s', async (_name, change) => {
    const made = make();
    await seed(made.deps, change);
    expect(await succeeded(made)).toEqual({ kind: 'stopped', paneId: PANE, pid: PID, way: 'kill -TERM', state: null, pane: 'closed' });
    expect(made.deps.terminated).toEqual([PID]);
    expect(killed(made)).toEqual([`kill-pane -t ${PANE}`]);
  });
});

describe('worker stop: only the cases that the caller allows', () => {
  const runOnly = (deps: FakeDeps, allowed: readonly StopCase[]) =>
    stopWorker(deps, { home: HOME, session: NODE, workerId: 'alpha', allowed, again: 'dismiss alpha' });

  describe('a worker that works now', () => {
    it.each(['UserPromptSubmit', 'PreCompact', 'Notification'] as const)(
      'refuses %s with the stop case code and sends no signal',
      async (event) => {
        const made = make();
        await seed(made.deps, { event });
        const result = await runOnly(made.deps, ['idle']);
        if (result.ok) throw new Error(`the stop should have failed, it gave ${JSON.stringify(result.value)}`);
        expect(exitCodeOf[result.error.kind]).toBe(1);
        expect(result.error).toEqual({
          kind: 'failure',
          message: 'the worker alpha is busy: its session works now',
          hint: 'Wait until it waits at its prompt. Run "factory dismiss alpha" again.',
          code: 'stop-case-refused',
        });
        expect(made.deps.terminated).toEqual([]);
        expect(killed(made)).toEqual([]);
      },
    );
  });

  it('does not stop a worker on an idle report from before its process started', async () => {
    const made = make({ startOf: () => Date.parse(AT) + 1000 });
    await seed(made.deps);

    expect(await runOnly(made.deps, ['idle'])).toMatchObject({ ok: false, error: { code: 'stop-case-refused' } });
    expect(made.deps.terminated).toEqual([]);
  });

  it('does not stop a worker whose settings turn all hooks off', async () => {
    const made = make();
    await seed(made.deps);
    made.deps.seed(join(record('alpha').workCopy, '.claude/settings.local.json'), '{"disableAllHooks":true}');

    expect(await runOnly(made.deps, ['idle'])).toMatchObject({ ok: false, error: { code: 'stop-case-refused' } });
    expect(made.deps.terminated).toEqual([]);
  });

  it('stops an idle session when only the idle case is allowed', async () => {
    const made = make();
    await seed(made.deps);
    const result = await runOnly(made.deps, ['idle']);
    expect(result).toMatchObject({ ok: true, value: { kind: 'stopped', state: 'idle' } });
    expect(made.deps.terminated).toEqual([PID]);
  });

  it('stops a busy session when the busy case is allowed', async () => {
    const made = make();
    await seed(made.deps, { event: 'UserPromptSubmit' });
    expect(await runOnly(made.deps, ['idle', 'busy'])).toMatchObject({ ok: true, value: { kind: 'stopped', state: 'busy' } });
  });

  it('refuses a session whose state is not known when the caller allows only some cases, and sends nothing', async () => {
    const made = make();
    await seed(made.deps, { event: null });
    const result = await runOnly(made.deps, ['idle']);
    expect(result).toEqual({ ok: false, error: {
      kind: 'not-ready',
      exitCode: 1,
      message: 'the state of the worker alpha is not known: the last-seen line does not show its state',
      hint: 'Check its pane. Run "factory dismiss alpha" again.',
      code: 'stop-case-refused',
    } });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });
});

describe('worker stop: the wait for the end of the process', () => {
  it('exits 1 with the pid when the process does not end in the bound, sends TERM once and never KILL', async () => {
    const made = make({ termEndsAfterChecks: Number.POSITIVE_INFINITY });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(String(PID));
    expect(error.message).toContain(PANE);
    expect(made.deps.terminated).toEqual([PID]);
    expect(made.deps.sleeps).toEqual(Array.from({ length: stopPoll.attempts }, () => stopPoll.intervalMs));
    expect(made.deps.checked).toHaveLength(stopPoll.attempts);
    expect(killed(made)).toEqual([]);
    expect(made.deps.calls.every((call) => call.command === 'tmux' || call.command === 'ps')).toBe(true);
  });

  it('says that the command never sends KILL in the remedy', async () => {
    const made = make({ termEndsAfterChecks: Number.POSITIVE_INFINITY });
    await seed(made.deps);
    expect((await failed(made)).hint).toContain('KILL');
  });

  it('stops waiting at the first check that finds no process, and then closes the pane', async () => {
    const made = make({ termEndsAfterChecks: 2 });
    await seed(made.deps);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pane: 'closed' });
    expect(made.deps.checked).toHaveLength(3);
    expect(made.deps.sleeps).toEqual([stopPoll.intervalMs, stopPoll.intervalMs, stopPoll.intervalMs]);
  });

  it('exits 1 and closes no pane when the signal call fails', async () => {
    const made = make({ terminateFails: 'EPERM' });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('EPERM');
    expect(error.hint).toContain('Run "factory worker stop ');
    expect(killed(made)).toEqual([]);
  });

  it('has a bound that is a number of whole checks with a wait between them', () => {
    expect(Number.isInteger(stopPoll.attempts)).toBe(true);
    expect(stopPoll.attempts).toBeGreaterThan(0);
    expect(stopPoll.intervalMs).toBeGreaterThan(0);
  });
});

describe('worker stop: a forged line in the pane list', () => {
  // The fixture has an explicit pane %5, so the panes that the session starts with get the ids %6, %7 and %8.
  const FORGED_MARK = `x\n%6|9999|0|alpha`;

  it('does not signal the pid of a forged line, and stops with exit 1', async () => {
    // The pane %5 has a worker mark with a new line. The list then holds the line "%6|9999|0|alpha" for the pane %6 of the coordinator.
    const made = make({ panes: [{ id: '%5', session: NODE, options: { '@worker': FORGED_MARK }, pid: 5005 }] });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('does not signal a pane that carries the mark of another worker at the second read', async () => {
    const made = make({
      panes: [
        { id: '%5', session: NODE, options: { '@worker': 'x\n%3|9999|0|alpha' }, pid: 5005 },
        { id: PANE, session: NODE, options: { '@worker': 'beta' }, pid: PID },
      ],
    });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(made.deps.terminated).toEqual([]);
  });

  it('refuses a forged line for the very pane that holds the mark with the new line', async () => {
    // The pane %3 holds the mark "x\n%3|9999|0|alpha": its own line is for the worker x, and the forged line is for alpha.
    const made = make({ panes: [alphaPane({ options: { '@worker': `x\n${PANE}|9999|0|alpha` } })] });
    await seed(made.deps);
    expect(exitCodeOf[(await failed(made)).kind]).toBe(1);
    expect(made.deps.terminated).toEqual([]);
  });

  it('fails and signals nothing when the read of the pane gives text that is not its line', async () => {
    const made = make({ rewriteRead: () => `${PANE}|9999|0|alpha\n%9|1|0|alpha\n` });
    await seed(made.deps);
    expect(exitCodeOf[(await failed(made)).kind]).toBe(1);
    expect(made.deps.terminated).toEqual([]);
  });

  it('fails and signals nothing when the read of the pane gives no text', async () => {
    const made = make({ rewriteRead: () => '' });
    await seed(made.deps);
    expect(exitCodeOf[(await failed(made)).kind]).toBe(1);
    expect(made.deps.terminated).toEqual([]);
  });

  it('exits 1 and signals nothing when the pane is gone at the second read', async () => {
    const made = make({ paneGoneAtRead: true });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(PANE);
    expect(made.deps.terminated).toEqual([]);
  });

  it('exits 2 and signals nothing when two live panes carry the mark of the worker', async () => {
    const made = make({ panes: [alphaPane(), alphaPane({ id: '%4', pid: 4888 })] });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(PANE);
    expect(error.message).toContain('%4');
    expect(made.deps.terminated).toEqual([]);
  });

  it('does not count a dead pane against a live pane of the worker', async () => {
    const made = make({ panes: [alphaPane({ id: '%4', pid: 4888, dead: true }), alphaPane()] });
    await seed(made.deps);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', paneId: PANE });
    expect(made.deps.terminated).toEqual([PID]);
  });
});

describe('worker stop: a pane that lost the mark of the worker', () => {
  it('sends no signal to a pane whose mark is gone when the stop reads it, and closes nothing', async () => {
    const made = make({ rewriteRead: (stdout) => stdout.replace(`|${PID}|0|1|`, `|${PID}|0|0|`) });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error).toMatchObject({
      message: `the pane ${PANE} does not have the mark of the worker alpha now`,
      hint: 'Look at the pane in tmux. Then run "factory worker stop alpha" again.',
    });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('sends no signal to a pane that ended and lost the mark, and closes nothing', async () => {
    const made = make({
      panes: [alphaPane({ dead: true })],
      rewriteRead: (stdout) => stdout.replace('|1|1|', '|1|0|'),
    });
    await seed(made.deps);
    expect(exitCodeOf[(await failed(made)).kind]).toBe(1);
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('leaves a pane that has no mark in the list alone', async () => {
    const made = make({ panes: [alphaPane({ options: {} })] });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'no-pane' });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });
});

describe('worker stop: a process number that is not the number of a program of a pane', () => {
  it.each(['0', '-1', '-4777', '', '4777x'])('sends no signal for the process number %j', async (pid) => {
    const made = make({ rewriteRead: (stdout) => stdout.replace(`|${PID}|`, `|${pid}|`) });
    await seed(made.deps);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`cannot read the pane ${PANE}`);
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });
});

describe('worker stop: from its own pane', () => {
  it('stops the worker, because the stop is the last thing that the command does', async () => {
    const made = make({ env: { TMUX_PANE: PANE } });
    await seed(made.deps);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pid: PID });
    expect(made.deps.terminated).toEqual([PID]);
  });
});

describe('worker stop: a pane that a summon put in the slot of the view window', () => {
  const TOKEN = 'ab'.repeat(16);
  const SUMMONED = { pane: PANE, mark: `${PANE}:${TOKEN}` };
  const paneOf = (made: Made, pane: string) => made.tmux.panes().find((candidate) => candidate.id === pane);

  it('brings the board back into the slot after the process ends, and then closes the pane', async () => {
    const made = make({ summoned: SUMMONED });
    await seed(made.deps);
    expect(paneOf(made, PANE)?.window).toBe('view');
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pid: PID, pane: 'closed' });
    expect(paneOf(made, BOARD)).toMatchObject({ window: 'view', options: { '@slot': 'board' } });
    expect(paneOf(made, BOARD)?.options['@slot_summon']).toBeUndefined();
    expect(paneOf(made, PANE)).toBeUndefined();
    const swapAt = made.events.indexOf('tmux swap-pane');
    expect(made.events.indexOf(`terminate ${PID}`)).toBeLessThan(swapAt);
    expect(swapAt).toBeLessThan(made.events.indexOf('tmux kill-pane'));
  });

  it('stops the worker and closes its pane, and brings the board back, through the command', async () => {
    const made = make({ summoned: SUMMONED, env: { XDG_STATE_HOME: '/state' } });
    await seed(made.deps);
    seedListedNode(made.deps, HOME);
    const sink = captureSink();
    expect(await runCli(['worker', 'stop', 'alpha', '--home', HOME], made.deps, sink), sink.errors.join('')).toBe(0);
    expect(made.deps.terminated).toEqual([PID]);
    expect(paneOf(made, PANE)).toBeUndefined();
    expect(made.events.includes('tmux swap-pane')).toBe(true);
    expect(paneOf(made, BOARD)?.options['@slot_summon']).toBe(undefined);
  });

  it('keeps the focus on the coordinator pane when it brings the board back', async () => {
    // The panes of the session come after the pane %3: the coordinator pane is %4.
    const COORDINATOR = '%4';
    const made = make({ summoned: SUMMONED });
    await seed(made.deps);
    expect(made.tmux.activePane(NODE, 'view')).toBe(COORDINATOR);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pane: 'closed' });
    expect(paneOf(made, BOARD)?.window).toBe('view');
    expect(made.tmux.activePane(NODE, 'view')).toBe(COORDINATOR);
  });

  it('brings the board back before it closes a pane that ended in the slot, and sends no signal', async () => {
    const made = make({ panes: [alphaPane({ dead: true })], summoned: SUMMONED });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'closed-dead', paneIds: [PANE] });
    expect(made.deps.terminated).toEqual([]);
    expect(paneOf(made, BOARD)?.window).toBe('view');
    expect(paneOf(made, PANE)).toBeUndefined();
  });

  it('moves no pane when the summon is of another worker', async () => {
    // The id %2 is below %3, so the panes of the session keep the ids %4 to %6, and the board pane stays %5.
    const beta = alphaPane({ id: '%2', options: { '@worker': 'beta' }, pid: 4888 });
    const made = make({ panes: [alphaPane(), beta], summoned: { pane: '%2', mark: `%2:${TOKEN}` } });
    await seed(made.deps);
    expect(paneOf(made, '%2')?.window).toBe('view');
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pane: 'closed' });
    expect(made.events).not.toContain('tmux swap-pane');
    expect(paneOf(made, '%2')?.window).toBe('view');
    expect(paneOf(made, BOARD)?.options['@slot_summon']).toBe(`%2:${TOKEN}`);
  });

  it('stops a pane in the window view when the summon mark is not one that factory wrote, and moves no pane', async () => {
    const made = make({ summoned: { pane: PANE, mark: `${PANE}:not-a-token` } });
    await seed(made.deps);
    expect(await succeeded(made)).toMatchObject({ kind: 'stopped', pid: PID, pane: 'closed' });
    expect(made.events).not.toContain('tmux swap-pane');
  });
});

describe('worker stop: a worker with no live pane', () => {
  it('says that there is no pane, and signals and closes nothing', async () => {
    const made = make({ panes: [] });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'no-pane' });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('closes a pane that has ended, by its id, and signals nothing', async () => {
    const made = make({ panes: [alphaPane({ dead: true })] });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'closed-dead', paneIds: [PANE] });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([`kill-pane -t ${PANE}`]);
  });

  it('closes a pane that ended between the list and the second read, and signals nothing', async () => {
    const made = make({ rewriteRead: (stdout) => stdout.replace(`|${PID}|0|`, `|${PID}|1|`) });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'closed-dead', paneIds: [PANE] });
    expect(made.deps.terminated).toEqual([]);
  });

  it('says that there is no pane when the tmux session does not run, and lists nothing', async () => {
    const made = make({ tmux: { sessions: {} }, panes: [] });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'no-pane' });
    expect(made.events).toEqual(['tmux has-session']);
  });

  it('refuses a tmux session of another factory folder, with exit 3', async () => {
    const made = make({ tmux: { sessions: { demo: '/other/node' } } });
    await seed(made.deps);
    expect(exitCodeOf[(await failed(made)).kind]).toBe(3);
    expect(made.deps.terminated).toEqual([]);
  });

  it('ignores the panes of other workers', async () => {
    const made = make({ panes: [alphaPane({ options: { '@worker': 'beta' } })] });
    await seed(made.deps);
    expect(await succeeded(made)).toEqual({ kind: 'no-pane' });
    expect(made.deps.terminated).toEqual([]);
  });
});

describe('worker stop: with the list of panes of a caller', () => {
  const runWith = async (made: Made, panes: readonly PaneRow[]) =>
    stopWorker(made.deps, { home: HOME, session: NODE, workerId: 'alpha', panes });

  const listed = async (made: Made): Promise<readonly PaneRow[]> => {
    const rows = await listPanes(made.deps, NODE);
    if (!rows.ok) throw new Error(rows.error.message);
    return rows.value;
  };

  it('stops the worker with no check of the session and no list of its own', async () => {
    const made = make();
    await seed(made.deps);
    const panes = await listed(made);
    const eventsBefore = made.events.length;
    const callsBefore = made.deps.calls.length;
    const result = await runWith(made, panes);
    expect(result).toMatchObject({ ok: true, value: { kind: 'stopped', paneId: PANE, pid: PID, state: 'idle' } });
    const events = made.events.slice(eventsBefore);
    expect(events).not.toContain('tmux has-session');
    expect(events).not.toContain('tmux show-options');
    expect(made.deps.calls.slice(callsBefore).some((call) => JSON.stringify(call.args) === JSON.stringify(paneListArgs(NODE)))).toBe(false);
    expect(made.deps.terminated).toEqual([PID]);
    expect(killed(made)).toEqual([`kill-pane -t ${PANE}`]);
  });

  it('reads the pane by its id before the signal, so a pane that changed after the list is not trusted', async () => {
    const made = make({ rewriteRead: (stdout) => stdout.replace(`|${PID}|`, '|4888|') });
    await seed(made.deps);
    const panes = await listed(made);
    await runWith(made, panes);
    expect(made.deps.terminated).toEqual([4888]);
  });

  it('says that there is no pane for a list with no pane of the worker, and calls no tmux command', async () => {
    const made = make();
    await seed(made.deps);
    const before = made.events.length;
    expect(await runWith(made, [])).toEqual({ ok: true, value: { kind: 'no-pane' } });
    expect(made.events.slice(before)).toEqual([]);
    expect(made.deps.terminated).toEqual([]);
  });

  it('closes a pane that has ended by its id, from the list', async () => {
    const made = make({ panes: [alphaPane({ dead: true })] });
    await seed(made.deps);
    const panes = await listed(made);
    expect(await runWith(made, panes)).toEqual({ ok: true, value: { kind: 'closed-dead', paneIds: [PANE] } });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([`kill-pane -t ${PANE}`]);
  });
});

describe('the result type of a stop', () => {
  it('is a CliResult', async () => {
    const made = make();
    await seed(made.deps);
    const result: CliResult<StopOutcome> = await run(made);
    expect(result.ok).toBe(true);
  });
});

describe('worker stop: a draft in the input box of the pane', () => {
  const screen = draftScreen('half a thought');
  const line = `Deleted the draft in the input box of ${PANE}: half a thought`;
  const cli = async (setup: Setup, ...more: readonly string[]) => {
    const made = make({ env: { XDG_STATE_HOME: '/state' }, panes: [alphaPane({ screen })], ...setup });
    await seed(made.deps);
    seedListedNode(made.deps, HOME);
    const sink = captureSink();
    const code = await runCli(['worker', 'stop', 'alpha', '--home', HOME, ...more], made.deps, sink);
    return { made, code, out: sink.out.join(''), said: `${sink.out.join('')}${sink.errors.join('')}${made.deps.warned.join('\n')}` };
  };

  it.each([[[] as readonly string[]], [['--quiet']]])('names the pane and the text %j', async (more) => {
    const { code, out } = await cli({}, ...more);
    expect(code).toBe(0);
    expect(out.split('\n').filter((text) => text.includes('draft'))).toEqual([line]);
  });

  it('gives the draft in its JSON document', async () => {
    const { out } = await cli({}, '--json');
    expect((JSON.parse(out) as { drafts: unknown }).drafts).toEqual([{ pane: PANE, text: 'half a thought', deleted: true }]);
  });

  it.each<[string, Setup]>([
    ['an empty box', { panes: [alphaPane({ screen: draftScreen('') })] }],
    ['a dim hint', { panes: [alphaPane({ screen: draftScreen('\u001b[2mTry "fix a bug"') })] }],
    ['an ended pane', { panes: [alphaPane({ screen, dead: true })] }],
  ])('says nothing about a draft for %s, and the stop is the same', async (_case, setup) => {
    const { made, code, said } = await cli(setup);
    expect(code).toBe(0);
    expect(said).not.toContain('draft');
    expect(made.tmux.panes().map(({ id }) => id)).not.toContain(PANE);
  });

  it.each<[string, Setup]>([
    ['the read fails', { tmux: { failing: 'capture-pane' } }],
    ['the screen shows no input box', { panes: [alphaPane({ screen: 'a dialog' })] }],
    ['the screen shows a text between two rules', { panes: [alphaPane({ screen: `talk\n${'─'.repeat(40)}\n Do you trust this folder?\n${'─'.repeat(40)}\n` })] }],
  ])('warns that it could not read the box when %s, and the stop is the same', async (_case, setup) => {
    const { made, code } = await cli(setup);
    expect(code).toBe(0);
    expect(made.deps.warned).toEqual([
      `The input box of ${PANE} could not be read. If it holds a draft, the draft ends with the session.`,
    ]);
    expect(made.tmux.panes().map(({ id }) => id)).not.toContain(PANE);
  });

  it('names the draft of a pane in a mode of tmux', async () => {
    const { code, out } = await cli({ tmux: { panesInMode: [PANE] } });
    expect(code).toBe(0);
    expect(out).toContain(line);
  });

  it('names the text of a box with another prompt', async () => {
    const { out } = await cli({ panes: [alphaPane({ screen: draftScreen('x').replace(/❯[^\n]*/u, '! npm test') })] });
    expect(out).toContain(`Deleted the draft in the input box of ${PANE}: ! npm test`);
  });

  it('says nothing about a draft when the signal does not go out, because the box stays', async () => {
    const { code, said } = await cli({ terminateFails: 'not permitted' });
    expect(code).toBe(1);
    expect(said).not.toContain('draft');
  });

  it('warns of the draft when the process ended and the pane does not close', async () => {
    const { made, code } = await cli({ tmux: { failing: 'kill-pane' } });
    expect(code).toBe(1);
    expect(made.deps.warned).toEqual([line]);
  });
});
