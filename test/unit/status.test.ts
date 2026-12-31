import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boardWorkItems } from '../../src/board/work-items.js';
import { failure } from '../../src/cli/errors.js';
import { renderJson, type CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runStatus, type StatusOptions } from '../../src/commands/status.js';
import { runWorkerList } from '../../src/commands/worker-list.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import type { PaneRow } from '../../src/launch/tmux.js';
import { files, maxDisplayWidth, refreshRunPath, schemaIds, workerActivity, workerRowKeys, type HookEvent } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeCoordinatorSession, writeLastSeen, writeWorkerSession, type LastSeen } from '../../src/workers/last-seen.js';
import { cancelRefreshRun, claimRefreshRun, scheduleRefreshRun, updateRefreshRun } from '../../src/workers/refresh-record.js';
import { removeWorkerRecord, writeWorkerRecord, type WorkerRecord } from '../../src/workers/registry.js';
import type { RecoveryRecord, RecoveryRow } from '../../src/workers/recovery-record.js';
import { boardRowOf, buildStatus, type LineRead, type StatusInput } from '../../src/workers/status.js';
import { writeStopMark } from '../../src/workers/stop-mark.js';
import type { WorkItem, WorkItemPort } from '../../src/workers/work-items.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { boxedScreen, recordedScreen } from '../helpers/screens.js';
import { EMPTY_WAITING } from '../helpers/board-repo.js';
import { countReadsOf } from '../helpers/read-count.js';
import { createFakeDeps, registerRoot, type FakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { gitHandler, type GitFixture } from '../helpers/git-fake.js';
import { sampleConfig, sampleConfigWithBoard, seedConfig } from '../helpers/sample-config.js';
import { expectShortOutput, plainText } from '../helpers/short-output.js';
import { LONG_AGO, psPanes } from '../helpers/ps-fake.js';
import { captureSink } from '../helpers/sink.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { unknownPort } from '../helpers/unknown-port.js';
import { busyWith, knownItem, NONE, sampleDisplay, UNKNOWN } from '../helpers/work-item.js';

const HOME = '/w/node';
const NODE = sampleConfig().core.node.id;
const MINUTE = 60_000;
const LAYOUT = layoutOf(HOME);
const BOARD_PATH = join(LAYOUT.stateDir, files.board);
const WAITING_PATH = join(LAYOUT.stateDir, files.waiting);


describe('status: the builder', () => {
  const NOW = new Date('2030-01-02T12:00:00.000Z');
  const SESSION = '00000000-0000-4000-8000-000000000001';
  const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * MINUTE).toISOString();

  const record = (id: string, project = 'web'): WorkerRecord => ({
    id,
    project,
    workCopy: `${HOME}/work-copies/${project}/${id}`,
    branch: `worker/${id}`,
    createdAt: '2030-01-01T00:00:00.000Z',
  });

  const paneOf = (worker: string, change: Partial<Omit<PaneRow, 'pid'>> = {}): PaneRow => ({
    paneId: '%7',
    pid: 4001,
    dead: false,
    worker,
    ...change,
  });

  /** A valid line. `event` and `percent` are a value and the minutes since it was written. */
  const lineOf = (fields: { event?: readonly [HookEvent, number]; percent?: readonly [number, number] }): LineRead => {
    const line: LastSeen = {
      schema: schemaIds.lastSeen,
      session_id: SESSION,
      event: fields.event?.[0] ?? null,
      event_at: fields.event === undefined ? null : minutesAgo(fields.event[1]),
      context_pct: fields.percent?.[0] ?? null,
      pct_at: fields.percent === undefined ? null : minutesAgo(fields.percent[1]),
      session_marker: 'alpha',
    };
    return { kind: 'line', line };
  };

  const inputOf = (change: Partial<StatusInput> = {}): StatusInput => ({
    records: [record('alpha')],
    panes: [paneOf('alpha')],
    lines: new Map(),
    doubts: new Map(),
    workItems: new Map(),
    holds: new Map(),
    now: NOW,
    idleAfterMinutes: 120,
    limits: sampleConfig().core.limits,
    ...change,
  });

  const firstOf = (input: StatusInput) => {
    const built = buildStatus(input);
    const [entry] = built.entries;
    if (entry === undefined) throw new Error('no entry');
    return { entry, warnings: built.warnings };
  };

  describe('idle', () => {
    const idleOf = (change: Partial<StatusInput>): boolean => firstOf(inputOf(change)).entry.idle;
    const lineMap = (read: LineRead): ReadonlyMap<string, LineRead> => new Map([['alpha', read]]);

    it.each([
      ['an event older than idle_after', 121, true],
      ['an event of exactly idle_after', 120, false],
      ['an event newer than idle_after', 119, false],
      ['an event after the current time', -500, false],
    ] as const)('is idle for a live pane at the prompt with %s: %s', (_name, minutes, idle) => {
      expect(idleOf({ lines: lineMap(lineOf({ event: ['Stop', minutes] })) })).toBe(idle);
    });

    it('takes the event time, not the percent time: a fresh percent time does not keep a worker from being idle', () => {
      const { entry } = firstOf(inputOf({ lines: lineMap(lineOf({ event: ['Stop', 300], percent: [20, 10] })) }));
      expect(entry.idle).toBe(true);
      expect(entry.activityAt).toBe(minutesAgo(10));
    });

    it('is not idle for a session that works or waits for an answer, however old its event is', () => {
      expect(idleOf({ lines: lineMap(lineOf({ event: ['UserPromptSubmit', 600] })) })).toBe(false);
      expect(idleOf({ lines: lineMap(lineOf({ event: ['Notification', 600] })) })).toBe(false);
    });

    it.each([
      ['settings that turn every hook off', { kind: 'hooks-off', file: '/f/settings.local.json' }, '/f/settings.local.json'],
      ['an event of an earlier process', { kind: 'not-current' }, null],
      ['settings that can not be read', { kind: 'fault', reason: 'EIO' }, null],
    ] as const)('is unknown, not idle and not stalled for a live pane with %s, and keeps the other facts', (_name, doubt, file) => {
      const doubts = new Map([['alpha', doubt]]);
      for (const event of ['Stop', 'UserPromptSubmit'] as const) {
        const { entry } = firstOf(inputOf({ doubts, lines: lineMap(lineOf({ event: [event, 600], percent: [20, 600] })) }));
        expect(entry).toMatchObject({ state: 'unknown', idle: false, stalled: false, hooksOffFile: file, contextPct: 20, activityAt: minutesAgo(600) });
      }
      const dead = firstOf(inputOf({ doubts, panes: [paneOf('alpha', { dead: true })], lines: lineMap(lineOf({ event: ['Stop', 600] })) }));
      expect(dead).toMatchObject({ entry: { state: 'at prompt', hooksOffFile: null }, warnings: [] });
    });

    it('is not idle for a worker with a dead pane or no pane or no session', () => {
      const lines = lineMap(lineOf({ event: ['Stop', 600] }));
      expect(idleOf({ lines, panes: [paneOf('alpha', { dead: true })] })).toBe(false);
      expect(idleOf({ lines, panes: [] })).toBe(false);
      expect(idleOf({ lines, panes: null })).toBe(false);
    });

    it('is not idle for a worker with no usable last-seen line, or a line with a percent time only', () => {
      for (const read of [undefined, { kind: 'none' }, { kind: 'fault', reason: 'EIO' }, lineOf({ percent: [20, 600] })] as const) {
        const lines = read === undefined ? new Map<string, LineRead>() : lineMap(read);
        expect(idleOf({ lines })).toBe(false);
      }
    });

    it('is a fact of the session alone: the work item does not change it', () => {
      const lines = lineMap(lineOf({ event: ['Stop', 121] }));
      for (const workItem of [NONE, busyWith('W-1'), UNKNOWN]) {
        const { entry } = firstOf(inputOf({ lines, workItems: new Map([['alpha', workItem]]) }));
        expect(entry.idle).toBe(true);
        expect(entry.workItem).toEqual(workItem);
      }
    });

    it('counts the minutes of idle_after, not a fixed time', () => {
      const lines = lineMap(lineOf({ event: ['Stop', 31] }));
      expect(idleOf({ lines, idleAfterMinutes: 30 })).toBe(true);
      expect(idleOf({ lines, idleAfterMinutes: 32 })).toBe(false);
    });
  });

  describe('no open work', () => {
    const noOpenWorkOf = (workItems: StatusInput['workItems']): boolean => firstOf(inputOf({ workItems })).entry.noOpenWork;

    it('is true only for a work item that the board knows and that has no open item', () => {
      expect(noOpenWorkOf(new Map([['alpha', NONE]]))).toBe(true);
      expect(noOpenWorkOf(new Map([['alpha', busyWith('W-1')]]))).toBe(false);
      expect(noOpenWorkOf(new Map([['alpha', UNKNOWN]]))).toBe(false);
    });

    it('is false for a worker that the port gives no answer for', () => {
      expect(noOpenWorkOf(new Map())).toBe(false);
    });
  });

  describe('the pane', () => {
    it('shows each worker as not running when no session runs', () => {
      const built = buildStatus(inputOf({ panes: null, records: [record('alpha'), record('beta')] }));
      expect(built.entries.map((entry) => [entry.id, entry.pane, entry.running])).toEqual([
        ['alpha', null, false],
        ['beta', null, false],
      ]);
    });

    it('shows a worker with a live pane as running, and a worker with an ended pane as not running', () => {
      const built = buildStatus(
        inputOf({
          records: [record('alpha'), record('beta')],
          panes: [paneOf('alpha', { paneId: '%7' }), paneOf('beta', { paneId: '%8', dead: true })],
        }),
      );
      expect(built.entries.map((entry) => [entry.pane, entry.dead, entry.running])).toEqual([
        ['%7', false, true],
        ['%8', true, false],
      ]);
    });

    it('takes the first live pane, and names every pane of the worker in one warning', () => {
      const built = buildStatus(
        inputOf({ panes: [paneOf('alpha', { paneId: '%7', dead: true }), paneOf('alpha', { paneId: '%8' }), paneOf('alpha', { paneId: '%9' })] }),
      );
      expect(built.entries[0]?.pane).toBe('%8');
      expect(built.warnings).toHaveLength(1);
      for (const id of ['alpha', '%7', '%8', '%9']) expect(built.warnings[0]).toContain(id);
    });

    it('ignores a pane of a worker that has no record', () => {
      const built = buildStatus(inputOf({ panes: [paneOf('ghost')] }));
      expect(built.entries[0]?.pane).toBeNull();
      expect(built.warnings).toEqual([]);
    });
  });

  describe('the last-seen line', () => {
    it('reads the state, the percent and the mark from the line', () => {
      const { entry } = firstOf(inputOf({ lines: new Map([['alpha', lineOf({ event: ['UserPromptSubmit', 1], percent: [41, 1] })]]) }));
      expect(entry).toMatchObject({ state: 'busy', contextPct: 41, mark: 'MAX' });
    });

    it.each([
      ['Notification', 'waits'],
      ['PreToolUse', 'busy'],
    ] as const)('reads the state of a %s line as %s', (event, state) => {
      const { entry } = firstOf(inputOf({ lines: new Map([['alpha', lineOf({ event: [event, 1] })]]) }));
      expect(entry.state).toBe(state);
    });

    it('says unknown for a worker with no line, and for a line that the worker does not own', () => {
      for (const read of [undefined, { kind: 'none' }] as const) {
        const lines = read === undefined ? new Map<string, LineRead>() : new Map<string, LineRead>([['alpha', read]]);
        const built = buildStatus(inputOf({ lines }));
        expect(built.entries[0]).toMatchObject({ state: 'unknown', contextPct: null, mark: null });
        expect(built.warnings).toEqual([]);
      }
    });

    it('gives the hold of the read, null with no read, and null with a warning for a hold file that cannot be read', () => {
      expect(firstOf(inputOf()).entry.hold).toBeNull();
      expect(firstOf(inputOf()).warnings).toEqual([]);
      expect(firstOf(inputOf({ holds: new Map([['alpha', { kind: 'hold', hold: 'on-hold' }]]) })).entry.hold).toBe('on-hold');
      const faulted = firstOf(inputOf({ holds: new Map([['alpha', { kind: 'fault', reason: 'cannot stat: EIO' }]]) }));
      expect(faulted.entry.hold).toBeNull();
      expect(faulted.warnings).toEqual(['cannot read the hold word of the worker alpha: cannot stat: EIO']);
    });

    it('names the worker and the reason in a warning for a line that cannot be read', () => {
      const built = buildStatus(inputOf({ lines: new Map([['alpha', { kind: 'fault', reason: 'cannot stat: EIO' }]]) }));
      expect(built.entries[0]).toMatchObject({ state: 'unknown', contextPct: null });
      expect(built.warnings).toHaveLength(1);
      expect(built.warnings[0]).toContain('alpha');
      expect(built.warnings[0]).toContain('EIO');
    });
  });

  describe('session facts', () => {
    const lineWith = (change: Partial<LastSeen>): LineRead => ({
      kind: 'line',
      line: {
        schema: schemaIds.lastSeen,
        session_id: SESSION,
        event: null,
        event_at: null,
        context_pct: null,
        pct_at: null,
        session_marker: 'alpha',
        ...change,
      },
    });
    const msAgo = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
    const rowOf = (change: Partial<StatusInput>) => boardRowOf(firstOf(inputOf(change)).entry);
    const lineMap = (read: LineRead): ReadonlyMap<string, LineRead> => new Map([['alpha', read]]);
    const busyAt = (ms: number): ReadonlyMap<string, LineRead> => lineMap(lineWith({ event: 'UserPromptSubmit', event_at: msAgo(ms) }));
    const LIMIT = workerActivity.stalledAfterMs;

    it.each([
      ['older than the limit', LIMIT + 1, true],
      ['exactly as old as the limit', LIMIT, false],
      ['newer than the limit', LIMIT - 1, false],
      ['after the current time by more than the limit', -(LIMIT + 1), false],
    ] as const)('says that a busy session on a live pane with an activity time %s is stalled: %s', (_name, age, stalled) => {
      const input = inputOf({ lines: busyAt(age) });
      expect(firstOf(input).entry.stalled).toBe(stalled);
      expect(boardRowOf(firstOf(input).entry).stalled).toBe(stalled);
    });

    it('never says that a busy session with no activity time, or a time that does not parse, is stalled', () => {
      expect(rowOf({ lines: lineMap(lineWith({ event: 'UserPromptSubmit' })) }).stalled).toBe(false);
      expect(rowOf({ lines: lineMap(lineWith({ event: 'UserPromptSubmit', event_at: 'last week' })) }).stalled).toBe(false);
      expect(rowOf({ lines: lineMap(lineWith({ event: 'UserPromptSubmit', event_at: '' })) }).stalled).toBe(false);
    });

    it.each(['Stop', 'Notification'] as const)('never says that a session after the event %s is stalled, however old its activity time is', (event) => {
      const row = rowOf({ lines: lineMap(lineWith({ event, event_at: msAgo(50 * LIMIT) })) });
      expect(row.stalled).toBe(false);
    });

    it('never says that a worker with no line is stalled', () => {
      for (const lines of [new Map<string, LineRead>(), lineMap({ kind: 'none' }), lineMap({ kind: 'fault', reason: 'EIO' })]) {
        expect(rowOf({ lines }).stalled).toBe(false);
      }
    });

    it('never says that a worker with no pane or a dead pane is stalled, whatever its last line says', () => {
      const lines = busyAt(50 * LIMIT);
      expect(rowOf({ lines }).stalled).toBe(true);
      for (const panes of [[], null, [paneOf('alpha', { dead: true })]]) {
        const row = rowOf({ lines, panes });
        expect(row).toMatchObject({ paneLive: false, stalled: false, sessionState: 'busy' });
      }
    });

    it('takes the newer of the event time and the percent time as the activity time', () => {
      const old = msAgo(50 * LIMIT);
      const recent = msAgo(1000);
      const eventOld = rowOf({ lines: lineMap(lineWith({ event: 'PreToolUse', event_at: old, context_pct: 30, pct_at: recent })) });
      expect(eventOld).toMatchObject({ activityAt: recent, stalled: false });
      const percentOld = rowOf({ lines: lineMap(lineWith({ event: 'PreToolUse', event_at: recent, context_pct: 30, pct_at: old })) });
      expect(percentOld).toMatchObject({ activityAt: recent, stalled: false });
      const bothOld = rowOf({ lines: lineMap(lineWith({ event: 'PreToolUse', event_at: old, context_pct: 30, pct_at: old })) });
      expect(bothOld).toMatchObject({ activityAt: old, stalled: true });
    });

    it('gives no activity time for a worker with no time on its line or no line', () => {
      expect(rowOf({ lines: lineMap(lineWith({ event: 'Stop' })) }).activityAt).toBeNull();
      expect(rowOf({ lines: new Map() }).activityAt).toBeNull();
    });

    it.each([
      ['SessionStart', 'at prompt'],
      ['Stop', 'at prompt'],
      ['UserPromptSubmit', 'busy'],
      ['Notification', 'waits'],
    ] as const)('gives the raw state of the last event: %s is %s', (event, state) => {
      expect(rowOf({ lines: lineMap(lineWith({ event, event_at: msAgo(1000) })) }).sessionState).toBe(state);
    });

    it('gives the state unknown for a worker with no line that it owns', () => {
      for (const lines of [new Map<string, LineRead>(), lineMap({ kind: 'none' }), lineMap({ kind: 'fault', reason: 'EIO' })]) {
        expect(rowOf({ lines }).sessionState).toBe('unknown');
      }
    });

    it('says that the pane is live only for a pane that exists and has not ended', () => {
      expect(rowOf({}).paneLive).toBe(true);
      expect(rowOf({ panes: [paneOf('alpha', { dead: true })] }).paneLive).toBe(false);
      expect(rowOf({ panes: [paneOf('beta')] }).paneLive).toBe(false);
      expect(rowOf({ panes: null }).paneLive).toBe(false);
    });
  });

  describe('the worker row', () => {
    const DISPLAY = sampleDisplay('B-1', 'doing', { stage: 'build', stageAt: '2030-01-02T10:00:00.000Z' });
    const rowOf = (workItem?: WorkItem) =>
      boardRowOf(firstOf(inputOf(workItem === undefined ? {} : { workItems: new Map([['alpha', workItem]]) })).entry);

    it('holds exactly the keys of the worker row and no final state word', () => {
      expect(Object.keys(rowOf(knownItem('B-1', { display: DISPLAY })))).toEqual(Object.values(workerRowKeys));
    });

    it('gives the item, its title, its status, its stage, the stage time and the number of parked items', () => {
      const row = rowOf(knownItem('B-1', { display: DISPLAY, parked: ['B-0', 'B-9'] }));
      expect(row).toMatchObject({
        itemId: 'B-1',
        itemTitle: 'Item B-1',
        itemStatus: 'doing',
        stage: 'build',
        stageAt: '2030-01-02T10:00:00.000Z',
        parkedCount: 2,
      });
    });

    it('gives null item fields and the number of parked items for a worker with no open item', () => {
      expect(rowOf(knownItem(null, { parked: ['B-0'] }))).toMatchObject({
        itemId: null,
        itemTitle: null,
        itemStatus: null,
        stage: null,
        stageAt: null,
        parkedCount: 1,
      });
      expect(rowOf(NONE).parkedCount).toBe(0);
    });

    it('gives null item fields and a null count for a work item that is unknown or that the port did not give', () => {
      for (const workItem of [UNKNOWN, undefined]) {
        expect(rowOf(workItem)).toMatchObject({
          itemId: null,
          itemTitle: null,
          itemStatus: null,
          stage: null,
          stageAt: null,
          parkedCount: null,
        });
      }
    });

    it('gives null for the fields of display data that an item does not have', () => {
      const row = rowOf(knownItem('B-2', { display: sampleDisplay('B-2', 'todo') }));
      expect(row).toMatchObject({ itemId: 'B-2', itemTitle: 'Item B-2', itemStatus: 'todo', stage: null, stageAt: null });
      expect(rowOf(busyWith('B-3'))).toMatchObject({ itemId: 'B-3', itemTitle: null, itemStatus: null, stage: null, stageAt: null });
    });

    it('removes the control characters from the title and makes it one line', () => {
      const escape = String.fromCodePoint(0x1b);
      const row = rowOf(knownItem('B-1', { display: { ...DISPLAY, title: `Ship${escape} the\nfirst\tpart` } }));
      expect(row.itemTitle).toBe('Ship the first part');
    });

    it('cuts the title to the display width', () => {
      const row = rowOf(knownItem('B-1', { display: { ...DISPLAY, title: 'x'.repeat(maxDisplayWidth + 5) } }));
      expect(row.itemTitle).toBe('x'.repeat(maxDisplayWidth));
    });
  });

  it('keeps the order of the records and changes none of its inputs', () => {
    const records = [record('beta'), record('alpha')];
    const lines = new Map<string, LineRead>([['alpha', lineOf({ event: ['Stop', 5] })]]);
    const input = inputOf({ records, lines });
    const before = JSON.stringify([input.records, input.panes, [...lines]]);
    const built = buildStatus(input);
    expect(built.entries.map((entry) => entry.id)).toEqual(['beta', 'alpha']);
    expect(JSON.stringify([input.records, input.panes, [...lines]])).toBe(before);
  });
});

