import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, type CliResult } from '../../src/cli/errors.js';
import { endListLines, listedJson, readEndList, type EndListRequest } from '../../src/commands/end-list.js';
import type { Deps, RunOptions, RunOutput } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import type { HookEvent } from '../../src/names.js';
import { workerPathsOf } from '../../src/state/layout.js';
import { countBackground, writeBackground } from '../../src/workers/background.js';
import { writeCoordinatorSession, writeLastSeen } from '../../src/workers/last-seen.js';
import { readPanes } from '../../src/workers/panes.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { exited, type FakeDeps, type RunCall } from '../helpers/fake-deps.js';
import { boxedScreen, draftScreen, promptLine } from '../helpers/screens.js';
import { HOME, makeSlot, NODE, workerPane, type SlotSetup } from '../helpers/slot-fixture.js';
import type { PaneFixture } from '../helpers/tmux-fake.js';

const SESSION: Readonly<Record<string, string>> = {
  alpha: '0b9f3c1e-5d2a-4e7b-9c10-a1b2c3d4e5f6',
  beta: 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd',
  [NODE]: '0b6c1f9e-2d3a-4b5c-8d7e-9f0a1b2c3d4e',
};
const COPY = (id: string): string => `${HOME}/work-copies/web/${id}`;
const EMPTY_BOX = boxedScreen(promptLine(''));

/** What Git answers for one work copy. A missing answer is a failed read. */
interface CopyAnswers {
  readonly branch?: string | null;
  readonly status?: string;
  readonly unpushed?: string;
}

/** The words of a Git call after the folder and the settings. */
const wordsOf = (args: readonly string[]): string =>
  args.slice(2).filter((word, index, all) => word !== '-c' && all[index - 1] !== '-c').join(' ');

const gitAnswer = (copies: Readonly<Record<string, CopyAnswers>>) => (call: RunCall): CliResult<RunOutput> => {
  const found = copies[call.args[1] ?? ''];
  const words = wordsOf(call.args);
  if (words === 'rev-parse --is-inside-work-tree --show-prefix') {
    return found === undefined ? exited(128, '', 'fatal: not a git repository\n') : exited(0, 'true\n\n');
  }
  if (words === 'symbolic-ref --quiet HEAD' && found?.branch !== undefined) {
    return found.branch === null ? exited(1) : exited(0, `refs/heads/${found.branch}\n`);
  }
  if (words === '--no-optional-locks status --porcelain -z --untracked-files=all' && found?.status !== undefined) {
    return exited(0, found.status);
  }
  if (words === 'ls-files -v --stage -z') return exited(0);
  if (words === 'rev-list --count HEAD --not --remotes' && found?.unpushed !== undefined) return exited(0, `${found.unpushed}\n`);
  return exited(128, '', 'fatal: failed\n');
};

interface Setup extends Pick<SlotSetup, 'tmux'> {
  readonly workers?: readonly string[];
  readonly panes?: readonly PaneFixture[];
  readonly copies?: Readonly<Record<string, CopyAnswers>>;
  /** The last event of each session, by owner. Default: none, so no line and no pointer. */
  readonly events?: Readonly<Record<string, HookEvent>>;
}

interface Made {
  readonly deps: FakeDeps;
  readonly request: EndListRequest;
  readonly calls: RunCall[];
}

const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
  if (!result.ok) throw new Error(result.error?.message ?? 'the seed failed');
};

const make = async (setup: Setup = {}): Promise<Made> => {
  const workers = setup.workers ?? ['alpha', 'beta'];
  const slot = await makeSlot({
    workers,
    panes: setup.panes ?? workers.map((id, index) => workerPane(id, { id: `%${10 + index}`, screen: EMPTY_BOX })),
    tmux: { coordinatorScreen: EMPTY_BOX, ...setup.tmux },
  });
  const calls: RunCall[] = [];
  const git = gitAnswer(setup.copies ?? {});
  const deps: FakeDeps = {
    ...slot.deps,
    run: (command, args, options) => {
      if (command !== 'git') return slot.deps.run(command, args, options);
      const call = { command, args, cwd: options?.cwd, ...options };
      calls.push(call);
      return Promise.resolve(git(call));
    },
  };
  for (const [owner, event] of Object.entries(setup.events ?? {})) {
    const session = SESSION[owner] ?? '';
    if (owner === NODE) must(await writeCoordinatorSession(deps, HOME, session));
    else deps.seed(workerPathsOf(HOME, owner).lastSessionFile, `${session}\n`);
    must(await writeLastSeen(deps, HOME, session, { kind: 'event', event }, owner));
  }
  const panes = await readPanes(deps, NODE, HOME);
  if (!panes.ok || panes.value === null) throw new Error('no panes');
  return { deps, request: { home: HOME, session: NODE, panes: panes.value }, calls };
};

