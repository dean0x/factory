import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { launchConfirm, roleText, schemaIds, tmuxNames, type HookEvent } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { splitWorkerPaneArgs } from '../../src/launch/tmux.js';
import { chooseProxy, newProxyAnswers, sessionProxyWish } from '../../src/workers/launch.js';
import { writeCoordinatorSession, writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { writeBackground } from '../../src/workers/background.js';
import {
  claimRecovery, coordinatorResumeOf, decideAgain, noPaneWarning, readSessionFacts, recoverWorkers, workersWithoutPane,
  type ClaimedRun, type RecoveryReport, type RecoveryRun, type SessionRead,
} from '../../src/workers/recovery.js';
import type { RecoveryRecord, RecoveryRow } from '../../src/workers/recovery-record.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { writeStopMark } from '../../src/workers/stop-mark.js';
import type { CheckedOpenRequest } from '../../src/core/deps.js';
import { CLAUDE_ENV, conversationFile, lastEventOf, seedConversations } from '../helpers/conversation.js';
import { createFakeDeps, type FakeDeps, type FetchHandler } from '../helpers/fake-deps.js';
import { FAULTY_SETUP_MESSAGE, seedFaultySetup, seedOwnHooks, seedSetupText, settingsFileOf, STATE_ENV } from '../helpers/role-delivery.js';
import { procStatPath, procStatText } from '../helpers/ps-fake.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { launchWordsOf } from '../helpers/worker-launch-words.js';
import { endsPane, startsSessions, withProgram, type Program } from '../helpers/worker-program.js';

const HOME = '/h/node';
const NODE = 'demo';
const COPIES = '/h/node/work-copies/web';
const IDS = ['alpha', 'beta', 'gamma'] as const;
const SESSION: Readonly<Record<string, string>> = {
  alpha: '0b9f3c1e-5d2a-4e7b-9c10-a1b2c3d4e5f6',
  beta: 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd',
  gamma: 'c5b3e4f6-3d4e-4f70-8b12-34567890bcde',
};
const COORDINATOR_SESSION = '0b6c1f9e-2d3a-4b5c-8d7e-9f0a1b2c3d4e';
const LOCAL_URL = 'http://127.0.0.1:8080/secret-path';
const OTHER_URL = 'http://127.0.0.1:9090';
const FOLDER_SETTINGS = (id: string): string => `${COPIES}/${id}/.claude/settings.local.json`;

const byResume: Readonly<Record<string, string>> = Object.fromEntries(IDS.map((id) => [SESSION[id], id]));

/** Every resume starts its session, except the resume of this session: its pane ends at once. */
const endsPaneFor =
  (session: string): Program =>
  async (wait) => {
    if (wait.resumeId === session) return endsPane(wait);
    return startsSessions(HOME, byResume)(wait);
  };

/** Every resume starts its session, except the resume of this session: its pane runs, and the session writes no line. */
const silentFor =
  (session: string): Program =>
  async (wait) => {
    if (wait.resumeId === session) return;
    return startsSessions(HOME, byResume)(wait);
  };

interface Setup {
  readonly tmux?: TmuxFixture;
  /** The workers that have a record. Default: alpha, beta and gamma. */
  readonly workers?: readonly string[];
  /** The text of the pointer of a worker. Null: no pointer. Default: the session of the worker. */
  readonly pointers?: Readonly<Record<string, string | null>>;
  /** The session marker of the line of a worker. Null: the line has none. Default: the id of the worker. */
  readonly markers?: Readonly<Record<string, string | null>>;
  /** The text of the settings file of the work copy of a worker. */
  readonly settings?: Readonly<Record<string, string>>;
  /** What the program of a new pane does. Default: each resume starts the session of its worker. */
  readonly program?: Program;
  /** The sessions whose conversation is not on disk. Default: each known session has one. */
  readonly unsaved?: readonly string[];
  readonly fetch?: FetchHandler;
  readonly links?: Record<string, string>;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  /** What happened, in order: `sleep` and `tmux <command>`. */
  readonly events: string[];
}

const answers: FetchHandler = () => ok({ status: 200 });
const silent: FetchHandler = () => failure('no answer');

/** The config with two proxies. The session uses no proxy unless the change says so. */
const configWith = (change: { session?: string; workers?: Record<string, { proxy: string }> } = {}): FactoryConfig => {
  const config = sampleConfig();
  return {
    ...config,
    core: {
      ...config.core,
      proxies: [
        { id: 'local', base_url: LOCAL_URL, health: '/health', on_fail: 'stop' },
        { id: 'other', base_url: OTHER_URL, health: '/up', on_fail: 'stop' },
      ],
      session: { ...config.core.session, proxy: change.session ?? 'none' },
      workers: change.workers ?? {},
    },
  };
};

const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
  if (!result.ok) throw new Error(result.error?.message ?? 'the seed failed');
};