interface WorkerSeed {
  readonly id: string;
  readonly project?: string;
  /** The line of the session. A seed with no line has no pointer either. */
  readonly line?: { readonly event?: HookEvent; readonly percent?: number };
}

interface Setup {
  /** The start of the process of each pane. Default: long before every event. Undefined: the process is gone. */
  readonly startOf?: (pid: number) => number | undefined;
  readonly workers?: readonly WorkerSeed[];
  readonly panes?: readonly PaneFixture[];
  readonly tmux?: TmuxFixture;
  readonly config?: FactoryConfig;
  /** The current folder. Default: /w. */
  readonly cwd?: string;
  /** The projects that the factory list holds for the factory folder. */
  readonly projects?: readonly string[];
  readonly git?: GitFixture;
  /** True: the node has no state folder at all, so no board file either. A node with workers always has one. */
  readonly noState?: boolean;
  /** Links of the file system: a path under a key resolves to the same path under the value. */
  readonly links?: Readonly<Record<string, string>>;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
}

const sessionOf = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

const pane = (worker: string, change: Partial<PaneFixture> = {}): PaneFixture => ({
  session: NODE,
  options: { '@worker': worker },
  ...change,
});

const withIdleAfter = (idleAfter: string): FactoryConfig => {
  const config = sampleConfig();
  return { ...config, core: { ...config.core, limits: { ...config.core.limits, idle_after: idleAfter } } };
};