const counts = async (
  made: Made, owner: string, tasks: readonly unknown[] | undefined, schedules: readonly unknown[] | undefined,
): Promise<void> => {
  const worker = owner === NODE ? null : owner;
  must(await writeBackground(made.deps, HOME, { marker: owner, worker }, SESSION[owner] ?? '', countBackground(tasks, schedules)));
};

const task = (type: string) => ({ type, status: 'running' });

/** The lines of the list, as a person reads them. */
const listed = async (made: Made): Promise<readonly string[]> =>
  endListLines(NODE, await readEndList(made.deps, made.request)).map(({ text }) => text);

/** The cells of the row of one session: two spaces or more part the cells. */
const cellsOf = async (made: Made, session: string): Promise<readonly string[]> => {
  const row = (await listed(made)).find((line) => line.startsWith(`${session} `));
  return row === undefined ? [] : row.split(/ {2,}/);
};

const CLEAN: CopyAnswers = { branch: 'worker/alpha', status: '', unpushed: '0' };

describe('the list of what ends with the session', () => {
  it('names the state, the branch, the changed files, the commits, the draft and the ended work of each session', async () => {
    const made = await make({
      panes: [workerPane('alpha', { id: '%10', screen: EMPTY_BOX }), workerPane('beta', { id: '%11', screen: draftScreen('a secret idea') })],
      copies: {
        [COPY('alpha')]: { branch: 'worker/alpha', status: ' M a.ts\0?? b.ts\0 M c.ts\0', unpushed: '2' },
        [COPY('beta')]: { branch: 'fix/login', status: '', unpushed: '0' },
      },
      events: { [NODE]: 'Stop', alpha: 'UserPromptSubmit', beta: 'Stop' },
    });
    await counts(made, NODE, [task('monitor')], []);
    await counts(made, 'alpha', [task('shell'), task('shell')], []);
    await counts(made, 'beta', [], []);

    expect(await listed(made)).toEqual([
      `This ends the session ${NODE}:`,
      'SESSION      STATE  BRANCH        CHANGED  NOT ON A REMOTE  DRAFT   ENDS',
      'coordinator  idle   -             -        -                -       1 monitor',
      'alpha        busy   worker/alpha  3 files  2 commits        -       2 background commands',
      'beta         idle   fix/login     0 files  0 commits        in %11  -',
      'A machine restart can empty the temp folders, for example /tmp. Move the files that you need.',
    ]);
  });

  it('never shows the text of a draft', async () => {
    const made = await make({ panes: [workerPane('alpha', { id: '%10', screen: draftScreen('a secret idea') })] });
    expect((await listed(made)).join('\n')).not.toContain('secret');
  });

  it.each<[string, CopyAnswers, readonly string[]]>([
    ['one file and one commit', { branch: 'worker/alpha', status: '?? a\0', unpushed: '1' }, ['worker/alpha', '1 file', '1 commit']],
    ['a head with no branch', { branch: null, status: '', unpushed: '0' }, ['no branch', '0 files', '0 commits']],
    ['a branch name with a control character', { branch: 'a\u0007b', status: '', unpushed: '0' }, ['a\\x07b', '0 files', '0 commits']],
    ['a failed read of the branch', { status: '', unpushed: '0' }, ['not known', '0 files', '0 commits']],
    ['a failed read of the files', { branch: 'main', unpushed: '0' }, ['main', 'not known', '0 commits']],
    ['a failed read of the commits', { branch: 'main', status: '' }, ['main', '0 files', 'not known']],
    ['a count that is no number', { branch: 'main', status: '', unpushed: 'many' }, ['main', '0 files', 'not known']],
  ])('shows the Git cells for %s', async (_name, answers, cells) => {
    const made = await make({ copies: { [COPY('alpha')]: answers } });
    expect((await cellsOf(made, 'alpha')).slice(2, 5)).toEqual(cells);
  });

  it('runs no Git read in a folder that is not the top of a work tree, and shows not known', async () => {
    const made = await make({ copies: {} });
    expect((await cellsOf(made, 'alpha')).slice(2, 5)).toEqual(['not known', 'not known', 'not known']);
    expect(made.calls.map(({ args }) => wordsOf(args))).toEqual(
      ['rev-parse --is-inside-work-tree --show-prefix', 'rev-parse --is-inside-work-tree --show-prefix'],
    );
  });

  it('shows not known, never a dash or 0, for a session with no line and no counts', async () => {
    const made = await make();
    expect(await cellsOf(made, 'alpha')).toEqual(['alpha', 'not known', 'not known', 'not known', 'not known', '-', 'not known']);
  });

  it.each<[string, readonly unknown[] | undefined, readonly unknown[] | undefined, string]>([
    ['each kind and 0', [], [], '-'],
    ['one of each kind', [task('shell'), task('monitor'), task('subagent'), task('other')], [{ recurring: false, loop: true }],
      '1 background command, 1 monitor, 1 agent, 1 timed wakeup, 1 other background task'],
    ['two of each kind', [task('shell'), task('shell'), task('monitor'), task('monitor'), task('subagent'), task('subagent'), task('x'), task('x')],
      [{ recurring: false, loop: true }, { recurring: false, loop: true }],
      '2 background commands, 2 monitors, 2 agents, 2 timed wakeups, 2 other background tasks'],
    ['no list of schedules', [task('monitor')], undefined, '1 monitor, the rest not known'],
    ['no list of schedules and no task', [], undefined, '0 background commands, 0 monitors, 0 agents, 0 other background tasks, the rest not known'],
    ['no list of tasks', undefined, [], '0 timed wakeups, the rest not known'],
    ['no list at all', undefined, undefined, 'not known'],
  ])('names the ended work for %s', async (_name, tasks, schedules, ends) => {
    const made = await make({ events: { alpha: 'Stop' } });
    await counts(made, 'alpha', tasks, schedules);
    expect((await cellsOf(made, 'alpha')).at(-1)).toBe(ends);
  });

  it('shows an ended program as ended, with no draft', async () => {
    const made = await make({ panes: [workerPane('alpha', { id: '%10', dead: true, screen: draftScreen('old') })], events: { alpha: 'Stop' } });
    const cells = await cellsOf(made, 'alpha');
    expect([cells[1], cells[5]]).toEqual(['ended', '-']);
  });

  it('shows not known for an input box that can not be read, and prints no warning', async () => {
    const made = await make({ panes: [workerPane('alpha', { id: '%10', screen: 'a screen with no input box' })] });
    expect((await cellsOf(made, 'alpha'))[5]).toBe('not known');
    expect(made.deps.warned).toEqual([]);
  });

  it('gives a folder worker no Git cells and runs no Git in the folder of the user', async () => {
    const made = await make({ workers: [], panes: [workerPane('gamma', { id: '%12', screen: EMPTY_BOX })] });
    must(await writeWorkerRecord(made.deps, HOME, { id: 'gamma', folder: '/owner/work' }));
    expect((await cellsOf(made, 'gamma')).slice(2, 5)).toEqual(['-', '-', '-']);
    expect(made.calls).toEqual([]);
  });

  it('shows not known for a coordinator pane that can not be read, and keeps the rows of the workers', async () => {
    const made = await make({ events: { [NODE]: 'Stop' } });
    const run = made.deps.run;
    const deps: Deps = { ...made.deps, run: (command, args, given) =>
      (command === 'tmux' && args[0] === 'display-message' ? Promise.resolve(failure('no answer')) : run(command, args, given)) };
    const rows = endListLines(NODE, await readEndList(deps, made.request)).map(({ text }) => text.split(/ {2,}/));
    expect(rows.find(([id]) => id === 'coordinator')?.slice(1, 6)).toEqual(['not known', '-', '-', '-', 'not known']);
    expect(rows.some(([id]) => id === 'alpha')).toBe(true);
  });

  it('keeps a row for a worker pane with no record', async () => {
    const made = await make({ workers: [], panes: [workerPane('alpha', { id: '%10', screen: EMPTY_BOX })] });
    expect((await cellsOf(made, 'alpha')).slice(2, 5)).toEqual(['not known', 'not known', 'not known']);
  });
});