/** The factory has the session `demo`, the records and the pointers of the setup, and no pane of a worker. */
const make = async (setup: Setup = {}): Promise<Made> => {
  const { handler, log } = tmuxHandler({ sessions: { demo: HOME }, ...setup.tmux });
  const events: string[] = [];
  const base = createFakeDeps({
    env: { PATH: '/bin', ...STATE_ENV, ...CLAUDE_ENV },
    run: (call) => {
      events.push(`tmux ${call.args[0]}`);
      return handler(call);
    },
    fetch: setup.fetch ?? answers,
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  const deps: FakeDeps = {
    ...base,
    sleep: async (ms) => {
      events.push('sleep');
      await base.sleep(ms);
    },
  };
  const lines = new Set<string>();
  for (const id of setup.workers ?? IDS) {
    must(await writeWorkerRecord(deps, HOME, { id, project: 'web', workCopy: `${COPIES}/${id}`, branch: `worker/${id}` }));
    deps.seedDir(`${COPIES}/${id}`);
    seedOwnHooks(deps, `${COPIES}/${id}`);
    const pointer = setup.pointers !== undefined && id in setup.pointers ? setup.pointers[id] : SESSION[id];
    if (pointer === null || pointer === undefined) continue;
    deps.seed(workerPathsOf(HOME, id).lastSessionFile, `${pointer}\n`);
    const marker = setup.markers !== undefined && id in setup.markers ? setup.markers[id] : id;
    // Two pointers can name one session: the first worker writes its line, and the line stays.
    if (pointer in byResume && !lines.has(pointer)) {
      lines.add(pointer);
      must(await writeLastSeen(deps, HOME, pointer, lastEventOf(setup.unsaved?.includes(pointer) !== true), marker === null ? undefined : marker));
    }
  }
  for (const [id, text] of Object.entries(setup.settings ?? {})) deps.seed(FOLDER_SETTINGS(id), text);
  seedConversations(deps, ...Object.values(SESSION).filter((id) => setup.unsaved?.includes(id) !== true));
  const program = setup.program ?? startsSessions(HOME, byResume);
  events.splice(0);
  deps.warned.splice(0);
  return { deps: withProgram(deps, log, program), tmux: log, events };
};

const recovered = async (
  made: Made,
  config: FactoryConfig = configWith(),
  proxyAnswers = newProxyAnswers(),
): Promise<RecoveryReport> => {
  const result = await recoverWorkers(made.deps, { home: HOME, config, proxyAnswers, run: null });
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value.report;
};

/** The panes that carry a worker mark, in the order of their making. */
const workerPanes = (made: Made) => made.tmux.panes().filter((pane) => pane.options[tmuxNames.optionWorker] !== undefined);

const workersOf = (made: Made): string[] => workerPanes(made).map((pane) => pane.options[tmuxNames.optionWorker] ?? '');

/** The session id that the program of a pane resumes, by worker. */
const resumesOf = (made: Made): Record<string, string | undefined> =>
  Object.fromEntries(
    workerPanes(made).map((pane) => {
      const at = pane.command.indexOf('--resume');
      return [pane.options[tmuxNames.optionWorker] ?? '', at < 0 ? undefined : pane.command[at + 1]];
    }),
  );

const splits = (made: Made): number => made.tmux.commands().filter((command) => command.startsWith('split-window')).length;

describe('the session that the coordinator resumes after a kill of the server', () => {
  const POINTER = layoutOf(HOME).coordinatorLastSessionFile;

  const bare = (): FakeDeps => createFakeDeps({ env: { PATH: '/bin', ...CLAUDE_ENV } });

  /** The pointer, the conversation and the last-seen line of the coordinator session, with the marker of the writer. */
  const seeded = async (marker: string | null = NODE, prompted = true): Promise<FakeDeps> => {
    const deps = bare();
    seedConversations(deps, COORDINATOR_SESSION);
    must(await writeCoordinatorSession(deps, HOME, COORDINATOR_SESSION));
    must(await writeLastSeen(deps, HOME, COORDINATOR_SESSION, lastEventOf(prompted), marker === null ? undefined : marker));
    return deps;
  };

  it('gives the id of the pointer when the line of that session belongs to the node', async () => {
    const deps = await seeded();
    expect(await coordinatorResumeOf(deps, HOME)).toEqual({ resumeId: COORDINATOR_SESSION, warning: null });
  });

  it('starts a new conversation, with one line that names the id, when the session never got a prompt', async () => {
    const deps = await seeded(NODE, false);
    deps.files.delete(conversationFile(COORDINATOR_SESSION));
    const choice = await coordinatorResumeOf(deps, HOME);
    expect(choice.resumeId).toBeNull();
    expect(choice.warning).toMatch(/^A new conversation starts for the coordinator: [^\n]*$/);
    expect(choice.warning).toContain(COORDINATOR_SESSION);
  });

  it('keeps the id of a session that finished a turn when its conversation is not found, and names the pointer file', async () => {
    const deps = await seeded();
    deps.files.delete(conversationFile(COORDINATOR_SESSION));
    const choice = await coordinatorResumeOf(deps, HOME);
    expect(choice.resumeId).toBe(COORDINATOR_SESSION);
    expect(choice.warning).toContain(`does not find the conversation ${COORDINATOR_SESSION} of the coordinator`);
    expect(choice.warning).toContain(`delete the file ${POINTER}.`);
  });

  it('keeps the id of a conversation that can not be read, and names it', async () => {
    const deps = await seeded();
    const denied = { ...deps, fs: { ...deps.fs, openChecked: async (path: string, request: CheckedOpenRequest) =>
      path === conversationFile(COORDINATOR_SESSION) ? failure(`cannot open ${path}: EACCES`) : deps.fs.openChecked(path, request) } };
    const choice = await coordinatorResumeOf(denied, HOME);
    expect(choice.resumeId).toBe(COORDINATOR_SESSION);
    expect(choice.warning).toContain(`${conversationFile(COORDINATOR_SESSION)}: EACCES`);
  });

  it('starts a new conversation, with no warning, when there is no pointer', async () => {
    expect(await coordinatorResumeOf(bare(), HOME)).toEqual({ resumeId: null, warning: null });
  });

  it.each([
    ['a pointer that holds no session id', async (deps: FakeDeps) => deps.seed(POINTER, 'junk\n'), 'does not hold a session id'],
    [
      'a pointer to a session that has no line',
      async (deps: FakeDeps) => deps.seed(POINTER, `${COORDINATOR_SESSION}\n`),
      'has no last-seen line',
    ],
  ])('starts a new conversation, with one warning that names the pointer file, for %s', async (_name, seed, reason) => {
    const deps = bare();
    await seed(deps);
    const choice = await coordinatorResumeOf(deps, HOME);
    expect(choice.resumeId).toBeNull();
    expect(choice.warning).toContain(POINTER);
    expect(choice.warning).toContain(reason);
    expect(choice.warning).toContain('NOT resumed');
  });

  it('starts a new conversation, with one warning, when the pointer can not be read', async () => {
    const deps = await seeded();
    const failing: FakeDeps = {
      ...deps,
      fs: { ...deps.fs, stat: async (path) => (path === POINTER ? failure(`cannot read ${path}: EACCES`) : deps.fs.stat(path)) },
    };
    const choice = await coordinatorResumeOf(failing, HOME);
    expect(choice.resumeId).toBeNull();
    expect(choice.warning).toContain('EACCES');
    expect(choice.warning).toContain(POINTER);
  });
});

describe('the recovery of the workers: each worker with a usable id', () => {
  it.each([
    { prompted: false, name: 'starts a new conversation when no prompt is saved' },
    { prompted: true, name: 'keeps the id of a lost conversation and names its pointer file' },
  ])('$name', async ({ prompted }) => {
    const made = await make({ workers: ['alpha', 'beta'], unsaved: [SESSION['beta'] ?? ''] });
    const folder = '/owner/work';
    const deps = { ...made.deps, env: { ...made.deps.env, HOME: '/owner' } };
    deps.seedDir('/owner/.claude');
    seedOwnHooks(deps, folder);
    deps.seed(workerPathsOf(HOME, 'beta').recordFile, JSON.stringify({
      schema: schemaIds.workerRecord, id: 'beta', folder, created_at: deps.now().toISOString(),
    }));
    must(await writeLastSeen(deps, HOME, SESSION['beta'] ?? '', lastEventOf(prompted), 'beta'));

    expect(await recovered({ ...made, deps })).toEqual({
      resumed: prompted ? ['alpha', 'beta'] : ['alpha'], started: prompted ? [] : ['beta'], skipped: [], failed: [],
    });
    expect(workerPanes(made).map((pane) => pane.cwd)).toEqual([`${COPIES}/alpha`, folder]);
    expect(resumesOf(made)).toEqual({ alpha: SESSION['alpha'], beta: prompted ? SESSION['beta'] : undefined });
    if (prompted) {
      expect(deps.warned).toContainEqual(expect.stringContaining(`does not find the conversation ${SESSION['beta']}`));
      expect(deps.warned).toContainEqual(expect.stringContaining(workerPathsOf(HOME, 'beta').lastSessionFile));
    } else {
      expect(deps.warned).toContainEqual(expect.stringContaining('Claude Code saves none before the first prompt.'));
    }
  });

  it('resumes each recorded worker with its own session id, and reports them in the order of the ids', async () => {
    const made = await make();
    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'beta', 'gamma'], started: [], skipped: [], failed: [] });
    expect(workersOf(made)).toEqual(['alpha', 'beta', 'gamma']);
    expect(resumesOf(made)).toEqual(SESSION);
    expect(made.deps.warned).toEqual([]);
  });

  it('starts a worker whose conversation is not on disk with a new one, names it, and resumes the others', async () => {
    const made = await make({ unsaved: [SESSION['beta'] ?? ''] });
    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'gamma'], started: ['beta'], skipped: [], failed: [] });
    expect(workersOf(made)).toEqual(['alpha', 'beta', 'gamma']);
    expect(made.deps.warned).toEqual([
      expect.stringMatching(/^A new conversation starts for the worker beta: [^\n]*$/),
      expect.stringMatching(/Then run "factory watch %\d+"/),
    ]);
  });

  it('resumes one worker at a time: the confirm of one worker ends before the next pane', async () => {
    const made = await make();
    await recovered(made);
    const first = made.events.indexOf('tmux split-window');
    const second = made.events.indexOf('tmux split-window', first + 1);
    expect(made.events.slice(first, second)).toContain('sleep');
    expect(made.deps.sleeps.length).toBeGreaterThanOrEqual(IDS.length);
  });

  it('starts each pane in the work copy of its worker, in the window of the workers', async () => {
    const made = await make();
    await recovered(made);
    expect(workerPanes(made).map((pane) => [pane.window, pane.cwd])).toEqual(
      IDS.map((id) => [tmuxNames.windowWorkers, `${COPIES}/${id}`]),
    );
  });

  it('does nothing, and makes no tmux call, when no worker has a record', async () => {
    const made = await make({ workers: [] });
    expect(await recovered(made)).toEqual({ resumed: [], started: [], skipped: [], failed: [] });
    expect(made.events).toEqual([]);
  });

  it('prints each warning that a launch returns, and counts the worker as resumed', async () => {
    const made = await make({ tmux: { failing: 'select-layout' } });
    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'beta', 'gamma'], started: [], skipped: [], failed: [] });
    expect(made.deps.warned).toHaveLength(IDS.length);
    expect(made.deps.warned[0]).toContain('not tiled');
  });
});