const make = async (setup: Setup = {}): Promise<Made> => {
  const tmux = tmuxHandler({ sessions: { [NODE]: HOME }, panes: setup.panes ?? [], ...setup.tmux });
  const git = gitHandler(setup.git);
  const run: RunHandler = (call) => {
    if (call.command === 'ps') return psPanes(setup.startOf)(call);
    return call.command === 'git' ? git.handler(call) : tmux.handler(call);
  };
  const cwd = setup.cwd ?? '/w';
  const deps = createFakeDeps({
    cwd,
    os: 'darwin',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state' },
    run,
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  const config = setup.config ?? sampleConfig();
  seedConfig(deps, HOME, config);
  registerRoot(deps, HOME, config.core.node.id, setup.projects ?? []);
  if (setup.noState === true) {
    // `registerRoot` writes the marker file of the state folder. Take it away, so the node has no state folder.
    deps.files.delete(LAYOUT.nodeJson);
    deps.dirs.delete(LAYOUT.stateDir);
  } else {
    // `init` writes both board files, so a node has them, empty at the start.
    deps.seed(BOARD_PATH, boardText([]));
    deps.seed(WAITING_PATH, EMPTY_WAITING);
  }
  deps.seedDir(cwd);
  for (const project of setup.projects ?? []) deps.seedDir(`${project}/.git`);
  for (const [index, seed] of (setup.workers ?? []).entries()) {
    const project = seed.project ?? 'web';
    const written = await writeWorkerRecord(deps, HOME, {
      id: seed.id,
      project,
      workCopy: `${HOME}/work-copies/${project}/${seed.id}`,
      branch: `worker/${seed.id}`,
    });
    if (!written.ok) throw new Error(written.error.message);
    if (seed.line === undefined) continue;
    const session = sessionOf(index + 1);
    const pointer = await writeWorkerSession(deps, HOME, seed.id, session);
    if (!pointer.ok) throw new Error(pointer.error.message);
    if (seed.line.event !== undefined) await writeLastSeen(deps, HOME, session, { kind: 'event', event: seed.line.event }, seed.id);
    if (seed.line.percent !== undefined) await writeLastSeen(deps, HOME, session, { kind: 'percent', percent: seed.line.percent }, seed.id);
  }
  return { deps, tmux: tmux.log };
};

/** A port that answers from a table, and records the ids that it was asked about. A worker that the table lacks is not answered. */
const portOf = (items: Readonly<Record<string, WorkItem>>): { readonly port: WorkItemPort; readonly asked: (readonly string[])[] } => {
  const asked: (readonly string[])[] = [];
  const port: WorkItemPort = {
    itemsOf: async (_deps, _home, ids) => {
      asked.push(ids);
      const answers = ids.flatMap((id) => {
        const item = items[id];
        return item === undefined ? [] : [[id, item] as const];
      });
      return ok(new Map(answers));
    },
  };
  return { port, asked };
};

const options = (change: Partial<StatusOptions> = {}): StatusOptions => ({ home: HOME, ...change });

const statusOf = async (made: Made, port: WorkItemPort = unknownPort, change: Partial<StatusOptions> = {}): Promise<CommandOutput> => {
  const result = await runStatus(made.deps, options(change), recipes, port);
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

interface Row {
  readonly id: string;
  readonly project: string;
  readonly state: string;
  readonly workItem: string;
  readonly idle: string;
}

/** The rows of the table, below the title line. A column is cut at two spaces or more. */
const rowsOf = (output: CommandOutput): Row[] =>
  output.lines.slice(1).map((line) => {
    const [id = '', project = '', state = '', workItem = '', idle = ''] = line.text.split(/\s{2,}/);
    return { id, project, state, workItem, idle };
  });

const titleOf = (output: CommandOutput): string[] => (output.lines[0]?.text ?? '').split(/\s{2,}/);

interface JsonWorker {
  readonly id: string;
  readonly project: string;
  readonly pane: string | null;
  readonly dead: boolean;
  readonly state: string;
  readonly contextPct: number | null;
  readonly mark: string | null;
  readonly activityAt: string | null;
  readonly workItem: WorkItem;
  readonly idle: boolean;
  readonly itemId: string | null;
  readonly itemTitle: string | null;
  readonly itemStatus: string | null;
  readonly stage: string | null;
  readonly stageAt: string | null;
  readonly parkedCount: number | null;
  readonly paneLive: boolean;
  readonly sessionState: string;
  readonly stalled: boolean;
  readonly hold: string | null;
}

const jsonOf = (output: CommandOutput) =>
  output.json as unknown as {
    readonly schema: string;
    readonly home: string;
    readonly running: boolean;
    readonly workers: readonly JsonWorker[];
    readonly invalid: readonly { readonly name: string; readonly reason: string }[];
  };

const snapshot = (deps: FakeDeps): string => JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',');

const listCalls = (made: Made): string[] => made.tmux.commands().filter((command) => command.startsWith('list-panes'));

describe('status: the table', () => {
  it('lists the state, the work item and the idle state of each worker, in the order of the ids', async () => {
    const made = await make({
      workers: [
        { id: 'beta', project: 'api', line: { event: 'UserPromptSubmit', percent: 12 } },
        { id: 'alpha', project: 'web', line: { event: 'Stop', percent: 35 } },
      ],
      panes: [pane('alpha', { id: '%7' }), pane('beta', { id: '%9' })],
    });
    const { port } = portOf({ alpha: busyWith('W-7'), beta: NONE });
    const output = await statusOf(made, port);
    expect(titleOf(output)).toEqual(['ID', 'PROJECT', 'STATE', 'WORK ITEM', 'IDLE']);
    expect(rowsOf(output)).toEqual([
      { id: 'alpha', project: 'web', state: 'at prompt', workItem: 'W-7', idle: 'no' },
      { id: 'beta', project: 'api', state: 'busy', workItem: 'none', idle: 'no' },
    ]);
    expect(output.failed).toBe(false);
    expect(output.warnings).toEqual([]);
  });

  it('shows a dash as the project of a worker with a folder, beside a copy worker, also in the report file', async () => {
    const made = await make({
      workers: ['alpha', 'beta'].map((id) => ({ id, line: { event: 'Stop' as const } })),
      panes: [pane('alpha', { pid: 4001 }), pane('beta', { pid: 4002 })],
    });
    const deps = { ...made.deps, env: { ...made.deps.env, HOME: '/owner' } };
    deps.seedDir('/owner/.claude');
    deps.seed('/owner/work/.claude/settings.local.json', JSON.stringify(ownSettingsEntries));
    deps.seed(workerPathsOf(HOME, 'alpha').recordFile, JSON.stringify({
      schema: schemaIds.workerRecord, id: 'alpha', folder: '/owner/work', created_at: deps.now().toISOString(),
    }));
    const output = await statusOf({ ...made, deps }, portOf({ alpha: NONE, beta: NONE }).port);
    expect(rowsOf(output)).toEqual([
      { id: 'alpha', project: '-', state: 'at prompt', workItem: 'none', idle: 'no' },
      { id: 'beta', project: 'web', state: 'at prompt', workItem: 'none', idle: 'no' },
    ]);
    expect(output.warnings).toEqual([]);
    expect(JSON.parse(deps.files.get(LAYOUT.reportFile) ?? '{}')).toMatchObject({
      workers: [{ id: 'alpha', project: '-' }, { id: 'beta', project: 'web' }],
    });
  });

  it('shows a worker as idle when its event is older than idle_after', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop', percent: 5 } }], panes: [pane('alpha')] });
    made.deps.advance(121 * MINUTE);
    const output = await statusOf(made, portOf({ alpha: NONE }).port);
    expect(rowsOf(output)).toMatchObject([{ id: 'alpha', state: 'at prompt', workItem: 'none', idle: 'yes' }]);
  });

  const settingsFile = (id: string): string => `${HOME}/work-copies/web/${id}/.claude/settings.local.json`;
  const threeWorkers = ['alpha', 'beta', 'gamma'].map((id) => ({ id, line: { event: 'Stop' as const } }));
  const threePanes = [pane('alpha', { pid: 4001 }), pane('beta', { pid: 4002 }), pane('gamma', { pid: 4003 })];
  const psCalls = (made: Made) => made.deps.calls.filter(({ command }) => command === 'ps');

  it('shows a worker with every hook off as unknown and never idle, and names the setting and its file', async () => {
    const made = await make({ workers: threeWorkers, panes: threePanes });
    made.deps.seed(settingsFile('beta'), '{"disableAllHooks":true}');
    made.deps.advance(600 * MINUTE);
    const output = await statusOf(made, portOf({ alpha: NONE, beta: NONE, gamma: NONE }).port);
    expect(rowsOf(output)).toMatchObject([
      { id: 'alpha', state: 'at prompt', idle: 'yes' }, { id: 'beta', state: 'unknown', idle: 'no' }, { id: 'gamma', state: 'at prompt', idle: 'yes' },
    ]);
    expect(output.warnings).toEqual([
      `cannot tell what the worker beta does now: disableAllHooks is true in ${settingsFile('beta')}, so Claude Code runs no hook. Remove that key.`,
    ]);
  });

  it('shows a worker whose event is older than the process of its pane as unknown, with one ps call for all the workers', async () => {
    const later = Date.parse('2030-01-02T04:00:00.000Z');
    const made = await make({ workers: threeWorkers, panes: threePanes, startOf: (pid) => (pid === 4001 ? later : pid === 4002 ? undefined : 0) });
    made.deps.advance(600 * MINUTE);
    const output = await statusOf(made, portOf({ alpha: NONE, beta: NONE, gamma: NONE }).port);
    expect(rowsOf(output)).toMatchObject([
      { id: 'alpha', state: 'unknown', idle: 'no' }, { id: 'beta', state: 'unknown', idle: 'no' }, { id: 'gamma', state: 'at prompt', idle: 'yes' },
    ]);
    expect(output.warnings).toEqual([]);
    expect(psCalls(made).map(({ args }) => args.at(-1))).toEqual(['4001,4002,4003']);
  });

  it('shows every live worker as unknown with one warning when ps fails', async () => {
    const made = await make({ workers: threeWorkers, panes: threePanes, startOf: () => undefined });
    const output = await statusOf(made, portOf({ alpha: NONE, beta: NONE, gamma: NONE }).port);
    expect(rowsOf(output).map(({ state }) => state)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(output.warnings).toEqual(['cannot tell what the workers do now: cannot read the start of the processes: ps ended with code 1']);
  });

  it('keeps the table when the settings of one worker can not be read', async () => {
    const made = await make({ workers: threeWorkers, panes: threePanes });
    made.deps.seed(settingsFile('beta'), '{}');
    const { fs } = made.deps;
    const stat: typeof fs.stat = async (path) => (path === settingsFile('beta') ? failure('EIO') : fs.stat(path));
    const output = await statusOf({ ...made, deps: { ...made.deps, fs: { ...fs, stat } } }, portOf({ alpha: NONE, beta: NONE, gamma: NONE }).port);
    expect(rowsOf(output).map(({ state }) => state)).toEqual(['at prompt', 'unknown', 'at prompt']);
    expect(output.warnings).toEqual([expect.stringContaining('cannot read the hook settings of the worker beta')]);
  });

  it('does not show a worker as idle while its event is newer than idle_after', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    made.deps.advance(119 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({ alpha: NONE }).port))[0]?.idle).toBe('no');
  });

  it('shows a worker as idle by its session alone: open work on the board does not change the idle column', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    made.deps.advance(600 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({ alpha: busyWith('W-2') }).port))).toMatchObject([{ workItem: 'W-2', idle: 'yes' }]);
  });

  it('does not show a worker as idle while its session works, however old its event is', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'UserPromptSubmit' } }], panes: [pane('alpha')] });
    made.deps.advance(600 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({ alpha: NONE }).port))[0]?.idle).toBe('no');
  });

  it('takes idle_after from the config', async () => {
    const made = await make({ config: withIdleAfter('30m'), workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    made.deps.advance(31 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({ alpha: NONE }).port))[0]?.idle).toBe('yes');
  });

  it('counts an idle_after in hours', async () => {
    const made = await make({ config: withIdleAfter('3h'), workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    made.deps.advance(179 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({ alpha: NONE }).port))[0]?.idle).toBe('no');
    made.deps.advance(2 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({ alpha: NONE }).port))[0]?.idle).toBe('yes');
  });

  it('says that there is no worker, with an empty list in the JSON', async () => {
    const output = await statusOf(await make());
    expect(output.lines.map((line) => line.text)).toEqual(['No workers yet.']);
    expect(jsonOf(output)).toMatchObject({ schema: schemaIds.status, home: HOME, running: true, workers: [], invalid: [] });
  });

  it('puts the same facts in the JSON, with the work item as it is', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'PreCompact', percent: 41 } }], panes: [pane('alpha', { id: '%7' })] });
    const output = await statusOf(made, portOf({ alpha: busyWith('W-3') }).port);
    expect(jsonOf(output)).toEqual({
      schema: schemaIds.status,
      home: HOME,
      running: true,
      workers: [
        {
          id: 'alpha',
          project: 'web',
          pane: '%7',
          dead: false,
          state: 'busy',
          contextPct: 41,
          mark: 'MAX',
          activityAt: made.deps.now().toISOString(),
          workItem: busyWith('W-3'),
          idle: false,
          itemId: 'W-3',
          itemTitle: null,
          itemStatus: null,
          stage: null,
          stageAt: null,
          parkedCount: 0,
          paneLive: true,
          sessionState: 'busy',
          stalled: false,
          hold: 'none',
        },
      ],
      invalid: [],
    });
  });

  it('shows the hold word of worker mark in status --json, and none for a worker with no mark', async () => {
    const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
    made.deps.seed(workerPathsOf(HOME, 'alpha').holdFile, 'parked\n');
    expect(jsonOf(await statusOf(made)).workers.map((worker) => worker.hold)).toEqual(['parked', 'none']);
  });

  it('gives no final state word: the state key stays the shown state and the row adds the raw session state', async () => {
    const made = await make({
      workers: [{ id: 'alpha', line: { event: 'UserPromptSubmit', percent: 10 } }, { id: 'beta', line: { event: 'Stop', percent: 10 } }],
      panes: [pane('alpha', { dead: true }), pane('beta')],
    });
    const [alpha, beta] = jsonOf(await statusOf(made, unknownPort)).workers;
    expect(alpha).toMatchObject({ state: 'stopped', sessionState: 'busy', paneLive: false, stalled: false });
    expect(beta).toMatchObject({ state: 'at prompt', sessionState: 'at prompt', paneLive: true, stalled: false });
    const older = ['id', 'project', 'pane', 'dead', 'state', 'contextPct', 'mark', 'workItem', 'idle'];
    for (const worker of [alpha, beta]) {
      expect(Object.keys(worker ?? {}).sort()).toEqual([...older, ...Object.values(workerRowKeys)].sort());
    }
  });

  it('says that a worker is stalled when its session is busy and its activity is older than the limit', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'UserPromptSubmit', percent: 10 } }], panes: [pane('alpha')] });
    made.deps.advance(workerActivity.stalledAfterMs);
    expect(jsonOf(await statusOf(made)).workers[0]?.stalled).toBe(false);
    made.deps.advance(1);
    expect(jsonOf(await statusOf(made)).workers[0]).toMatchObject({ stalled: true, sessionState: 'busy' });
  });
});