describe('the rows of the list for a JSON document', () => {
  it('gives the whole row of the coordinator, of a worker with counts, with failed reads and in a folder', async () => {
    const made = await make({
      panes: [
        workerPane('alpha', { id: '%10', screen: EMPTY_BOX }),
        workerPane('beta', { id: '%11', screen: EMPTY_BOX }),
        workerPane('gamma', { id: '%12', screen: draftScreen('a secret idea') }),
      ],
      copies: {
        [COPY('alpha')]: { branch: 'worker/alpha', status: ' M a.ts\0?? b.ts\0 M c.ts\0', unpushed: '2' },
        [COPY('beta')]: {},
      },
      events: { [NODE]: 'Stop', alpha: 'UserPromptSubmit' },
    });
    must(await writeWorkerRecord(made.deps, HOME, { id: 'gamma', folder: '/owner/work' }));
    await counts(made, NODE, [task('monitor')], []);
    await counts(made, 'alpha', [task('shell'), task('shell')], []);
    const notKnown = { command: null, monitor: null, agent: null, wakeup: null, other: null };

    expect(listedJson(await readEndList(made.deps, made.request))).toEqual([
      {
        session: 'coordinator', pane: '%13', state: 'idle', draft: false,
        background: { command: 0, monitor: 1, agent: 0, wakeup: 0, other: 0 },
      },
      {
        session: 'alpha', pane: '%10', state: 'busy', branch: { name: 'worker/alpha' }, changedFiles: 3, unpushedCommits: 2,
        draft: false, background: { command: 2, monitor: 0, agent: 0, wakeup: 0, other: 0 },
      },
      {
        session: 'beta', pane: '%11', state: 'unknown', branch: null, changedFiles: null, unpushedCommits: null,
        draft: false, background: notKnown,
      },
      { session: 'gamma', pane: '%12', state: 'unknown', draft: true, background: notKnown },
    ]);
  });
});