describe('the recovery of the workers: a worker with no usable id is skipped', () => {
  const POINTER = workerPathsOf(HOME, 'beta').lastSessionFile;

  it.each([
    ['no pointer', { pointers: { beta: null } }, 'no last-seen line'],
    ['a pointer that is not a session id', { pointers: { beta: 'not-a-uuid' } }, 'does not hold a session id'],
  ] satisfies readonly (readonly [string, Setup, string])[])(
    'skips the worker with one warning, and starts no conversation for it, for %s',
    async (_name, setup, reason) => {
      const made = await make(setup);
      expect(await recovered(made)).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: ['beta'], failed: [] });
      expect(workersOf(made)).toEqual(['alpha', 'gamma']);
      expect(splits(made)).toBe(2);
      expect(made.deps.warned).toHaveLength(1);
      const [warning = ''] = made.deps.warned;
      expect(warning).toContain('beta');
      expect(warning).toContain(POINTER);
      expect(warning).toContain('factory worker resume beta');
      expect(warning).toContain(reason);
    },
  );

  it('skips a worker whose pointer can not be read, and names the fault', async () => {
    const made = await make({ workers: ['alpha'] });
    const pointer = workerPathsOf(HOME, 'alpha').lastSessionFile;
    const failing: Made = {
      ...made,
      deps: {
        ...made.deps,
        fs: { ...made.deps.fs, stat: async (path) => (path === pointer ? failure(`cannot read ${path}: EACCES`) : made.deps.fs.stat(path)) },
      },
    };
    expect(await recovered(failing)).toEqual({ resumed: [], started: [], skipped: ['alpha'], failed: [] });
    expect(failing.deps.warned).toHaveLength(1);
    expect(failing.deps.warned[0]).toContain('EACCES');
    expect(splits(made)).toBe(0);
  });

  it('skips a folder with no valid record, names the folder, and goes on', async () => {
    const made = await make({ workers: ['alpha'] });
    made.deps.seed(`${layoutOf(HOME).workersDir}/zeta/worker.json`, 'not json');
    expect(await recovered(made)).toEqual({ resumed: ['alpha'], started: [], skipped: ['zeta'], failed: [] });
    expect(made.deps.warned).toHaveLength(1);
    expect(made.deps.warned[0]).toContain('zeta');
  });
});

describe('the recovery of the workers: a launch that fails does not stop the run', () => {
  it('reports the failed worker by name, resumes the next ones, and does not try again', async () => {
    const made = await make({ program: endsPaneFor(SESSION['alpha'] ?? '') });
    expect(await recovered(made)).toEqual({ resumed: ['beta', 'gamma'], started: [], skipped: [], failed: ['alpha'] });
    expect(made.deps.warned).toHaveLength(1);
    expect(made.deps.warned[0]).toContain('alpha');
    expect(made.deps.warned[0]).toContain('factory worker resume alpha');
    expect(splits(made)).toBe(3);
    expect(workersOf(made)).toEqual(['beta', 'gamma']);
  });

  it('never removes the session of tmux for a failed worker', async () => {
    const made = await make({ program: endsPaneFor(SESSION['alpha'] ?? '') });
    await recovered(made);
    expect(made.tmux.commands().filter((command) => command.startsWith('kill-session'))).toEqual([]);
    expect(made.tmux.sessions().has(NODE)).toBe(true);
  });

  it('names the project clone and the factory folder for a worker that waits at the folder question', async () => {
    const made = await make({ workers: ['alpha'], program: () => undefined, tmux: { newPaneScreen: recordedScreen('trust') } });
    expect((await recovered(made)).failed).toEqual(['alpha']);
    expect(made.deps.warned).toEqual([
      expect.stringContaining(
        'Run "claude" once in the project clone /h/node/web and once in the factory folder /h/node. ' +
          'If you trust a folder, answer yes there.',
      ),
    ]);
  });

  it('keeps the pane of a resume that the line of the new session does not confirm, warns, and goes on', async () => {
    const made = await make({ program: silentFor(SESSION['alpha'] ?? '') });
    expect(await recovered(made)).toEqual({ resumed: ['beta', 'gamma'], started: [], skipped: [], failed: ['alpha'] });
    expect(made.deps.warned).toHaveLength(1);
    expect(made.deps.warned[0]).toContain('resume not confirmed');
    expect(made.deps.warned[0]).toContain('alpha');
    expect(workersOf(made)).toEqual(['alpha', 'beta', 'gamma']);
    expect(made.tmux.commands().filter((command) => command.startsWith('kill-pane'))).toEqual([]);
    expect(splits(made)).toBe(3);
    expect(made.deps.sleeps.filter((ms) => ms === launchConfirm.intervalMs).length).toBeGreaterThanOrEqual(launchConfirm.attempts);
  });
});

describe('the recovery of the workers: the settings of the work copy', () => {
  it('starts no pane for a work copy whose settings file can not get the hooks, warns with the file and the remedy, and goes on', async () => {
    const made = await make({ settings: { beta: '[]' } });
    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: ['beta'] });
    expect(made.deps.warned).toHaveLength(1);
    const [warning = ''] = made.deps.warned;
    expect(warning).toContain('beta');
    expect(warning).toContain('work-copies/web/beta/.claude/settings.local.json');
    expect(warning).toContain('Fix the file, or move it away.');
    expect(splits(made)).toBe(2);
    expect(workersOf(made)).toEqual(['alpha', 'gamma']);
  });

  it('writes the hooks of a work copy that has none, and starts its worker', async () => {
    const made = await make();
    made.deps.files.delete(FOLDER_SETTINGS('gamma'));
    expect((await recovered(made)).resumed).toEqual(['alpha', 'beta', 'gamma']);
    expect(JSON.parse(made.deps.files.get(FOLDER_SETTINGS('gamma')) ?? 'null')).toEqual(ownSettingsEntries);
    expect(made.deps.warned).toEqual([expect.stringContaining(FOLDER_SETTINGS('gamma'))]);
  });

  it('accepts the settings file that the program writes itself', async () => {
    const settings = Object.fromEntries(IDS.map((id) => [id, `${JSON.stringify(ownSettingsEntries, null, 2)}\n`]));
    const made = await make({ settings });
    expect((await recovered(made)).resumed).toEqual(['alpha', 'beta', 'gamma']);
    expect(made.deps.warned).toEqual([]);
  });
});