describe('status: the stub of the work item port', () => {
  it('shows the work item as unknown, and the idle state from the session alone', async () => {
    const made = await make({
      workers: [
        { id: 'alpha', line: { event: 'Stop', percent: 5 } },
        { id: 'beta', line: { event: 'Stop', percent: 6 } },
      ],
      panes: [pane('alpha'), pane('beta')],
    });
    made.deps.advance(24 * 60 * MINUTE);
    const output = await statusOf(made);
    expect(rowsOf(output)).toMatchObject([
      { id: 'alpha', workItem: 'unknown', idle: 'yes' },
      { id: 'beta', workItem: 'unknown', idle: 'yes' },
    ]);
    expect(jsonOf(output).workers.map((worker) => [worker.workItem, worker.idle])).toEqual([
      [{ state: 'unknown' }, true],
      [{ state: 'unknown' }, true],
    ]);
  });

  it('asks the port once, with the ids of all the workers', async () => {
    const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }], panes: [pane('alpha')] });
    const { port, asked } = portOf({});
    await statusOf(made, port);
    expect(asked).toEqual([['alpha', 'beta', 'gamma']]);
  });

  it('treats a worker that the port does not answer for as unknown', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    made.deps.advance(600 * MINUTE);
    expect(rowsOf(await statusOf(made, portOf({}).port))).toMatchObject([{ workItem: 'unknown', idle: 'yes' }]);
  });

  it('warns and shows every work item as unknown when the port fails', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    made.deps.advance(600 * MINUTE);
    const broken: WorkItemPort = { itemsOf: async () => failure('the board cannot be read: EIO') };
    const output = await statusOf(made, broken);
    expect(rowsOf(output)).toMatchObject([{ workItem: 'unknown', idle: 'yes' }]);
    expect(output.warnings).toHaveLength(1);
    expect(output.warnings[0]).toContain('EIO');
    expect(output.failed).toBe(false);
  });
});