describe('the Git reads of the list', () => {
  const copies = { [COPY('alpha')]: CLEAN, [COPY('beta')]: CLEAN };

  it('turns the file monitor off in each read of a work copy', async () => {
    const made = await make({ copies });
    await readEndList(made.deps, made.request);
    expect(made.calls.length).toBeGreaterThan(0);
    for (const { args } of made.calls) expect(args.join(' ')).toContain('-c core.fsmonitor=');
  });

  it('runs each read in a process group of its own, with the signal of the time limit', async () => {
    const made = await make({ copies });
    const options: (RunOptions | undefined)[] = [];
    const run = made.deps.run;
    await readEndList({ ...made.deps, run: (command, args, given) => {
      if (command === 'git') options.push(given);
      return run(command, args, given);
    } }, made.request);
    expect(options.length).toBe(made.calls.length);
    for (const given of options) {
      expect(given?.processGroup).toBe(true);
      expect(given?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(new Set(options.map((given) => given?.signal)).size).toBe(1);
  });

  it('reads at most four work copies at one time', async () => {
    const workers = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    const made = await make({ workers, copies: Object.fromEntries(workers.map((id) => [COPY(id), CLEAN])) });
    const open = new Set<string>();
    let most = 0;
    const run = made.deps.run;
    await readEndList({ ...made.deps, run: async (command, args, given) => {
      if (command !== 'git') return run(command, args, given);
      open.add(args[1] ?? '');
      most = Math.max(most, open.size);
      await new Promise((resolve) => setTimeout(resolve, 2));
      const result = await run(command, args, given);
      open.delete(args[1] ?? '');
      return result;
    } }, made.request);
    expect(most).toBe(4);
  });

  it('shows not known for each read that the time limit leaves open, and keeps the answers that came in time', async () => {
    const made = await make({ copies });
    const run = made.deps.run;
    const slow: Deps = { ...made.deps, run: (command, args, given) => {
      if (command !== 'git' || args[1] !== COPY('beta')) return run(command, args, given);
      return new Promise((resolve) => {
        const stopped = (): void => resolve(failure('cannot run git: SIGKILL'));
        if (given?.signal?.aborted === true) stopped();
        else given?.signal?.addEventListener('abort', stopped, { once: true });
      });
    } };
    const sessions = await readEndList(slow, { ...made.request, gitLimitMs: 100 });
    const rows = endListLines(NODE, sessions).map(({ text }) => text.split(/ {2,}/));
    expect(rows.find(([id]) => id === 'alpha')?.slice(2, 5)).toEqual(['worker/alpha', '0 files', '0 commits']);
    expect(rows.find(([id]) => id === 'beta')?.slice(2, 5)).toEqual(['not known', 'not known', 'not known']);
  });

  it('gives all the reads 20 seconds together', async () => {
    const made = await make({ copies });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await readEndList(made.deps, made.request);
    expect(timeout.mock.calls).toEqual([[20_000]]);
    timeout.mockRestore();
  });
});

describe.skipIf(process.platform === 'win32')('the time limit of the list with a real process', () => {
  const real = createNodeDeps();
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'end-list-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops the program that Git started too, so no child stays open', async () => {
    const pidFile = join(dir, 'pid');
    const script = join(dir, 'slow-git.sh');
    writeFileSync(script, `sleep 30 &\necho $! > '${pidFile}'\nwait\n`);
    const made = await make({ copies: {} });
    const run = made.deps.run;
    const started = Date.now();
    await readEndList({ ...made.deps, run: (command, args, given) =>
      (command === 'git' ? real.run('/bin/sh', [script], given) : run(command, args, given)) }, { ...made.request, gitLimitMs: 500 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(pid).toBeGreaterThan(1);
    // A stopped process can wait for a moment until the system collects it.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const alive = real.isRunning(pid);
      if (alive.ok && !alive.value) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(real.isRunning(pid)).toEqual(ok(false));
  });
});