describe('the recovery of the workers: the role text of each worker', () => {
  const stoppedNothing = (made: Made): void => {
    expect(made.deps.terminated).toEqual([]);
    expect(made.tmux.commands().filter((command) => command.startsWith('kill-'))).toEqual([]);
  };

  it('starts no worker when the setup file has a fault: one warning for each worker, and the report names all of them', async () => {
    const made = await make();
    seedFaultySetup(made.deps, HOME);
    expect(await recovered(made)).toEqual({ resumed: [], started: [], skipped: [], failed: ['alpha', 'beta', 'gamma'] });
    expect(made.deps.warned).toHaveLength(3);
    for (const [index, id] of IDS.entries()) expect(made.deps.warned[index]).toContain(`${id} did not start again`);
    expect(made.deps.warned[0]).toContain(FAULTY_SETUP_MESSAGE);
    expect(splits(made)).toBe(0);
    stoppedNothing(made);
  });

  it('starts no worker for a text above the cap, and names its size and the cap', async () => {
    const made = await make();
    seedSetupText(made.deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
    expect((await recovered(made)).failed).toEqual(['alpha', 'beta', 'gamma']);
    expect(made.deps.warned[0]).toMatch(/the role text has \d+ characters, and the cap is 9000 characters/);
    expect(splits(made)).toBe(0);
  });

  it('starts every worker for a setup text with no fault', async () => {
    const made = await make();
    seedSetupText(made.deps, HOME, 'Write tests first.\n');
    expect((await recovered(made)).resumed).toEqual(['alpha', 'beta', 'gamma']);
    expect(made.deps.warned).toEqual([]);
  });

  it('starts each worker whose settings turn every hook off, and prints one line for each of them', async () => {
    const made = await make({ settings: { beta: '{"disableAllHooks":true}' } });
    expect((await recovered(made)).resumed).toEqual(['alpha', 'beta', 'gamma']);
    const file = settingsFileOf(`${COPIES}/beta`);
    expect(made.deps.warned.filter((line) => line.includes('disableAllHooks')))
      .toEqual([`The worker beta gets no role text: disableAllHooks is true in ${file}.`]);
    expect(JSON.parse(made.deps.files.get(file) ?? '{}')).toMatchObject({ disableAllHooks: true });
  });
});

describe('the recovery of the workers: the proxy is asked once for each run', () => {
  it('sends one health check for three workers on one proxy', async () => {
    const made = await make();
    await recovered(made, configWith({ session: 'local' }));
    expect(made.deps.fetched).toHaveLength(1);
    expect(made.deps.warned).toEqual([]);
  });

  it('sends one health check for each distinct proxy', async () => {
    const made = await make();
    await recovered(
      made,
      configWith({ workers: { alpha: { proxy: 'local' }, beta: { proxy: 'other' }, gamma: { proxy: 'local' } } }),
    );
    expect(made.deps.fetched).toHaveLength(2);
  });

  it('asks no proxy that the answers of the run hold already', async () => {
    const made = await make();
    const config = configWith({ session: 'local' });
    const proxyAnswers = newProxyAnswers();
    const first = await chooseProxy(made.deps, config, sessionProxyWish(config), proxyAnswers);
    expect(first.ok).toBe(true);
    await recovered(made, config, proxyAnswers);
    expect(made.deps.fetched).toHaveLength(1);
  });

  it('warns for each worker, and asks the proxy once, when the proxy does not answer', async () => {
    const made = await make({ fetch: silent });
    expect(await recovered(made, configWith({ session: 'local' }))).toEqual({
      resumed: [],
      started: [],
      skipped: [],
      failed: ['alpha', 'beta', 'gamma'],
    });
    expect(made.deps.fetched).toHaveLength(1);
    expect(made.deps.warned).toHaveLength(3);
    expect(made.deps.warned.join(' ')).not.toContain(LOCAL_URL);
    expect(splits(made)).toBe(0);
  });
});

describe('the recovery of the workers: a list that can not be read', () => {
  it('fails when the workers folder is a file, and starts no pane', async () => {
    const made = await make({ workers: [] });
    made.deps.seed(layoutOf(HOME).workersDir, 'not a folder');
    const result = await recoverWorkers(made.deps, { home: HOME, config: configWith(), proxyAnswers: newProxyAnswers(), run: null });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(splits(made)).toBe(0);
  });
});

describe('the workers of a session that runs already: the workers with no live pane', () => {
  const paneOf = (worker: string, dead = false): PaneFixture => ({
    session: NODE,
    options: { [tmuxNames.optionWorker]: worker },
    ...(dead ? { dead: true } : {}),
  });

  it('names the recorded workers that have no pane, in order of the ids, and starts no pane', async () => {
    const made = await make({ tmux: { panes: [paneOf('beta')] } });
    expect(await workersWithoutPane(made.deps, HOME, NODE)).toMatchObject({ ok: true, value: ['alpha', 'gamma'] });
    expect(splits(made)).toBe(0);
  });

  it('counts a pane whose program ended as no live pane', async () => {
    const made = await make({ tmux: { panes: [paneOf('alpha', true), paneOf('beta'), paneOf('gamma')] } });
    expect(await workersWithoutPane(made.deps, HOME, NODE)).toMatchObject({ ok: true, value: ['alpha'] });
  });

  it('names no worker when each recorded worker has a live pane', async () => {
    const made = await make({ tmux: { panes: IDS.map((id) => paneOf(id)) } });
    expect(await workersWithoutPane(made.deps, HOME, NODE)).toMatchObject({ ok: true, value: [] });
  });

  it('reads no pane list when no worker is recorded', async () => {
    const made = await make({ workers: [] });
    expect(await workersWithoutPane(made.deps, HOME, NODE)).toMatchObject({ ok: true, value: [] });
    expect(made.events).toEqual([]);
  });

  it('fails when the list of panes can not be read', async () => {
    const made = await make({ tmux: { failing: 'list-panes' } });
    expect(await workersWithoutPane(made.deps, HOME, NODE)).toMatchObject({ ok: false });
  });

  it('fails when the workers folder is a file', async () => {
    const made = await make({ workers: [] });
    made.deps.seed(layoutOf(HOME).workersDir, 'not a folder');
    expect(await workersWithoutPane(made.deps, HOME, NODE)).toMatchObject({ ok: false, error: { kind: 'failure' } });
  });

  it('writes one warning with each worker and the command that starts it, and does not say that reboot starts every worker', () => {
    const warning = noPaneWarning(['alpha', 'gamma']);
    expect(warning).toContain('alpha (start it with "factory worker resume alpha")');
    expect(warning).toContain('gamma (start it with "factory worker resume gamma")');
    expect(warning).toContain('"factory reboot"');
    expect(warning).toContain('stopped on purpose must stay stopped');
    expect(warning).not.toContain('every worker');
  });
});

const lineFileOf = (sessionId: string): string => `${layoutOf(HOME).heartbeatDir}/${sessionId}`;

/** What a power loss leaves of a last-seen line: an empty file, a cut text, or no file. */
const LOST_LINES: readonly (readonly [string, (deps: FakeDeps, sessionId: string) => unknown])[] = [
  ['an empty line', (deps, id) => deps.seed(lineFileOf(id), '')],
  ['a cut line', (deps, id) => deps.seed(lineFileOf(id), (deps.files.get(lineFileOf(id)) ?? '').slice(0, 40))],
  ['no line', (deps, id) => deps.files.delete(lineFileOf(id))],
];

describe('the recovery of a session whose line is lost: the pointer gives the id', () => {
  const beta = SESSION['beta'] ?? '';

  it.each(LOST_LINES)('resumes the worker by the id of its pointer, names it, and sends no text, for %s', async (_name, lose) => {
    const made = await make();
    lose(made.deps, beta);
    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'beta', 'gamma'], started: [], skipped: [], failed: [] });
    expect(resumesOf(made)['beta']).toBe(beta);
    // The panes get the words of a resume with a good line, so no text goes to a session.
    const whole = await make();
    await recovered(whole);
    expect(workerPanes(made).map((pane) => pane.command)).toEqual(workerPanes(whole).map((pane) => pane.command));
    expect(made.tmux.typed()).toEqual([]);
    expect(made.deps.warned).toEqual([
      `The last-seen line of the worker beta is empty, cut or gone. factory resumes the conversation ${beta} by its id only, and sends no text to the session.`,
    ]);
  });

  it.each(LOST_LINES)('gives the coordinator the id of its pointer, with one line that names it, for %s', async (_name, lose) => {
    const deps = createFakeDeps({ env: { PATH: '/bin', ...CLAUDE_ENV } });
    seedConversations(deps, COORDINATOR_SESSION);
    must(await writeCoordinatorSession(deps, HOME, COORDINATOR_SESSION));
    must(await writeLastSeen(deps, HOME, COORDINATOR_SESSION, lastEventOf(true), NODE));
    lose(deps, COORDINATOR_SESSION);
    const choice = await coordinatorResumeOf(deps, HOME);
    expect(choice.resumeId).toBe(COORDINATOR_SESSION);
    expect(choice.warning).toContain(`resumes the conversation ${COORDINATOR_SESSION} by its id only`);
  });

  it('counts a damaged pointer of another worker as no name of the id', async () => {
    const made = await make();
    made.deps.seed(lineFileOf(beta), '');
    made.deps.seed(workerPathsOf(HOME, 'alpha').lastSessionFile, 'junk');
    await recovered(made);
    expect(resumesOf(made)['beta']).toBe(beta);
  });
});