describe('status: the panes', () => {
  it('makes one list-panes call for three workers', async () => {
    const made = await make({
      workers: [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }],
      panes: [pane('alpha'), pane('beta'), pane('gamma')],
    });
    const output = await statusOf(made);
    expect(listCalls(made)).toHaveLength(1);
    expect(rowsOf(output).map((row) => row.state)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('shows each worker as stopped, and makes no list-panes call, when no tmux session runs', async () => {
    const made = await make({
      tmux: { sessions: {} },
      workers: [
        { id: 'alpha', line: { event: 'Stop', percent: 31 } },
        { id: 'beta' },
        { id: 'gamma' },
      ],
    });
    const output = await statusOf(made);
    expect(rowsOf(output).map((row) => [row.id, row.state])).toEqual([
      ['alpha', 'stopped'],
      ['beta', 'stopped'],
      ['gamma', 'stopped'],
    ]);
    expect(output.failed).toBe(false);
    expect(jsonOf(output).running).toBe(false);
    expect(jsonOf(output).workers.map((worker) => worker.state)).toEqual(['stopped', 'stopped', 'stopped']);
    expect(listCalls(made)).toEqual([]);
  });

  it('shows a worker with no pane, and a worker with an ended pane, as stopped', async () => {
    const made = await make({
      workers: [
        { id: 'alpha', line: { event: 'Stop' } },
        { id: 'beta', line: { event: 'Stop' } },
        { id: 'gamma', line: { event: 'UserPromptSubmit' } },
      ],
      panes: [pane('beta', { id: '%8', dead: true }), pane('gamma', { id: '%9' })],
    });
    const output = await statusOf(made);
    expect(rowsOf(output).map((row) => [row.id, row.state])).toEqual([
      ['alpha', 'stopped'],
      ['beta', 'stopped'],
      ['gamma', 'busy'],
    ]);
    expect(jsonOf(output).workers[1]).toMatchObject({ pane: '%8', dead: true, state: 'stopped' });
  });

  it('shows a worker that waits at a dialog as waits, in the table and in the JSON', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Notification' } }], panes: [pane('alpha', { id: '%7' })] });
    const output = await statusOf(made);
    expect(rowsOf(output).map((row) => [row.id, row.state])).toEqual([['alpha', 'waits']]);
    expect(jsonOf(output).workers[0]).toMatchObject({ id: 'alpha', pane: '%7', state: 'waits' });
  });

  it('refuses a session of the same name that belongs to another factory folder, and lists no pane', async () => {
    const made = await make({ tmux: { sessions: { [NODE]: '/elsewhere' } }, workers: [{ id: 'alpha' }] });
    const result = await runStatus(made.deps, options(), recipes, unknownPort);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('not-ready');
    expect(listCalls(made)).toEqual([]);
  });

  it('calls no tmux command that changes a pane or a window', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], panes: [pane('alpha')] });
    await statusOf(made);
    expect(made.tmux.commands().filter((command) => !/^(has-session|show-options|list-panes)/.test(command))).toEqual([]);
  });
});

describe('status: the output is short', () => {
  const workers: readonly WorkerSeed[] = [
    { id: 'alpha', project: 'web', line: { event: 'Stop', percent: 35 } },
    { id: 'beta', project: 'api', line: { event: 'UserPromptSubmit', percent: 12 } },
    { id: 'gamma', project: 'web', line: { event: 'Stop', percent: 5 } },
  ];
  const fleet: Setup = {
    workers,
    panes: [pane('alpha', { id: '%7' }), pane('beta', { id: '%9' }), pane('gamma', { id: '%11' })],
  };
  const items = { alpha: busyWith('W-7'), beta: NONE, gamma: NONE };

  it('has a short first line and few lines for three workers, for a run with no session, and for a run with no worker', async () => {
    const shapes: readonly (readonly [Made, WorkItemPort])[] = [
      [await make(fleet), portOf(items).port],
      [await make({ workers, tmux: { sessions: {} } }), unknownPort],
      [await make(), unknownPort],
    ];
    for (const [made, port] of shapes) expectShortOutput(plainText(await statusOf(made, port)));
  });

  it('has the size of its output on the fixture of three workers in the token budget, row 2', async () => {
    const text = plainText(await statusOf(await make(fleet), portOf(items).port));
    const row = budgetRow(2);
    expect(row.command).toBe('`factory status`');
    expect(row.measured).toBe(tokensOf(text));
    expect(tokensOf(text)).toBeLessThanOrEqual(row.budget);
  });
});

describe('status: a record that is not valid', () => {
  it('names the folder and the reason, and lists the other workers', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop' } }] });
    made.deps.seed('/w/node/.factory/workers/broken/worker.json', 'not json');
    const output = await statusOf(made);
    expect(rowsOf(output).map((row) => row.id)).toEqual(['alpha']);
    expect(output.warnings).toHaveLength(1);
    expect(output.warnings[0]).toContain('broken');
    expect(jsonOf(output).invalid).toEqual([{ name: 'broken', reason: expect.stringContaining('not valid JSON') }]);
  });
});

describe('status: the refresh run record', () => {
  const schedule = async (deps: FakeDeps) => {
    const result = await scheduleRefreshRun(deps, HOME, { caller: 'pane', coordinatorPane: true });
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };

  const claim = async (made: Made) => {
    const record = await schedule(made.deps);
    const deps = { ...made.deps, run: async () => ok({ exitCode: 0, stdout: 'Sun Nov 22 12:00:00 2026', stderr: '' }) };
    expect((await claimRefreshRun(deps, HOME, record.token)).ok).toBe(true);
    return { deps, ...record };
  };

  it('warns once about an unfinished run and leaves the status JSON unchanged', async () => {
    const made = await make();
    const before = await statusOf(made);
    await schedule(made.deps);
    const output = await statusOf(made);
    expect(output.warnings).toEqual([expect.stringMatching(/refresh run .*unfinished.*"factory refresh --result"/)]);
    expect(output.json).toEqual(before.json);
  });

  it('warns once about a run that failed', async () => {
    const made = await make();
    const { deps, token } = await claim(made);
    expect((await updateRefreshRun(deps, HOME, token, {
      kind: 'failed', fault: { warning: 'the session ended', remedy: 'Run "factory start".' },
    })).ok).toBe(true);
    const output = await statusOf(made);
    expect(output.warnings).toEqual([expect.stringMatching(/refresh run .*failed.*"factory refresh --result"/)]);
    expect(output.warnings.join('')).not.toContain(token);
  });

  it('warns once about a completed run with a session fault', async () => {
    const made = await make();
    const { deps, token } = await claim(made);
    expect((await updateRefreshRun(deps, HOME, token, {
      kind: 'outcome', outcome: { role: 'worker', id: 'alpha', status: 'fault', warning: 'the session did not stop', remedy: 'Check the pane.' },
    })).ok).toBe(true);
    expect((await updateRefreshRun(deps, HOME, token, { kind: 'done' })).ok).toBe(true);
    expect((await statusOf(made)).warnings).toEqual([expect.stringMatching(/refresh run .*faults.*"factory refresh --result"/)]);
  });

  it('signals the number of notices even when all sessions resumed', async () => {
    const made = await make();
    const { deps, token } = await claim(made);
    expect((await updateRefreshRun(deps, HOME, token, {
      kind: 'outcome', outcome: { role: 'worker', id: 'alpha', status: 'resumed', notices: ['Launch notice.', 'Second notice.'] },
    })).ok).toBe(true);
    expect((await updateRefreshRun(deps, HOME, token, { kind: 'done' })).ok).toBe(true);

    const status = await statusOf(made);

    expect(status.warnings).toEqual([expect.stringMatching(/refresh run .*done.*2 notices.*"factory refresh --result"/)]);
  });

  it('names no fault for a session that started with a new conversation', async () => {
    const made = await make();
    const { deps, token } = await claim(made);
    expect((await updateRefreshRun(deps, HOME, token, {
      kind: 'outcome', outcome: { role: 'worker', id: 'alpha', status: 'started', notices: ['A new conversation starts.'] },
    })).ok).toBe(true);
    expect((await updateRefreshRun(deps, HOME, token, { kind: 'done' })).ok).toBe(true);

    const { warnings } = await statusOf(made);

    expect(warnings).toEqual([expect.stringMatching(/refresh run .*done \(1 notice\)/)]);
  });

  it('names the acting worker and its resume command even after cancellation', async () => {
    const made = await make();
    const { deps, token } = await claim(made);
    expect((await updateRefreshRun(deps, HOME, token, { kind: 'acting', role: 'worker', id: 'alpha' })).ok).toBe(true);
    expect((await cancelRefreshRun(deps, HOME)).ok).toBe(true);
    expect((await statusOf(made)).warnings).toEqual([expect.stringMatching(/worker alpha.*"factory worker resume alpha"/)]);
  });

  it('does not warn about a completed run with no faults', async () => {
    const made = await make();
    const { deps, token } = await claim(made);
    expect((await updateRefreshRun(deps, HOME, token, { kind: 'done' })).ok).toBe(true);
    expect((await statusOf(made)).warnings).toEqual([]);
  });

  it('warns about a broken record without changing the exit code or the table', async () => {
    const made = await make();
    const record = await schedule(made.deps);
    made.deps.seed(join(HOME, refreshRunPath), JSON.stringify(record).slice(0, -2));
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME], made.deps, sink)).toBe(0);
    expect(sink.out.join('')).toContain('No workers yet.');
    expect(sink.errors).toEqual([expect.stringMatching(/^warning: .*refresh run record.*not valid JSON[^\n]*\n$/)]);
    expect(sink.errors.join('')).not.toContain(record.token);
  });
});

describe('status: the open sessions of the last recovery', () => {
  const STARTED = '2001-01-02T00:00:00.000Z';
  const LAUNCHED = '2001-01-02T00:00:01.000Z';
  const NOT_YET = '2999-01-01T00:00:00.000Z';
  const RUNNER = 7001;
  const RUNNER_START = Date.parse('2001-01-02T00:00:00Z');
  const RECORD = LAYOUT.recoveryRunFile;
  const COORDINATOR_SESSION = sessionOf(90);
  const START_AGAIN = 'not back. Run "factory start" to try again.';

  const row = (id: string, change: Partial<RecoveryRow> = {}): RecoveryRow => ({
    role: 'worker', id, session_id: sessionOf(1), unused_id: null, before: 'busy', event_at: '2001-01-01T00:00:00.000Z',
    finished_at: null, lost: { command: 0, monitor: 0, agent: 0, wakeup: 0, other: 0 }, line: 'none', launched_at: LAUNCHED,
    result: 'not-back', ...change,
  });
  const coordinator = (change: Partial<RecoveryRow> = {}): RecoveryRow => row(NODE, { role: 'coordinator', ...change });

  const seedRecord = (made: Made, rows: readonly RecoveryRow[], change: Partial<RecoveryRecord> = {}): void => {
    made.deps.seed(RECORD, JSON.stringify({
      schema: schemaIds.recoveryRun, command: 'start', started_at_ms: Date.parse(STARTED), state: 'done',
      runner: { pid: RUNNER, start_ms: RUNNER_START }, rows, ...change,
    }));
  };

  /** alpha has no pane, beta waits in `%8`. Each has a line with the `SessionStart` of its session. */
  const two = async (setup: Setup = {}): Promise<Made> =>
    make({
      workers: [{ id: 'alpha', line: {} }, { id: 'beta', line: { event: 'SessionStart' } }],
      panes: [pane('beta', { id: '%8' })],
      ...setup,
    });

  const seeded = async (rows: readonly RecoveryRow[] = [row('alpha'), row('beta', { result: 'waits' })]): Promise<Made> => {
    const made = await two();
    seedRecord(made, rows);
    return made;
  };

  const warningsOf = async (made: Made): Promise<readonly string[]> => (await statusOf(made)).warnings ?? [];

  const eventOf = async (made: Made, session: string, marker: string, event: HookEvent = 'UserPromptSubmit'): Promise<void> => {
    const written = await writeLastSeen(made.deps, HOME, session, { kind: 'event', event }, marker);
    expect(written.ok).toBe(true);
  };

  it('gives one warning with the count and one for each open row, and keeps the table and the JSON', async () => {
    const made = await two();
    const before = await statusOf(made);
    seedRecord(made, [row('alpha'), row('beta', { result: 'waits' })]);

    const output = await statusOf(made);

    expect(output.warnings).toEqual([
      'The last start has 2 open sessions.',
      `alpha: ${START_AGAIN}`,
      'beta: waits at a question in %8. Answer it there.',
    ]);
    expect(output.json).toEqual(before.json);
    expect(output.lines).toEqual(before.lines);
    expect(output.failed).toBe(false);
    expect(output.exitCode).toBeUndefined();
  });

  it('drops a row after a later event of its session', async () => {
    const made = await seeded();
    await eventOf(made, sessionOf(2), 'beta');
    expect(await warningsOf(made)).toEqual(['The last start has 1 open session.', `alpha: ${START_AGAIN}`]);
  });

  it('drops a row after a stop mark, also a damaged one', async () => {
    const made = await seeded();
    expect((await writeStopMark(made.deps, HOME, 'alpha')).ok).toBe(true);
    expect(await warningsOf(made)).toEqual(['The last start has 1 open session.', 'beta: waits at a question in %8. Answer it there.']);

    made.deps.seed(workerPathsOf(HOME, 'beta').stoppedFile, 'not a mark');
    expect(await warningsOf(made)).toEqual([]);
  });

  it('drops a row after the dismiss of its worker', async () => {
    const made = await seeded();
    expect((await removeWorkerRecord(made.deps, HOME, 'alpha')).ok).toBe(true);
    expect(await warningsOf(made)).toEqual(['The last start has 1 open session.', 'beta: waits at a question in %8. Answer it there.']);
  });

  it('keeps a row open after an event before its launch, and after an event of another session or owner', async () => {
    const made = await two({ panes: [pane('alpha', { id: '%7' }), pane('beta', { id: '%8' })] });
    seedRecord(made, [row('alpha', { launched_at: NOT_YET }), row('beta', { result: 'waits' })]);
    await eventOf(made, sessionOf(1), 'alpha');
    await eventOf(made, sessionOf(50), 'beta');
    await eventOf(made, COORDINATOR_SESSION, NODE);

    expect(await warningsOf(made)).toEqual([
      'The last start has 2 open sessions.',
      'alpha: not confirmed, but its pane %7 runs. Look at it there.',
      'beta: waits at a question in %8. Answer it there.',
    ]);
  });

  it('does not show a pending row whose pane is from before the run of a reboot', async () => {
    const made = await two();
    seedRecord(made, [row('beta', { result: 'pending', launched_at: null })], { command: 'reboot' });
    expect(await warningsOf(made)).toEqual([]);
  });

  it('adds nothing with no record, with no open row and after a normal start', async () => {
    const made = await two();
    expect(await warningsOf(made)).toEqual([]);

    seedRecord(made, []);
    expect(await warningsOf(made)).toEqual([]);

    seedRecord(made, [
      coordinator({ result: 'new', session_id: null, before: 'unknown', event_at: null }),
      row('alpha', { result: 'stopped' }),
      row('beta', { result: 'back' }),
    ]);
    // The new conversation of the coordinator wrote its start.
    expect((await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION)).ok).toBe(true);
    await eventOf(made, COORDINATOR_SESSION, NODE, 'SessionStart');
    expect(await warningsOf(made)).toEqual([]);
  });

  it('keeps a session that was back and lost its pane open until it worked', async () => {
    const made = await seeded([row('alpha', { result: 'back' })]);
    expect(await warningsOf(made)).toEqual([
      'The last start has 1 open session.',
      'alpha: not back. Start it with "factory worker resume alpha".',
    ]);

    await eventOf(made, sessionOf(1), 'alpha', 'Stop');
    expect(await warningsOf(made)).toEqual([]);
  });

  it.each([
    ['still works', 0, [
      'The last start is still at work. It has 2 open sessions.',
      'alpha: not started yet.',
      'beta: started in %8, not confirmed yet.',
    ]],
    ['cannot be checked', null, [
      'The last start has 2 open sessions. factory cannot check if that recovery still runs.',
      'alpha: not back. Start it with "factory worker resume alpha".',
      'beta: not confirmed, but its pane %8 runs. Look at it there.',
    ]],
    ['is gone, because its pid has another process', 60_000, [
      'The last start has 2 open sessions.',
      `alpha: ${START_AGAIN}`,
      'beta: not confirmed, but its pane %8 runs. Look at it there.',
    ]],
  ] as const)('tells a run that %s', async (_name, later, warnings) => {
    // `ps` gives the runner its recorded start plus `later`, or no start at all.
    const startOfRunner = later === null ? undefined : RUNNER_START + later;
    const made = await two({ startOf: (pid) => (pid === RUNNER ? startOfRunner : LONG_AGO) });
    // The event of beta is older than its launch, so beta stays open with a pane.
    seedRecord(made, [
      row('alpha', { result: 'pending', launched_at: null }),
      row('beta', { result: 'pending', launched_at: NOT_YET }),
    ], { state: 'running' });
    expect(await warningsOf(made)).toEqual(warnings);
  });

  it('keeps a failed launch with a sent line open while its pane shows only the start of the session', async () => {
    const made = await two();
    seedRecord(made, [row('beta', { line: 'sent', session_id: sessionOf(2) })]);
    const start = { kind: 'event', event: 'SessionStart', startSource: 'resume' } as const;
    expect((await writeLastSeen(made.deps, HOME, sessionOf(2), start, 'beta')).ok).toBe(true);

    expect(await warningsOf(made)).toEqual([
      'The last start has 1 open session.',
      'beta: no event shows that the line to continue arrived. Look at %8.',
    ]);
  });

  describe('a question that a person answered', () => {
    /** An empty input box as a capture with no colour codes gives it. */
    const INPUT_BOX = boxedScreen('❯\u00a0');
    const WAITS = 'beta: waits at a question in %8. Answer it there.';
    const ONE = 'The last start has 1 open session.';

    /** beta waits in the record, its pane shows `screen`, and its session wrote only `SessionStart` since its launch. */
    const answered = async (
      screen: string, change: Partial<RecoveryRow> = {}, tmux: Partial<TmuxFixture> = {},
    ): Promise<Made> => {
      const made = await two({ panes: [pane('beta', { id: '%8', screen })], tmux });
      seedRecord(made, [row('beta', { result: 'waits', session_id: sessionOf(2), ...change })]);
      const start = { kind: 'event', event: 'SessionStart', startSource: 'resume' } as const;
      expect((await writeLastSeen(made.deps, HOME, sessionOf(2), start, 'beta')).ok).toBe(true);
      return made;
    };

    it('has no open row for a worker whose pane shows the input box, and types nothing', async () => {
      const made = await answered(INPUT_BOX);
      expect(await warningsOf(made)).toEqual([]);
      expect(made.tmux.typed()).toEqual([]);
    });

    it('says that a line with no proof is not confirmed, and does not close the row', async () => {
      const made = await answered(INPUT_BOX, { line: 'sent' });
      expect(await warningsOf(made)).toEqual([ONE, 'beta: no event shows that the line to continue arrived. Look at %8.']);
    });

    it.each<[string, string, Partial<TmuxFixture>]>([
      ['still shows a permission dialog', recordedScreen('permission'), {}],
      ['still shows the folder question', recordedScreen('trust'), {}],
      ['shows no input box', '', {}],
      ['cannot be read', INPUT_BOX, { failing: 'capture-pane' }],
    ])('keeps the question while the pane %s', async (_name, screen, tmux) => {
      expect(await warningsOf(await answered(screen, {}, tmux))).toEqual([ONE, WAITS]);
    });

    it('keeps the question of a session that wrote no start since its launch', async () => {
      const made = await answered(INPUT_BOX, { launched_at: NOT_YET });
      expect(await warningsOf(made)).toEqual([ONE, WAITS]);
    });

    it('keeps the question after a Notification, which says that a dialog waits', async () => {
      const made = await answered(INPUT_BOX);
      await eventOf(made, sessionOf(2), 'beta', 'Notification');
      expect(await warningsOf(made)).toEqual([ONE, WAITS]);
    });

    const coordinatorWith = async (screen: string, change: Partial<RecoveryRow>, tmux: Partial<TmuxFixture> = {}): Promise<Made> => {
      const made = await make({ tmux: { coordinatorScreen: screen, ...tmux } });
      seedRecord(made, [coordinator({ result: 'waits', ...change })]);
      expect((await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION)).ok).toBe(true);
      await eventOf(made, COORDINATOR_SESSION, NODE, 'SessionStart');
      return made;
    };

    it.each<[string, Partial<RecoveryRow>]>([
      ['that resumed', { session_id: COORDINATOR_SESSION }],
      ['with a new conversation', { session_id: null, before: 'unknown', event_at: null }],
    ])('has no open row for a coordinator %s whose pane shows the input box', async (_name, change) => {
      expect(await warningsOf(await coordinatorWith(INPUT_BOX, change))).toEqual([]);
    });

    it.each<[string, string, Partial<TmuxFixture>]>([
      ['still shows a dialog', recordedScreen('permission'), {}],
      ['cannot be read', INPUT_BOX, { failing: 'capture-pane' }],
    ])('keeps the question of the coordinator while its pane %s', async (_name, screen, tmux) => {
      const made = await coordinatorWith(screen, { session_id: COORDINATOR_SESSION }, tmux);
      expect(await warningsOf(made)).toEqual([
        ONE,
        expect.stringMatching(/^The coordinator: waits at a question in %\d+\. Answer it there\.$/),
      ]);
    });
  });

  describe('after a shutdown', () => {
    const threeWorkers = { workers: [{ id: 'alpha', line: {} }, { id: 'beta', line: {} }, { id: 'gamma', line: {} }] };

    const shutDown = async (rows: readonly RecoveryRow[]): Promise<Made> => {
      const made = await make(threeWorkers);
      seedRecord(made, rows);
      const sink = captureSink();
      expect(await runCli(['shutdown', '--home', HOME], made.deps, sink), sink.errors.join('')).toBe(0);
      expect(made.tmux.sessions().has(NODE)).toBe(false);
      return made;
    };

    it('names no session that came back and did no work since', async () => {
      const made = await shutDown([
        coordinator({ result: 'back' }),
        row('alpha', { result: 'back', line: 'sent' }),
        row('beta', { result: 'new', session_id: null }),
      ]);
      expect(await warningsOf(made)).toEqual([]);
    });

    it('still names each session that did not come back', async () => {
      const made = await shutDown([
        coordinator({ result: 'pending', launched_at: null }),
        row('alpha', { result: 'not-back' }),
        row('beta', { result: 'waits' }),
        row('gamma', { result: 'no-id', session_id: null }),
      ]);
      expect(await warningsOf(made)).toEqual([
        'The last start has 4 open sessions.',
        `The coordinator: ${START_AGAIN}`,
        `alpha: ${START_AGAIN}`,
        `beta: ${START_AGAIN}`,
        'gamma: has no usable conversation id. Run "factory start", then run "factory worker resume gamma".',
      ]);
    });
  });

  describe('the coordinator', () => {
    const REMEDY = `Remove the session with "tmux kill-session -t =${NODE}". Then run "factory start --home ${HOME}" again.`;

    const withRow = async (change: Partial<RecoveryRow>, setup: Setup = {}): Promise<Made> => {
      const made = await make(setup);
      seedRecord(made, [coordinator(change)]);
      return made;
    };

    it('names the remedy for a coordinator that has ended', async () => {
      const made = await withRow({}, { tmux: { endedCoordinators: [NODE] } });
      expect(await warningsOf(made)).toEqual(['The last start has 1 open session.', `The coordinator: has ended. ${REMEDY}`]);
    });

    it('names start when no session runs', async () => {
      const made = await withRow({}, { tmux: { sessions: {} } });
      expect(await warningsOf(made)).toEqual(['The last start has 1 open session.', `The coordinator: ${START_AGAIN}`]);
    });

    it('says that it cannot check the coordinator when tmux gives no answer, and still names the workers', async () => {
      const made = await two();
      seedRecord(made, [coordinator(), row('alpha')]);
      const { run } = made.deps;
      const deps: FakeDeps = {
        ...made.deps,
        run: async (command, args, options) =>
          command === 'tmux' && args.includes('display-message') ? failure('no answer') : run(command, args, options),
      };

      expect(await warningsOf({ ...made, deps })).toEqual([
        expect.stringMatching(/^cannot check the coordinator of the last start: /),
        'The last start has 1 open session.',
        `alpha: ${START_AGAIN}`,
      ]);
    });

    it('names the pane of a coordinator that waits', async () => {
      const made = await withRow({ result: 'waits' });
      expect(await warningsOf(made)).toEqual([
        'The last start has 1 open session.',
        expect.stringMatching(/^The coordinator: waits at a question in %\d+\. Answer it there\.$/),
      ]);
    });

    it('looks at the own line of a coordinator that is back', async () => {
      const made = await withRow({ result: 'back', line: 'sent', session_id: COORDINATOR_SESSION });
      expect((await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION)).ok).toBe(true);
      await eventOf(made, COORDINATOR_SESSION, NODE, 'SessionStart');
      expect(await warningsOf(made)).toEqual([
        'The last start has 1 open session.',
        expect.stringMatching(/^The coordinator: no event shows that the line to continue arrived\. Look at %\d+\.$/),
      ]);

      await eventOf(made, COORDINATOR_SESSION, NODE);
      expect(await warningsOf(made)).toEqual([]);
    });
  });

  it('gives one warning for a damaged record, and keeps the exit code and the JSON keys', async () => {
    const made = await two();
    const keys = Object.keys(jsonOf(await statusOf(made)));
    made.deps.seed(RECORD, '{"schema":"SECRET-TEXT"');
    const sink = captureSink();

    expect(await runCli(['status', '--home', HOME], made.deps, sink)).toBe(0);

    expect(sink.errors).toEqual(['warning: cannot show the recovery record: the text is not valid JSON\n']);
    expect(sink.errors.join('')).not.toContain('SECRET-TEXT');
    expect(Object.keys(jsonOf(await statusOf(made)))).toEqual(keys);
  });

  it('does not change the record', async () => {
    const made = await seeded();
    const before = made.deps.files.get(RECORD);
    const filesBefore = new Set(made.deps.files.keys());

    expect(await warningsOf(made)).toHaveLength(3);

    expect(made.deps.files.get(RECORD)).toBe(before);
    expect([...made.deps.files.keys()].filter((file) => !filesBefore.has(file))).toEqual([LAYOUT.reportFile]);
  });
});