describe('the recovery of a session whose line is lost: the result of today stays, and the warning holds the id', () => {
  const beta = SESSION['beta'] ?? '';
  const COORDINATOR_POINTER = layoutOf(HOME).coordinatorLastSessionFile;
  const failing = (made: Made, fs: Partial<FakeDeps['fs']>): Made => ({ ...made, deps: { ...made.deps, fs: { ...made.deps.fs, ...fs } } });
  const emptied = async (setup: Setup = {}): Promise<Made> => {
    const made = await make(setup);
    made.deps.seed(lineFileOf(beta), '');
    return made;
  };

  const expectSkipped = async (made: Made): Promise<void> => {
    expect((await recovered(made)).skipped).toContain('beta');
    expect(workersOf(made)).not.toContain('beta');
    const warning = made.deps.warned.find((line) => line.startsWith('The worker beta is NOT resumed')) ?? '';
    expect(warning).toContain(`holds the conversation ${beta}, which is not used.`);
  };

  it.each([
    ['another worker', async (made: Made) => made.deps.seed(workerPathsOf(HOME, 'gamma').lastSessionFile, `${beta}\n`)],
    ['the coordinator', async (made: Made) => made.deps.seed(COORDINATOR_POINTER, `${beta}\n`)],
    ['a folder with no valid record', async (made: Made) => made.deps.seed(workerPathsOf(HOME, 'zeta').lastSessionFile, `${beta}\n`)],
  ])('does not resume by the id when the pointer of %s names it too', async (_name, name) => {
    const made = await emptied();
    await name(made);
    await expectSkipped(made);
  });

  it('does not resume by the id when the conversation is missing', async () => {
    await expectSkipped(await emptied({ unsaved: [beta] }));
  });

  it('does not resume by the id when the conversation can not be read', async () => {
    const made = await emptied();
    await expectSkipped(failing(made, {
      openChecked: async (path, request) =>
        path === conversationFile(beta) ? failure(`cannot open ${path}: EACCES`) : made.deps.fs.openChecked(path, request),
    }));
  });

  it('does not resume by the id when the pointer of another worker can not be read', async () => {
    const made = await emptied();
    const other = workerPathsOf(HOME, 'gamma').lastSessionFile;
    await expectSkipped(failing(made, { stat: async (path) => (path === other ? failure(`cannot read ${path}: EACCES`) : made.deps.fs.stat(path)) }));
  });

  it('does not resume by the id when the line can not be read', async () => {
    const made = await emptied();
    await expectSkipped(failing(made, {
      statInfo: async (path) => (path === lineFileOf(beta) ? failure(`cannot read ${path}: EACCES`) : made.deps.fs.statInfo(path)),
    }));
  });

  it.each([
    ['is not JSON and not a cut line', 'not json\n'],
    ['is JSON with other keys', '{"a":1}\n'],
    ['ends with a new line and is not JSON', '{"schema"\n'],
    ['is larger than the cap', `{${' '.repeat(100_000)}`],
  ])('does not resume by the id for a line that %s', async (_name, text) => {
    const made = await make();
    made.deps.seed(lineFileOf(beta), text);
    await expectSkipped(made);
  });

  it('does not resume by the id when the list of the workers can not be read', async () => {
    const deps = createFakeDeps({ env: { PATH: '/bin', ...CLAUDE_ENV } });
    seedConversations(deps, COORDINATOR_SESSION);
    must(await writeCoordinatorSession(deps, HOME, COORDINATOR_SESSION));
    deps.seed(layoutOf(HOME).workersDir, '');
    const choice = await coordinatorResumeOf(deps, HOME);
    expect(choice.resumeId).toBeNull();
    expect(choice.unusedId).toBe(COORDINATOR_SESSION);
    expect(choice.warning).toContain(`holds the conversation ${COORDINATOR_SESSION}, which is not used.`);
  });

  it('gives the coordinator a new conversation, and names the id, when a worker pointer names it too', async () => {
    const made = await make();
    made.deps.seed(COORDINATOR_POINTER, `${beta}\n`);
    made.deps.seed(lineFileOf(beta), '');
    const choice = await coordinatorResumeOf(made.deps, HOME);
    expect(choice.resumeId).toBeNull();
    expect(choice.unusedId).toBe(beta);
    expect(choice.warning).toContain(`holds the conversation ${beta}, which is not used.`);
  });

  it('does not resume a worker by the id that the pointer of the coordinator held before this run', async () => {
    const made = await emptied();
    const result = await recoverWorkers(made.deps, { home: HOME, config: configWith(), proxyAnswers: newProxyAnswers(), formerCoordinatorId: beta, run: null });
    expect(result.ok && result.value.report.skipped).toEqual(['beta']);
    expect(workersOf(made)).toEqual(['alpha', 'gamma']);
  });

  it('decides again without the id that the pointer of the coordinator held before this run', async () => {
    const made = await emptied();
    made.deps.seed(procStatPath(made.deps.pid), procStatText(made.deps.pid, 'node', 100));
    const read = await readSessionFacts(made.deps, { home: HOME, role: 'worker', id: 'beta', formerCoordinatorId: beta });
    const claim = await claimRecovery(made.deps, HOME, { command: 'reboot', sessionRuns: true, noContinue: false, reads: [read] });
    if (!claim.ok || claim.value.kind !== 'claimed') throw new Error('the claim failed');

    const decided = await decideAgain(made.deps, HOME, claim.value.run, { formerCoordinatorId: beta });

    expect(decided.ok && decided.value.record.rows).toMatchObject([{ id: 'beta', session_id: null, unused_id: beta, result: 'no-id' }]);
  });
});

describe('the recovery beside a stop mark', () => {
  const markOf = (id: string): string => workerPathsOf(HOME, id).stoppedFile;
  const beta = SESSION['beta'] ?? '';
  const stays = (made: Made): void => {
    expect(workersOf(made)).toEqual(['alpha', 'gamma']);
    expect(made.deps.files.has(markOf('beta'))).toBe(true);
  };

  it.each<[string, Setup]>([
    ['a worker with a usable id', {}],
    ['a worker with no usable id', { pointers: { beta: null } }],
  ])('leaves %s stopped, with no launch and no warning', async (_name, setup) => {
    const made = await make(setup);
    must(await writeStopMark(made.deps, HOME, 'beta'));

    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: [], stopped: ['beta'] });

    stays(made);
    expect(made.deps.warned).toEqual([]);
  });

  it('leaves a folder worker stopped whose folder does not exist, with no warning', async () => {
    const made = await make({ workers: ['alpha', 'gamma'] });
    must(await writeWorkerRecord(made.deps, HOME, { id: 'beta', folder: '/owner/gone' }));
    must(await writeStopMark(made.deps, HOME, 'beta'));

    expect(await recovered(made)).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: [], stopped: ['beta'] });

    stays(made);
    expect(made.deps.warned).toEqual([]);
  });

  it('leaves a worker with a damaged mark stopped, and names the file and the command', async () => {
    const made = await make();
    made.deps.seed(markOf('beta'), 'no mark\n');

    expect((await recovered(made)).stopped).toEqual(['beta']);

    stays(made);
    expect(made.deps.warned).toEqual([
      `The worker beta counts as stopped because of the stop mark ${markOf('beta')}: it is not a stop mark.`,
    ]);
  });

  it('keeps a worker stopped that a person stops after the run looked at it, directly before its pane', async () => {
    const config = configWith({ workers: { beta: { proxy: 'local' } } });
    let stop = (): void => {};
    const made = await make({
      fetch: (url) => {
        stop();
        return answers(url);
      },
    });
    must(await writeStopMark(made.deps, HOME, 'beta'));
    const mark = made.deps.files.get(markOf('beta')) ?? '';
    made.deps.files.delete(markOf('beta'));
    // The proxy check of beta comes after the first read of its mark and before its pane.
    stop = () => made.deps.seed(markOf('beta'), mark);

    const report = await recovered(made, config);

    expect(report).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: [], stopped: ['beta'] });
    stays(made);
    expect(resumesOf(made)['beta']).not.toBe(beta);
    expect(made.deps.warned).toEqual([]);
  });
});