describe('status: it changes only the report file', () => {
  const alpha: Setup = { workers: [{ id: 'alpha', line: { event: 'Stop', percent: 33 } }], panes: [pane('alpha', { id: '%7' })] };

  it('writes the report file and no other file and no other folder', async () => {
    const made = await make(alpha);
    const filesBefore = new Map(made.deps.files);
    const foldersBefore = new Set(made.deps.dirs);
    await statusOf(made, portOf({ alpha: NONE }).port);
    const changed = [...made.deps.files].filter(([path, text]) => filesBefore.get(path) !== text).map(([path]) => path);
    expect(changed).toEqual([LAYOUT.reportFile]);
    expect([...made.deps.dirs].filter((path) => !foldersBefore.has(path))).toEqual([LAYOUT.outboxDir]);
    expect(made.deps.modes.get(LAYOUT.reportFile)).toBe(0o600);
    expect(made.deps.modes.get(LAYOUT.outboxDir)).toBe(0o700);
  });

  it('writes no file and no folder when the node has no state folder', async () => {
    const made = await make({ noState: true });
    const before = snapshot(made.deps);
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME], made.deps, sink), sink.errors.join('')).toBe(0);
    expect(snapshot(made.deps)).toBe(before);
  });

  it('gives a warning line and the same exit code and output, when the file cannot be written', async () => {
    const made = await make(alpha);
    made.deps.seed(LAYOUT.outboxDir, 'a file where the folder should be');
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME], made.deps, sink)).toBe(0);
    expect(sink.out.join('')).toMatch(/alpha\s+web\s+at prompt\s+unknown\s+no/);
    const warnings = sink.errors.join('').split('\n').filter((line) => line !== '');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^warning: the report file was not written: /);
    expect(made.deps.files.get(LAYOUT.outboxDir)).toBe('a file where the folder should be');
  });

  it('gives a warning line, writes no file and keeps its exit code, when the board cannot be read', async () => {
    const made = await make(alpha);
    made.deps.files.delete(BOARD_PATH);
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME], made.deps, sink)).toBe(0);
    expect(sink.out.join('')).toMatch(/alpha\s+web\s+at prompt/);
    expect(sink.errors.join('')).toMatch(/^warning: the report file was not written: .*board\.json/m);
    expect(made.deps.files.has(LAYOUT.reportFile)).toBe(false);
  });
});

describe('status: the command line', () => {
  it('is in the help, with its summary', async () => {
    const sink = captureSink();
    expect(await runCli(['--help'], (await make()).deps, sink)).toBe(0);
    expect(sink.out.join('')).toMatch(/^ {2}status {4}\S/m);
  });

  it('takes no argument', async () => {
    const sink = captureSink();
    expect(await runCli(['status', 'alpha', '--home', HOME], (await make()).deps, sink)).toBe(2);
  });

  it('prints the JSON through runCli with the flag --json, and the work item as unknown', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop', percent: 30 } }], panes: [pane('alpha', { id: '%7' })] });
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME, '--json'], made.deps, sink)).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({
      schema: schemaIds.status,
      workers: [{ id: 'alpha', pane: '%7', state: 'at prompt', workItem: { state: 'unknown' }, idle: false }],
    });
  });

  it('prints the table through runCli', async () => {
    const made = await make({ workers: [{ id: 'alpha', line: { event: 'Stop' } }], panes: [pane('alpha')] });
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME], made.deps, sink)).toBe(0);
    expect(sink.out.join('')).toMatch(/ID\s+PROJECT\s+STATE\s+WORK ITEM\s+IDLE/);
    expect(sink.out.join('')).toMatch(/alpha\s+web\s+at prompt\s+unknown\s+no/);
  });
});

describe('status: the folder', () => {
  const PROJECT = '/w/web';
  const TREE = '/elsewhere/web-fix';

  const fromTree = async (commonDir: string): Promise<Made> => {
    const made = await make({
      cwd: TREE,
      projects: [PROJECT],
      git: { repos: { [TREE]: { commonDir } } },
      workers: [{ id: 'alpha', line: { event: 'Stop' } }],
      panes: [pane('alpha')],
    });
    return made;
  };

  it('finds the factory from a separate git work tree of a listed project, and exits 0', async () => {
    const made = await fromTree(`${PROJECT}/.git`);
    const sink = captureSink();
    expect(await runCli(['status', '--json'], made.deps, sink)).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({ schema: schemaIds.status, home: HOME, workers: [{ id: 'alpha' }] });
  });

  it('exits 2 with the hint from a git work tree of no listed project', async () => {
    const made = await fromTree('/w/other/.git');
    const sink = captureSink();
    expect(await runCli(['status'], made.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('factory init');
    expect(sink.out.join('')).toBe('');
  });
});

describe('status: the work items come from the board', () => {
  const BOARD_FILE = join(layoutOf(HOME).stateDir, files.board);
  const STAGE_TIME = '2030-01-01T09:30:00.000Z';
  const WORKERS = [
    { id: 'alpha', line: { event: 'Stop', percent: 5 } },
    { id: 'beta', line: { event: 'Stop', percent: 6 } },
    { id: 'gamma', line: { event: 'Stop', percent: 7 } },
  ] as const;
  const BOARD = boardText([
    itemRecord('B-1', { status: 'doing', lane: 'alpha' }),
    itemRecord('B-2', { status: 'done', lane: 'gamma' }),
  ]);

  /** A factory with the three workers, a long quiet time, and the board file `text` (none: no board file). */
  const withBoard = async (text: string | undefined, config: FactoryConfig = sampleConfigWithBoard()): Promise<Made> => {
    const made = await make({ workers: WORKERS, panes: WORKERS.map((worker) => pane(worker.id)), config });
    if (text === undefined) made.deps.files.delete(BOARD_FILE);
    else made.deps.seed(BOARD_FILE, text);
    made.deps.advance(24 * 60 * MINUTE);
    return made;
  };

  it('shows the item in progress of a worker, and idle yes for each worker at its prompt with an old event', async () => {
    const made = await withBoard(BOARD);
    const output = await statusOf(made, boardWorkItems(recipes));
    expect(rowsOf(output)).toMatchObject([
      { id: 'alpha', workItem: 'B-1', idle: 'yes' },
      { id: 'beta', workItem: 'none', idle: 'yes' },
      { id: 'gamma', workItem: 'none', idle: 'yes' },
    ]);
    expect(jsonOf(output).workers.map((worker) => worker.workItem)).toEqual([
      knownItem('B-1'),
      NONE,
      knownItem(null, { closed: ['B-2'] }),
    ]);
    expect(output.warnings).toEqual([]);
  });

  it('gives the display data of the open item in the flat keys of the row, and the evidence alone in the work item', async () => {
    const made = await withBoard(boardText([itemRecord('B-1', { status: 'doing', lane: 'alpha', stage: 'build', stage_at: STAGE_TIME })]));
    const [alpha, beta] = jsonOf(await statusOf(made, boardWorkItems(recipes))).workers;
    expect(alpha).toMatchObject({
      itemId: 'B-1',
      itemTitle: 'Item B-1',
      itemStatus: 'doing',
      stage: 'build',
      stageAt: STAGE_TIME,
      parkedCount: 0,
      workItem: knownItem('B-1'),
    });
    expect(beta).toMatchObject({ itemId: null, itemTitle: null, itemStatus: null, stage: null, stageAt: null, parkedCount: 0 });
  });

  it('prints the title of the open item once, as one clean line, and no raw stored title anywhere in the JSON', async () => {
    const escape = String.fromCodePoint(0x1b);
    const title = `Ship${escape} the\nfirst\tpart`;
    const made = await withBoard(boardText([itemRecord('B-1', { status: 'doing', lane: 'alpha', title })]));
    const output = await statusOf(made, boardWorkItems(recipes));
    const text = renderJson(output.json);
    expect(jsonOf(output).workers[0]?.itemTitle).toBe('Ship the first part');
    expect(text).not.toContain('u001b');
    expect(text).not.toContain('\\n');
    expect(text.split('first').length - 1).toBe(1);
  });

  it('gives one row of the same keys and values in status and in worker list for one seed', async () => {
    const board = boardText([itemRecord('B-1', { status: 'doing', lane: 'alpha', stage: 'build', stage_at: STAGE_TIME })]);
    const made = await withBoard(board);
    const listed = await runWorkerList(made.deps, { home: HOME }, recipes, boardWorkItems(recipes));
    if (!listed.ok) throw new Error(listed.error.message);
    const fromStatus = jsonOf(await statusOf(made, boardWorkItems(recipes))).workers;
    const fromList = (listed.value.json as unknown as { readonly workers: readonly JsonWorker[] }).workers;
    const rowOf = (worker: JsonWorker): Record<string, unknown> =>
      Object.fromEntries(Object.values(workerRowKeys).map((key) => [key, worker[key]]));
    expect(fromList.map(rowOf)).toEqual(fromStatus.map(rowOf));
    expect(rowOf(fromStatus[0] as JsonWorker)).toEqual({
      itemId: 'B-1',
      itemTitle: 'Item B-1',
      itemStatus: 'doing',
      stage: 'build',
      stageAt: STAGE_TIME,
      parkedCount: 0,
      paneLive: true,
      sessionState: 'at prompt',
      activityAt: expect.any(String),
      stalled: false,
      hold: 'none',
    });
  });

  it('gives the board to the command line: status through runCli shows the item in progress', async () => {
    const made = await withBoard(BOARD);
    const sink = captureSink();
    expect(await runCli(['status', '--home', HOME, '--json'], made.deps, sink)).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({
      workers: [
        { id: 'alpha', workItem: knownItem('B-1'), itemId: 'B-1', itemTitle: 'Item B-1', idle: true },
        { id: 'beta', workItem: NONE, idle: true },
        { id: 'gamma', workItem: knownItem(null, { closed: ['B-2'] }), idle: true },
      ],
    });
  });

  it('shows every worker as unknown, with the idle state of its session, when the setup has no board block', async () => {
    const made = await withBoard(BOARD, sampleConfig());
    const output = await statusOf(made, boardWorkItems(recipes));
    expect(rowsOf(output).map((row) => [row.workItem, row.idle])).toEqual([
      ['unknown', 'yes'],
      ['unknown', 'yes'],
      ['unknown', 'yes'],
    ]);
    expect(output.warnings).toEqual([]);
  });

  it.each([
    ['a board file that is not there', undefined],
    ['a board file that is not JSON', 'not json'],
  ])('shows every worker as unknown, with the idle state of its session and a warning, for %s', async (_name, text) => {
    const made = await withBoard(text);
    const output = await statusOf(made, boardWorkItems(recipes));
    expect(rowsOf(output).map((row) => [row.workItem, row.idle])).toEqual([
      ['unknown', 'yes'],
      ['unknown', 'yes'],
      ['unknown', 'yes'],
    ]);
    // The first warning is the one of the work items. The second one says that the report file is not written, for the same fault.
    expect(output.warnings).toHaveLength(2);
    expect(output.warnings[0]).toContain(files.board);
    expect(output.warnings[1]).toMatch(/^the report file was not written: .*board\.json/);
  });

  it('reads the board file once for the work items and once for the report, and changes no file but the report file', async () => {
    const made = await withBoard(BOARD);
    const filesBefore = new Map(made.deps.files);
    const counted = countReadsOf(made.deps, BOARD_FILE);
    const result = await runStatus(counted.deps, options(), recipes, boardWorkItems(recipes));
    expect(result.ok).toBe(true);
    expect(counted.count()).toBe(2);
    expect([...made.deps.files].filter(([path, text]) => filesBefore.get(path) !== text).map(([path]) => path)).toEqual([LAYOUT.reportFile]);
  });
});

describe('status: the text of a work item prints clean', () => {
  const ESCAPE = String.fromCodePoint(0x1b);
  const LONG = `B-${'x'.repeat(300)}`;
  const WORKERS = [
    { id: 'alpha', line: { event: 'Stop', percent: 5 } },
    { id: 'beta', line: { event: 'Stop', percent: 6 } },
  ] as const;
  const dirty = { alpha: busyWith(`B-1${ESCAPE}\n9`), beta: busyWith(LONG) };
  const fleet = (): Promise<Made> => make({ workers: WORKERS, panes: WORKERS.map((worker) => pane(worker.id)) });

  it('prints a work item with a line break and a control character as one clean cell', async () => {
    const output = await statusOf(await fleet(), portOf(dirty).port);
    const text = plainText(output);
    expect(text).not.toContain(ESCAPE);
    expect(output.lines.every((line) => !/[\n\r\t]/.test(line.text))).toBe(true);
    expect(rowsOf(output).map((row) => row.workItem)).toEqual(['B-1 9', LONG.slice(0, 120)]);
  });

  it('keeps each string value of the JSON as it is', async () => {
    const output = await statusOf(await fleet(), portOf(dirty).port);
    const text = renderJson(output.json);
    expect(text).not.toContain(ESCAPE);
    expect(text).toContain('B-1\\u001b\\n9');
    expect(JSON.parse(text).workers.map((worker: JsonWorker) => worker.workItem)).toEqual([dirty.alpha, dirty.beta]);
  });
});