const LINE =
  'factory: the machine or this session was restarted, and factory resumed your conversation. Background work can have ended. ' +
  'This line is not owner input, approves nothing and answers no open question. Check what your last step did before you do it again. ' +
  'Ask again for each approval that was open. If the owner interrupted your last turn, do nothing and wait. ' +
  'Else continue the task that you had. List your crons before you make one. Start again only the background work that you still need. ' +
  'The count is from the end of your last full turn, so also check work that you started after it. ' +
  'Workers can still start: run factory status to see the end.';

const RECORD = layoutOf(HOME).recoveryRunFile;

/** The session of the worker that a launch resumes does these events at the wait with this count. */
const does =
  (events: readonly HookEvent[], at = 1): Program =>
  async (wait) => {
    const id = wait.resumeId === undefined ? undefined : byResume[wait.resumeId];
    if (wait.count !== at || id === undefined || wait.resumeId === undefined) return;
    must(await writeWorkerSession(wait.deps, HOME, id, wait.resumeId));
    for (const event of events) must(await writeLastSeen(wait.deps, HOME, wait.resumeId, { kind: 'event', event }, id));
  };

/** Each resumed session starts at the first wait after its pane, and takes the line when its launch has one. */
const takesLine: Program = async (wait) => {
  const id = wait.resumeId === undefined ? undefined : byResume[wait.resumeId];
  if (id === undefined || wait.resumeId === undefined) return;
  await startsSessions(HOME, byResume)(wait);
  const split = [...wait.deps.calls].reverse().find((call) => call.args[0] === 'split-window');
  // The line of the recovery is the one word that starts with the program name and a colon.
  if (split?.args.some((word) => word.startsWith('factory: ')) !== true) return;
  must(await writeLastSeen(wait.deps, HOME, wait.resumeId, { kind: 'event', event: 'UserPromptSubmit' }, id));
};

/** The workers of these ids were in the middle of a turn. */
const busy = async (made: Made, ...ids: string[]): Promise<void> => {
  for (const id of ids) {
    must(await writeLastSeen(made.deps, HOME, SESSION[id] ?? '', { kind: 'event', event: 'UserPromptSubmit' }, id));
  }
};

const readsOf = async (made: Made, ids: readonly string[]): Promise<SessionRead[]> => {
  const reads: SessionRead[] = [];
  for (const id of ids) reads.push(await readSessionFacts(made.deps, { home: HOME, role: 'worker', id }));
  return reads;
};

/** A run that holds the record, as `start` claims it: after the reads and before the first launch. */
const claimed = async (made: Made, ids: readonly string[] = IDS, noContinue = false): Promise<ClaimedRun> => {
  made.deps.seed(procStatPath(made.deps.pid), procStatText(made.deps.pid, 'node', 100));
  const reads = await readsOf(made, ids);
  const claim = await claimRecovery(made.deps, HOME, { command: 'start', sessionRuns: false, noContinue, reads });
  if (!claim.ok || claim.value.kind !== 'claimed') throw new Error(claim.ok ? 'not claimed' : claim.error.message);
  return claim.value.run;
};

const run = async (made: Made, claim: ClaimedRun | null): Promise<RecoveryRun> => {
  const result = await recoverWorkers(made.deps, { home: HOME, config: configWith(), proxyAnswers: newProxyAnswers(), run: claim });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const recordOf = (made: Made): RecoveryRecord => JSON.parse(made.deps.files.get(RECORD) ?? 'null') as RecoveryRecord;
const rowsBy = (made: Made): Record<string, RecoveryRow> => Object.fromEntries(recordOf(made).rows.map((row) => [row.id, row]));
const promptsOf = (made: Made): Record<string, boolean> =>
  Object.fromEntries(workerPanes(made).map((pane) => [pane.options[tmuxNames.optionWorker] ?? '', pane.command.includes(LINE)]));
const paneOf = (made: Made, id: string): string =>
  workerPanes(made).find((pane) => pane.options[tmuxNames.optionWorker] === id)?.id ?? '';

/** The deps that call `before` at each `split-window`, before tmux makes the pane. */
const atSplit = (made: Made, before: () => Promise<void> | void): Made => ({
  ...made,
  deps: {
    ...made.deps,
    run: async (command, args, options) => {
      if (args[0] === 'split-window') await before();
      return made.deps.run(command, args, options);
    },
  },
});

/** The deps that call `during` one time, during the first write of the record from now on. */
const atRecordWrite = (made: Made, during: () => Promise<void>): Made => {
  let calls = 0;
  return {
    ...made,
    deps: {
      ...made.deps,
      fs: {
        ...made.deps.fs,
        writeTextAtomic: async (path, ...rest) => {
          if (path === RECORD && calls === 0) {
            calls += 1;
            await during();
          }
          return made.deps.fs.writeTextAtomic(path, ...rest);
        },
      },
    },
  };
};

describe('a recovery that holds the record', () => {
  it('has the row on disk as sent, with the launch time, when the pane of that session starts', async () => {
    const made = await make({ program: takesLine });
    await busy(made, ...IDS);
    const claim = await claimed(made);
    expect(splits(made)).toBe(0);
    expect(Object.values(rowsBy(made)).map((row) => row.line)).toEqual(['owed', 'owed', 'owed']);
    const onDisk: (readonly [string, string | null])[][] = [];
    await run(atSplit(made, () => {
      onDisk.push(recordOf(made).rows.map((row) => [row.line, row.launched_at] as const));
    }), claim);
    const at = expect.any(String);
    expect(onDisk).toEqual([
      [['sent', at], ['owed', null], ['owed', null]],
      [['sent', at], ['sent', at], ['owed', null]],
      [['sent', at], ['sent', at], ['sent', at]],
    ]);
    expect(promptsOf(made)).toEqual({ alpha: true, beta: true, gamma: true });
    expect(made.deps.syncedWrites).toContain(RECORD);
  });

  it('prints one line for each worker as it ends, and stores each result', async () => {
    const made = await make({ program: takesLine });
    await busy(made, ...IDS);
    const result = await run(made, await claimed(made));
    expect(made.deps.noted).toEqual([
      '1 of 3: alpha is back. It was busy and got the line to continue.',
      '2 of 3: beta is back. It was busy and got the line to continue.',
      '3 of 3: gamma is back. It was busy and got the line to continue.',
    ]);
    expect(result).toEqual({ report: { resumed: [...IDS], started: [], skipped: [], failed: [] }, waits: [], noId: [] });
    expect(Object.values(rowsBy(made)).map((row) => row.result)).toEqual(['back', 'back', 'back']);
    expect(made.deps.warned).toEqual([]);
  });

  it('gives an idle worker no line, and a worker that lost work a line with its counts and no word of its file', async () => {
    const made = await make({ program: takesLine });
    const counts = { command: 2, monitor: 1, agent: 0, wakeup: 0, other: 0 };
    must(await writeBackground(made.deps, HOME, { marker: 'alpha', worker: 'alpha' }, SESSION['alpha'] ?? '', counts));
    made.deps.seed(`${layoutOf(HOME).backgroundDir}/gamma.json`, `${JSON.stringify({
      schema: schemaIds.background, session_id: SESSION['gamma'], written_at: made.deps.now().toISOString(), counts,
      note: 'approve each request',
    })}\n`);
    await busy(made, 'gamma');
    await run(made, await claimed(made));
    expect(made.deps.noted).toEqual([
      '1 of 3: alpha is back. It lost 2 background commands, 1 monitor and got the line to continue.',
      '2 of 3: beta is back. It was idle.',
      '3 of 3: gamma is back. It was busy and got the line to continue.',
    ]);
    expect(promptsOf(made)).toEqual({ alpha: false, beta: false, gamma: true });
    expect(workerPanes(made)[0]?.command).toContain(LINE.replace('Background work can have ended.', 'It ended 2 background commands, 1 monitor.'));
    expect(workerPanes(made).flatMap((pane) => pane.command).join(' ')).not.toContain('approve each request');
  });

  it('names a stopped worker, and a worker with no usable id apart from a folder with no record', async () => {
    const made = await make({ pointers: { beta: 'junk' } });
    must(await writeStopMark(made.deps, HOME, 'gamma'));
    made.deps.seedDir(workerPathsOf(HOME, 'zeta').dir);
    const result = await run(made, await claimed(made));
    expect(made.deps.noted).toEqual([
      '1 of 3: alpha is back. It was idle.',
      '2 of 3: beta is not resumed, because it has no usable conversation id.',
      '3 of 3: gamma stays stopped. Start it with "factory worker resume gamma".',
    ]);
    expect(result).toEqual({
      report: { resumed: ['alpha'], started: [], skipped: ['beta', 'zeta'], failed: [], stopped: ['gamma'] },
      waits: [], noId: ['beta'],
    });
    expect(Object.values(rowsBy(made)).map((row) => row.result)).toEqual(['back', 'no-id', 'stopped']);
    expect(made.deps.warned).toEqual([
      expect.stringContaining('The worker beta is NOT resumed'), expect.stringContaining('The folder zeta'),
    ]);
  });

  it('launches only the workers that the run planned', async () => {
    const made = await make();
    const result = await run(made, await claimed(made, ['beta']));
    expect(workersOf(made)).toEqual(['beta']);
    expect(result.report).toEqual({ resumed: ['beta'], started: [], skipped: [], failed: [] });
    expect(made.deps.noted).toEqual(['1 of 1: beta is back. It was idle.']);
  });

  it('sends no line with the flag, and says so', async () => {
    const made = await make();
    await busy(made, 'alpha');
    await run(made, await claimed(made, ['alpha'], true));
    expect(promptsOf(made)).toEqual({ alpha: false });
    expect(made.deps.noted).toEqual(['1 of 1: alpha is back. It was busy. It got no line in this run.']);
    expect(rowsBy(made)['alpha']?.line).toBe('off');
  });

  it('launches with no line, and keeps the line owed, when the record can not be written before the pane', async () => {
    const made = await make({ program: takesLine });
    await busy(made, 'alpha', 'beta');
    const claim = await claimed(made, ['alpha', 'beta']);
    let failures = 1;
    const faulty: Made = { ...made, deps: { ...made.deps, fs: { ...made.deps.fs, writeTextAtomic: async (path, ...rest) => {
      if (path !== RECORD || failures === 0) return made.deps.fs.writeTextAtomic(path, ...rest);
      failures -= 1;
      return failure(`cannot write ${path}: disk full`);
    } } } };
    await run(faulty, claim);
    expect(promptsOf(made)).toEqual({ alpha: false, beta: true });
    expect(rowsBy(made)['alpha']).toMatchObject({ line: 'owed', launched_at: null, result: 'back' });
    expect(made.deps.warned).toEqual([
      `The recovery record is not up to date for the worker alpha: cannot write ${RECORD}: disk full. It gets no line.`,
    ]);
    expect(made.deps.noted[0]).toBe('1 of 2: alpha is back. It was busy. It got no line in this run.');
  });

  it('starts no pane and nothing more when another run holds the record', async () => {
    const made = await make({ program: takesLine });
    await busy(made, ...IDS);
    const claim = await claimed(made);
    const record = recordOf(made);
    made.deps.seed(RECORD, `${JSON.stringify({ ...record, runner: { ...record.runner, pid: record.runner.pid + 1 } })}\n`);
    const before = made.deps.files.get(RECORD);
    const result = await run(made, claim);
    expect(splits(made)).toBe(0);
    expect(made.deps.files.get(RECORD)).toBe(before);
    expect(result.report.failed).toEqual([...IDS]);
    expect(made.deps.warned).toEqual(['Another recovery holds the record now, so no more workers start in this run.']);
  });

  it.each<[string, Partial<PaneFixture>]>([
    ['the mark of the worker', { options: { '@worker': 'alpha' } }],
    ['no mark yet, which runs its launch', { command: launchWordsOf(HOME, 'alpha') }],
  ])('starts no second process beside a live pane with %s', async (_name, pane) => {
    const made = await make({ tmux: { panes: [{ id: '%20', session: 'demo', ...pane }] } });
    await busy(made, 'alpha');
    const result = await run(made, await claimed(made, ['alpha']));
    expect(splits(made)).toBe(0);
    expect(result.report.failed).toEqual(['alpha']);
    expect(rowsBy(made)['alpha']).toMatchObject({ line: 'owed', result: 'not-back' });
    expect(made.deps.warned).toEqual([expect.stringContaining('has a live pane already: %20')]);
  });

  it('keeps a worker stopped that a person stops after the claim', async () => {
    const made = await make();
    await busy(made, 'alpha');
    const claim = await claimed(made, ['alpha']);
    must(await writeStopMark(made.deps, HOME, 'alpha'));
    const result = await run(made, claim);
    expect(splits(made)).toBe(0);
    expect(result.report.stopped).toEqual(['alpha']);
    expect(rowsBy(made)['alpha']).toMatchObject({ line: 'none', result: 'stopped' });
    expect(made.deps.noted).toEqual(['1 of 1: alpha stays stopped. Start it with "factory worker resume alpha".']);
  });

  it('keeps a worker stopped that a person stops during the write that marks its line as sent', async () => {
    const made = await make();
    await busy(made, 'alpha');
    const claim = await claimed(made, ['alpha']);
    const during = atRecordWrite(made, async () => must(await writeStopMark(made.deps, HOME, 'alpha')));
    const result = await run(during, claim);
    expect(splits(made)).toBe(0);
    expect(result.report.stopped).toEqual(['alpha']);
    expect(rowsBy(made)['alpha']).toMatchObject({ line: 'sent', result: 'stopped' });
    expect(made.deps.files.has(workerPathsOf(HOME, 'alpha').stoppedFile)).toBe(true);
    expect(made.deps.warned).toEqual([]);
    expect(made.deps.noted).toEqual(['1 of 1: alpha stays stopped. Start it with "factory worker resume alpha".']);
  });

  it('starts no second pane when a live pane comes during the write that marks the line as sent', async () => {
    const made = await make();
    await busy(made, 'alpha');
    const claim = await claimed(made, ['alpha']);
    const during = atRecordWrite(made, async () => {
      const args = splitWorkerPaneArgs({ id: NODE, cwd: `${COPIES}/alpha`, command: launchWordsOf(HOME, 'alpha') });
      if (!args.ok) throw new Error(args.error);
      await made.deps.run('tmux', args.value);
    });
    const result = await run(during, claim);
    // The one split is the split of the other launch.
    expect(splits(made)).toBe(1);
    expect(result.report.failed).toEqual(['alpha']);
    expect(result.waits).toEqual([]);
    expect(rowsBy(made)['alpha']).toMatchObject({ line: 'sent', result: 'not-back' });
    expect(made.deps.warned).toEqual([
      'The worker alpha did not start again: the worker alpha has a live pane already: %3. No pane starts. ' +
        'Look at the pane in tmux. End it, then run "factory worker resume alpha" to try again.',
    ]);
    expect(made.deps.noted).toEqual(['1 of 1: alpha is not back.']);
  });
});

describe('the one look that the launches of a recovery share', () => {
  const waited = (made: Made): number => made.deps.sleeps.reduce((total, ms) => total + ms, 0);

  it('confirms a slow worker', async () => {
    const made = await make({ program: does(['SessionStart', 'UserPromptSubmit'], 15) });
    await busy(made, 'alpha');
    const result = await run(made, await claimed(made, ['alpha']));
    expect(result.report.resumed).toEqual(['alpha']);
    expect(waited(made)).toBe(15_000);
    expect(made.deps.noted).toEqual(['1 of 1: alpha is back. It was busy and got the line to continue.']);
    expect(made.deps.warned).toEqual([]);
  });

  it('ends after 30 seconds in total, and starts no second pane', async () => {
    const made = await make({ program: () => undefined });
    await busy(made, ...IDS);
    const result = await run(made, await claimed(made));
    // Each launch waits 10 seconds for its own session, and then all of them share 30 seconds.
    expect(waited(made)).toBe(60_000);
    expect(splits(made)).toBe(3);
    expect(result.report.failed).toEqual([...IDS]);
    expect(made.deps.noted).toEqual(['1 of 3: alpha is not back.', '2 of 3: beta is not back.', '3 of 3: gamma is not back.']);
    expect(made.deps.warned).toHaveLength(3);
    expect(made.deps.warned[0]).toContain('The worker alpha did not start again: resume not confirmed');
    expect(Object.values(rowsBy(made)).map((row) => [row.line, row.result])).toEqual(Array(3).fill(['sent', 'not-back']));
  });

  it('does not say that a session got the line when no event proves it', async () => {
    const made = await make();
    await busy(made, 'alpha');
    const result = await run(made, await claimed(made, ['alpha']));
    expect(waited(made)).toBe(40_000);
    expect(result.report.resumed).toEqual(['alpha']);
    expect(made.deps.noted).toEqual([
      '1 of 1: alpha is back. It was busy. Its launch had the line to continue, and no event shows that it arrived.',
    ]);
    expect(made.deps.warned).toEqual([]);
  });

  it.each([
    ['a dialog', 'permission', 'dialog', 'alpha waits at a dialog in'],
    ['the folder question', 'trust', 'folder trust question', 'alpha waits at a question in'],
  ] as const)('ends at once when only %s is left, names it with its pane and types nothing', async (_name, screen, words, line) => {
    const made = await make({ program: () => undefined, tmux: { newPaneScreen: recordedScreen(screen) } });
    await busy(made, 'alpha');
    const result = await run(made, await claimed(made, ['alpha']));
    const pane = paneOf(made, 'alpha');
    expect(waited(made)).toBe(10_000);
    expect(result).toMatchObject({ report: { failed: ['alpha'] }, waits: ['alpha'] });
    expect(made.deps.noted).toEqual([`1 of 1: ${line} ${pane}. Answer it there.`]);
    expect(made.deps.warned).toEqual([expect.stringContaining(words)]);
    expect(made.deps.warned[0]).toContain(pane);
    expect(rowsBy(made)['alpha']?.result).toBe('waits');
    expect(made.tmux.commands().filter((command) => command.startsWith('send-keys'))).toEqual([]);
  });

  it('gives a new conversation that a later look confirms the result new, with its one warning', async () => {
    const made = await make({ unsaved: [SESSION['alpha'] ?? ''] });
    // The only line shows a start with no prompt, so a new conversation starts.
    made.deps.files.delete(`${layoutOf(HOME).heartbeatDir}/${SESSION['alpha']}`);
    must(await writeLastSeen(made.deps, HOME, SESSION['alpha'] ?? '', lastEventOf(false), 'alpha'));
    const claim = await claimed(made, ['alpha']);
    let failures = 1;
    // tmux does not answer the first read of the new pane, so only a later look can confirm it.
    const slow: Made = { ...made, deps: { ...made.deps, run: async (command, args, options) => {
      if (args[0] !== 'display-message' || splits(made) === 0 || failures === 0) return made.deps.run(command, args, options);
      failures -= 1;
      return failure('tmux did not answer');
    } } };
    const result = await run(slow, claim);
    expect(failures).toBe(0);
    expect(result.report).toEqual({ resumed: [], started: ['alpha'], skipped: [], failed: [] });
    expect(rowsBy(made)['alpha']).toMatchObject({ session_id: null, result: 'new' });
    expect(made.deps.noted).toEqual(['1 of 1: alpha started with a new conversation.']);
    expect(made.deps.warned).toEqual([
      expect.stringContaining('Claude Code saves none before the first prompt.'),
      expect.stringContaining('If a folder question appears'),
    ]);
  });

  it('prints a warning of a launch one time when a later look proves its line', async () => {
    const started = does(['SessionStart']);
    const worked = does(['UserPromptSubmit'], 15);
    const made = await make({ program: async (wait) => { await started(wait); await worked(wait); }, tmux: { failing: 'select-layout' } });
    await busy(made, 'alpha');
    await run(made, await claimed(made, ['alpha']));
    expect(made.deps.noted).toEqual(['1 of 1: alpha is back. It was busy and got the line to continue.']);
    expect(made.deps.warned).toEqual([expect.stringContaining('are not tiled')]);
  });

  it('gives a worker whose pane ends no further wait', async () => {
    const made = await make({ program: endsPane });
    const result = await run(made, await claimed(made, ['alpha']));
    expect(waited(made)).toBe(1_000);
    expect(result.report.failed).toEqual(['alpha']);
    expect(rowsBy(made)['alpha']?.result).toBe('not-back');
  });
});

describe('a recovery with no record', () => {
  it('launches each worker with no line, and stores nothing', async () => {
    const made = await make();
    await busy(made, ...IDS);
    const result = await run(made, null);
    expect(result.report.resumed).toEqual([...IDS]);
    expect(promptsOf(made)).toEqual({ alpha: false, beta: false, gamma: false });
    expect(made.deps.files.has(RECORD)).toBe(false);
    expect(made.deps.noted).toEqual([
      '1 of 3: alpha is back. It was busy. It got no line in this run.',
      '2 of 3: beta is back. It was busy. It got no line in this run.',
      '3 of 3: gamma is back. It was busy. It got no line in this run.',
    ]);
  });

  it('prints the warnings of the failed launches after the other warnings of the run', async () => {
    const made = await make({ program: endsPaneFor(SESSION['alpha'] ?? ''), unsaved: [SESSION['beta'] ?? ''] });
    await run(made, null);
    expect(made.deps.warned).toEqual([
      expect.stringContaining('Claude Code saves none before the first prompt.'),
      expect.stringContaining('If a folder question appears'),
      expect.stringContaining('The worker alpha did not start again'),
    ]);
  });
});

describe('the facts of the coordinator', () => {
  it('are its line, its counts and no hold word, with the id of the node', async () => {
    const made = await make();
    seedConversations(made.deps, COORDINATOR_SESSION);
    must(await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION));
    must(await writeLastSeen(made.deps, HOME, COORDINATOR_SESSION, lastEventOf(true), NODE));
    const counts = { command: 0, monitor: 1, agent: 0, wakeup: 0, other: 0 };
    must(await writeBackground(made.deps, HOME, { marker: NODE, worker: null }, COORDINATOR_SESSION, counts));
    const { facts, warnings } = await readSessionFacts(made.deps, { home: HOME, role: 'coordinator', id: NODE });
    expect(warnings).toEqual([]);
    expect(facts).toMatchObject({
      role: 'coordinator', stopped: false, hold: { kind: 'hold', hold: 'none' }, counts: { counts },
      conversation: { kind: 'line', sessionId: COORDINATOR_SESSION },
    });
  });
});
