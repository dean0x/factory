import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { activeMachine, env, files, roleText, schemaIds, stateLock, tmuxNames, type HookEvent } from '../../src/names.js';
import { STATE_GITIGNORE } from '../../src/state/files.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeCoordinatorSession, writeLastSeen } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { claudeFileText, olderClaudeFileText, noSetupTexts, workerFileText } from '../helpers/blocks.js';
import {
  createFakeDeps,
  exited,
  registerRoot,
  withFailingWrites,
  withFsWatch,
  type FakeDeps,
  type FetchHandler,
  type RunCall,
} from '../helpers/fake-deps.js';
import { CLAUDE_ENV, conversationFile, lastEventOf, seedConversations } from '../helpers/conversation.js';
import { DEFAULT_GIT_VERSION, gitHandler, withoutStateWords } from '../helpers/git-fake.js';
import { psPanes } from '../helpers/ps-fake.js';
import { captureSink } from '../helpers/sink.js';
import { runReboot, runRestart, runShutdown } from '../helpers/package-registry.js';
import { seedFaultySetup, seedSetupText } from '../helpers/role-delivery.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { expectShortOutput, plainText } from '../helpers/short-output.js';
import { HOME, NODE, workerPane } from '../helpers/slot-fixture.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { endsPane, startsSessions, withProgram, type Program } from '../helpers/worker-program.js';

const STATE_DIR = `${HOME}/.factory`;
const RUNTIME_DIR = `${STATE_DIR}/state`;
const MACHINE_ID_FILE = `${RUNTIME_DIR}/machine-id`;
const MARK_FILE = `${STATE_DIR}/active-machine.json`;
const COORDINATOR = `${HOME}/coordinator`;
/** A tracked instruction file goes to every receiver of the root, so the root checks warn about it. */
const SHARED_RULES = 'AGENTS.md';
const SETTINGS_FILE = `${COORDINATOR}/.claude/settings.local.json`;
const COPIES = `${HOME}/work-copies/web`;
const OWN_SETTINGS = `${JSON.stringify(ownSettingsEntries, null, 2)}\n`;
const OWN_MACHINE = '00000000-0000-4000-8000-000000000001';
const OTHER_MACHINE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_HOME = '/w/other-factory';
const PROXY_URL = 'http://127.0.0.1:8080/secret-path';
const SECOND_PROXY_URL = 'http://127.0.0.1:8081/second-path';

const IDS = ['alpha', 'beta', 'gamma'] as const;
type Id = (typeof IDS)[number];

const SESSION: Readonly<Record<Id, string>> = {
  alpha: '0b9f3c1e-5d2a-4e7b-9c10-a1b2c3d4e5f6',
  beta: 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd',
  gamma: 'c5b3e4f6-3d4e-4f70-8b12-34567890bcde',
};
const PID: Readonly<Record<Id, number>> = { alpha: 4101, beta: 4102, gamma: 4103 };
const PANE: Readonly<Record<Id, string>> = { alpha: '%10', beta: '%11', gamma: '%12' };
/** The session id in the pointer of the coordinator. */
const COORDINATOR_SESSION = '0b6c1f9e-2d3a-4b5c-8d7e-9f0a1b2c3d4e';
const byResume: Readonly<Record<string, string>> = Object.fromEntries(IDS.map((id) => [SESSION[id], id]));

/** The remedy of a reboot that fails after the first stop, before the session ends, and after it ends. */
const REBOOT_AGAIN = 'Fix the fault. Then run "factory reboot" again: it starts the stopped workers again.';
const START_AFTER_END = 'The session is ended. Fix the fault, then run "factory start": it starts the session and resumes the workers.';

/** A coordinator file with a marker line that can not be read. */
const BROKEN_MARKER = '<!-- factory:begin coordinator broken -->\n';

/** A settings file that can not get the hooks. */
const BAD_SETTINGS = '[]';

interface WorkerSpec {
  /**
   * `live` (default): a pane that runs. `dead`: its program ended. `none`: no pane. `forged`: a pane with the mark that the launch
   * did not make. `view`: a live pane in the view window, where no summon put it.
   */
  readonly pane?: 'live' | 'dead' | 'none' | 'forged' | 'view';
  /** The last event of the line. Default: Stop (the session waits at the prompt). Null: no pointer and no line. */
  readonly event?: HookEvent | null;
  /** The session marker of the line. Null: none. Default: the id of the worker. */
  readonly marker?: string | null;
  /** The text of the settings file of the work copy. */
  readonly settings?: string;
}

interface Setup {
  /** The start of the process of each pane. Default: long before every event. Undefined: the process is gone. */
  readonly startOf?: (pid: number) => number | undefined;
  /** The workers that have a record, with their panes. Default: alpha, beta and gamma, all live and idle. */
  readonly workers?: Readonly<Partial<Record<Id, WorkerSpec>>>;
  /** The tmux sessions. Default: the session of the node, with the home of the fixture. */
  readonly sessions?: TmuxFixture['sessions'];
  /** True: the pointer of the coordinator holds a session id that the coordinator may resume. Default: no pointer. */
  readonly coordinatorResumes?: boolean;
  /** The sessions whose conversation is not on disk. Default: each known session has one. */
  readonly unsaved?: readonly string[];
  /** Panes of other sessions of the fixture. */
  readonly otherPanes?: readonly PaneFixture[];
  /** The command runs in this pane of the session: the pane of the coordinator, the board pane, or the pane of a worker. Default: outside the session. */
  readonly from?: 'coordinator' | 'board' | Id;
  readonly config?: FactoryConfig;
  readonly claudeFile?: string;
  readonly hookSettings?: string;
  /** The paths that git tracks in the home. Default: none. */
  readonly tracked?: readonly string[];
  readonly links?: Readonly<Record<string, string>>;
  /** The mark of the active machine: of this machine, or of another one. Default: no mark. */
  readonly mark?: 'own' | 'other';
  readonly fetch?: FetchHandler;
  /** The process of this worker, or of the coordinator, does not end after TERM. */
  readonly stuck?: Id | 'coordinator';
  /** True: the program of the coordinator pane has ended, and the pane stays. */
  readonly endedCoordinator?: boolean;
  /** The exit code of the commit in the state repo. Default: 0. */
  readonly commitExit?: number;
  /** The exit code of the list of the config scopes of the state repo. Default: 0. Git older than 2.26 exits with 129. */
  readonly configListExit?: number;
  /** What `git --version` prints. Default: a git that is new enough. */
  readonly gitVersion?: string;
  /** False: git has no user.name and user.email. Default: true. */
  readonly identity?: boolean;
  /** The first word of a tmux command that fails with exit code 1, for example `kill-session`. */
  readonly failing?: string;
  /** What the program of a new pane does. Default: each resume starts the session of its worker. */
  readonly program?: Program;
  /** The text that a capture of the screen of each new worker pane prints. Default: empty. */
  readonly newPaneScreen?: string;
  readonly coordinatorScreen?: string;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  /** The id of the coordinator pane. */
  readonly coordinator: string;
  /** The process id of the coordinator pane, or undefined when no session runs. */
  readonly coordinatorPid: number | undefined;
  /**
   * What happened, in order: `tmux <command>`, `git <subcommand>`, `terminate <pid>`, `write <path>` (an atomic write, or the
   * rename that ends a write through a temporary file) and `warn` (a warning printed at once).
   */
  readonly events: string[];
}

const answers: FetchHandler = () => ok({ status: 200 });

const gitAnswer = (setup: Setup, { handler } = gitHandler({
  saves: { [STATE_DIR]: setup.mark === undefined ? {} : {
    files: { [files.activeMachine]: markText(setup.mark === 'own' ? OWN_MACHINE : OTHER_MACHINE) },
  } },
})) => (call: RunCall) => {
  const commitExit = setup.commitExit ?? 0;
  const identity = setup.identity ?? true;
  if (call.args.length === 1 && call.args[0] === '--version') return exited(0, setup.gitVersion ?? DEFAULT_GIT_VERSION);
  const command = withoutStateWords(call.args).slice(2).join(' ');
  if (call.args[1] === STATE_DIR) {
    if (command === 'config user.name' || command === 'config user.email') return identity ? exited(0, 'Git User\n') : exited(1);
    if (command.startsWith('config --list') && setup.configListExit !== undefined) return exited(setup.configListExit, '', 'error: unknown option');
    if (commitExit !== 0 && command.startsWith('update-ref ')) return exited(commitExit);
    return handler(call);
  }
  if (command === 'rev-parse --is-inside-work-tree --show-prefix') return exited(0, 'true\n\n');
  if (command === 'ls-files -z') return exited(0, (setup.tracked ?? []).map((path) => `${path}\0`).join(''));
  if (call.args[2] === 'check-ignore') return exited(0);
  return exited(128, '', 'fatal: not a git repository\n');
};

/** The subcommand of a git call: the first word after `-C <folder>` that is neither an option nor the value of `-c`. */
const subcommandOf = (call: RunCall): string => {
  const words = call.args.slice(2);
  return words.find((word, index) => !word.startsWith('-') && words[index - 1] !== '-c') ?? '';
};

const paneOf = (id: Id, spec: WorkerSpec): readonly PaneFixture[] => {
  const kind = spec.pane ?? 'live';
  if (kind === 'none') return [];
  return [
    workerPane(id, {
      id: PANE[id],
      pid: PID[id],
      dead: kind === 'dead',
      ...(kind === 'forged' ? { command: [] } : {}),
      ...(kind === 'view' ? { window: tmuxNames.windowView } : {}),
    }),
  ];
};

const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
  if (!result.ok) throw new Error(result.error?.message ?? 'the seed failed');
};

const markText = (machine: string): string =>
  `${JSON.stringify({
    [activeMachine.keys.schema]: schemaIds.activeMachine,
    [activeMachine.keys.machine]: machine,
    [activeMachine.keys.at]: '2029-12-31T10:00:00.000Z',
  })}\n`;

const seedWorker = async (deps: FakeDeps, id: Id, spec: WorkerSpec, prompted: boolean): Promise<void> => {
  must(await writeWorkerRecord(deps, HOME, { id, project: 'web', workCopy: `${COPIES}/${id}`, branch: `worker/${id}` }));
  deps.seedDir(`${COPIES}/${id}`);
  deps.seed(`${COPIES}/${id}/.claude/settings.local.json`, spec.settings ?? `${JSON.stringify(ownSettingsEntries, null, 2)}\n`);
  if (spec.event === null) return;
  deps.seed(workerPathsOf(HOME, id).lastSessionFile, `${SESSION[id]}\n`);
  const marker = spec.marker === undefined ? id : spec.marker;
  must(await writeLastSeen(deps, HOME, SESSION[id], spec.event === undefined ? lastEventOf(prompted) : { kind: 'event', event: spec.event }, marker === null ? undefined : marker));
};

/** A factory folder with a running session, the three workers of the setup, and the files that the checks of `start` read. */
const make = async (setup: Setup = {}): Promise<Made> => {
  const specs = setup.workers ?? { alpha: {}, beta: {}, gamma: {} };
  const sessions = setup.sessions ?? { [NODE]: HOME };
  const worked = IDS.filter((id) => id in specs);
  const panes = NODE in sessions ? worked.flatMap((id) => paneOf(id, specs[id] ?? {})) : [];
  const { handler, log } = tmuxHandler({
    sessions,
    panes: [...panes, ...(setup.otherPanes ?? [])],
    ...(setup.failing === undefined ? {} : { failing: setup.failing }),
    ...(setup.endedCoordinator === true ? { endedCoordinators: [NODE] } : {}),
    ...(setup.newPaneScreen === undefined ? {} : { newPaneScreen: setup.newPaneScreen }),
    ...(setup.coordinatorScreen === undefined ? {} : { coordinatorScreen: setup.coordinatorScreen }),
  });
  // The fixture makes the panes of the session after the panes with an id: the coordinator pane comes first among them, then the board pane.
  const coordinator = `%${Math.max(-1, ...panes.map((pane) => Number((pane.id ?? '%-1').slice(1)))) + 1}`;
  const board = `%${Number(coordinator.slice(1)) + 1}`;
  const coordinatorPid = log.panes().find((pane) => pane.id === coordinator)?.pid;
  const callerPane = (pane: 'coordinator' | 'board' | Id): string => {
    if (pane === 'coordinator') return coordinator;
    return pane === 'board' ? board : PANE[pane];
  };
  const from = setup.from === undefined ? {} : { TMUX_PANE: callerPane(setup.from) };
  const git = gitAnswer(setup);
  const events: string[] = [];
  const base = createFakeDeps({
    cwd: '/w',
    os: 'darwin',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state', ...CLAUDE_ENV, ...from },
    run: (call) => {
      if (call.command === 'git') {
        events.push(`git ${subcommandOf(call)}`);
        return git(call);
      }
      if (call.command === 'ps') return psPanes(setup.startOf)(call);
      events.push(`tmux ${call.args[0]}`);
      return handler(call);
    },
    fetch: setup.fetch ?? answers,
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  const stuckProcess = (): number | undefined => {
    if (setup.stuck === undefined) return undefined;
    return setup.stuck === 'coordinator' ? coordinatorPid : PID[setup.stuck];
  };
  const stuckPid = stuckProcess();
  const deps: FakeDeps = {
    ...base,
    fs: {
      ...base.fs,
      writeTextAtomic: (path, text, within, mode) => {
        events.push(`write ${path}`);
        return base.fs.writeTextAtomic(path, text, within, mode);
      },
      rename: (from, to) => {
        events.push(`write ${to}`);
        return base.fs.rename(from, to);
      },
    },
    terminate: (pid) => {
      events.push(`terminate ${pid}`);
      return base.terminate(pid);
    },
    isRunning: (pid) => (pid === stuckPid ? ok(true) : base.isRunning(pid)),
    warn: (message) => {
      events.push('warn');
      base.warn(message);
    },
  };
  for (const tool of ['tmux', 'claude']) deps.seed(`/bin/${tool}`, '');
  deps.seedDir(`${STATE_DIR}/.git`);
  deps.seedDir(RUNTIME_DIR);
  const config = setup.config ?? sampleConfig();
  seedConfig(deps, HOME, config);
  deps.seed(layoutOf(HOME).stateGitignoreFile, STATE_GITIGNORE);
  deps.seed(layoutOf(HOME).workerMd, workerFileText(config, noSetupTexts));
  deps.seedDir(COORDINATOR);
  deps.seed(`${COORDINATOR}/CLAUDE.md`, setup.claudeFile ?? claudeFileText(config));
  deps.seed(SETTINGS_FILE, setup.hookSettings ?? OWN_SETTINGS);
  for (const project of config.recipe.projects) deps.seedDir(`${HOME}/${project.path}`);
  registerRoot(deps, HOME, config.core.node.id);
  for (const id of worked) await seedWorker(deps, id, specs[id] ?? {}, setup.unsaved?.includes(SESSION[id]) !== true);
  seedConversations(deps, ...[...Object.values(SESSION), COORDINATOR_SESSION].filter((id) => setup.unsaved?.includes(id) !== true));
  if (setup.coordinatorResumes === true) {
    must(await writeCoordinatorSession(deps, HOME, COORDINATOR_SESSION));
    must(await writeLastSeen(deps, HOME, COORDINATOR_SESSION, lastEventOf(setup.unsaved?.includes(COORDINATOR_SESSION) !== true), NODE));
  }
  if (setup.mark !== undefined) {
    deps.seed(MACHINE_ID_FILE, `${OWN_MACHINE}\n`);
    deps.seed(MARK_FILE, markText(setup.mark === 'own' ? OWN_MACHINE : OTHER_MACHINE));
  }
  deps.warned.splice(0);
  events.splice(0);
  return { deps: withProgram(deps, log, setup.program ?? startsSessions(HOME, byResume)), tmux: log, coordinator, coordinatorPid, events };
};

const withProxy = (onFail: 'stop' | 'direct' = 'stop'): FactoryConfig => {
  const config = sampleConfig();
  return {
    ...config,
    core: {
      ...config.core,
      proxies: [{ id: 'local', base_url: PROXY_URL, health: '/health', on_fail: onFail }],
      session: { ...config.core.session, proxy: 'local' },
    },
  };
};

/** The proxy of the session, and a second proxy for the worker beta only. */
const withWorkerProxy = (): FactoryConfig => {
  const config = withProxy();
  return {
    ...config,
    core: {
      ...config.core,
      proxies: [...config.core.proxies, { id: 'second', base_url: SECOND_PROXY_URL, health: '/health', on_fail: 'stop' }],
      workers: { beta: { proxy: 'second' } },
    },
  };
};

/** The second proxy does not answer. The proxy of the session does. */
const secondProxyDown: FetchHandler = (url) => (url.startsWith(SECOND_PROXY_URL) ? failure('no answer') : ok({ status: 200 }));

const shutdown = (made: Made) => runShutdown(made.deps, { home: HOME });
const restart = (made: Made, id: string) => runRestart(made.deps, { home: HOME, words: [id] });
const reboot = (made: Made) => runReboot(made.deps, { home: HOME });

const succeeded = async (run: Promise<CliResult<CommandOutput>>): Promise<CommandOutput> => {
  const result = await run;
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const failed = async (run: Promise<CliResult<CommandOutput>>): Promise<CliError> => {
  const result = await run;
  if (result.ok) throw new Error(`the command should have failed, it gave ${JSON.stringify(result.value.json)}`);
  return result.error;
};

const textOf = (output: CommandOutput): string => output.lines.map((line) => line.text).join('\n');

/** The line of the session of a worker holds no event, only a percent: the state of the session is not known. */
const seedLineWithoutEvent = (deps: FakeDeps, id: Id): void => {
  const line = {
    schema: schemaIds.lastSeen,
    session_id: SESSION[id],
    event: null,
    event_at: null,
    context_pct: 40,
    pct_at: '2030-01-02T03:04:05.678Z',
    session_marker: id,
  };
  deps.seed(`${layoutOf(HOME).heartbeatDir}/${SESSION[id]}`, `${JSON.stringify(line)}\n`);
};

const countOf = (made: Made, word: string): number => made.tmux.commands().filter((command) => command.startsWith(word)).length;

/** The lists of the panes of the session that a command reads: the calls of `list-panes` that print the pid of a pane. */
const paneLists = (made: Made): number =>
  made.tmux.commands().filter((command) => command.startsWith('list-panes') && command.includes('#{pane_pid}')).length;

/** The panes that carry a worker mark, in the order of their making. */
const workerPanes = (made: Made) => made.tmux.panes().filter((pane) => pane.session === NODE && pane.options[tmuxNames.optionWorker] !== undefined);

/** The session id that each worker pane resumes, by worker. */
const resumesOf = (made: Made): Record<string, string | undefined> =>
  Object.fromEntries(
    workerPanes(made).map((pane) => {
      const at = pane.command.indexOf('--resume');
      return [pane.options[tmuxNames.optionWorker] ?? '', at < 0 ? undefined : pane.command[at + 1]];
    }),
  );

/** The proxy base URL that the command of each worker pane sets, by worker. A pane with no such word has none. */
const baseUrlsOf = (made: Made): Record<string, string | undefined> => {
  const prefix = `${env.proxyBaseUrl}=`;
  return Object.fromEntries(
    workerPanes(made).map((pane) => [
      pane.options[tmuxNames.optionWorker] ?? '',
      pane.command.find((word) => word.startsWith(prefix))?.slice(prefix.length),
    ]),
  );
};

/** Nothing stopped: no signal, no pane closed, no session ended. */
const expectNothingStopped = (made: Made): void => {
  expect(made.deps.terminated).toEqual([]);
  expect(countOf(made, 'kill-pane')).toBe(0);
  expect(countOf(made, 'kill-session')).toBe(0);
};

describe('folder workers through the command', () => {
  const FOLDER = '/owner/work';
  const USER_CLAUDE = '/owner/.claude';
  const REAL_CLAUDE = '/private-config/.claude';
  const MOVED_CLAUDE = '/claude';
  const OTHER_COPY = `${OTHER_HOME}/work-copies/web/other`;
  const seedFolder = (deps: FakeDeps, folder: string): void => {
    deps.seed(workerPathsOf(HOME, 'beta').recordFile, JSON.stringify({
      schema: schemaIds.workerRecord, id: 'beta', folder, created_at: deps.now().toISOString(),
    }));
  };
  const withFolder = async (
    command: string, links?: Readonly<Record<string, string>>, newPaneScreen?: string, unsaved: readonly string[] = [], failing?: string,
  ) => {
    const workers = { alpha: {}, beta: { pane: command === 'worker' ? 'none' : 'live' } } as const;
    const made = await make({
      workers,
      unsaved,
      ...(failing === undefined ? {} : { failing }),
      ...(command === 'start' ? { sessions: {} } : {}),
      ...(links === undefined ? {} : { links }),
      ...(newPaneScreen === undefined ? {} : { newPaneScreen, program: async () => {} }),
    });
    made.deps.seedDir(USER_CLAUDE);
    made.deps.seed(`${FOLDER}/.claude/settings.local.json`, OWN_SETTINGS);
    seedFolder(made.deps, FOLDER);
    return { ...made, deps: { ...made.deps, env: { ...made.deps.env, HOME: '/owner' } } };
  };
  /** The files and folders outside the factory folder of the test: a refused launch changes none of them. */
  const outsideOf = (deps: FakeDeps) => [...deps.files, ...[...deps.dirs].map((path) => [path, null] as const)]
    .filter(([path]) => ['/owner', '/claude', '/private-config', '/moved-config', '/alias', OTHER_HOME]
      .some((root) => path === root || path.startsWith(`${root}/`)));
  const paneOfWorker = (made: Made, id: string) => workerPanes(made).find((pane) => pane.options[tmuxNames.optionWorker] === id);
  const run = async (deps: FakeDeps, words: readonly string[]) => {
    const sink = captureSink();
    const code = await runCli([...words, '--home', HOME], deps, sink);
    return { code, text: sink.errors.join('') + '\n' + deps.warned.join('\n') };
  };
  describe.each([{ words: ['worker', 'stop', 'beta'] }, { words: ['shutdown'] }, { words: ['dismiss', 'beta', '--yes'] }])('$words', ({ words }) => {
    it.each([
      { name: 'is gone', folder: FOLDER },
      { name: 'became a link', folder: '/alias', links: { '/alias': FOLDER } },
      { name: 'now holds the Claude Code folder', folder: '/owner' },
    ])('ends the session of a worker whose folder $name, and changes nothing outside', async ({ name, folder, links }) => {
      const made = await withFolder('stop', links);
      seedFolder(made.deps, folder);
      if (name === 'is gone') await made.deps.fs.remove(FOLDER);
      const before = outsideOf(made.deps);
      const result = await run(made.deps, words);
      expect(result.code, result.text).toBe(0);
      expect(paneOfWorker(made, 'beta')).toBeUndefined();
      expect(outsideOf(made.deps)).toEqual(before);
    });
  });

  describe.each([['worker', 'resume', 'beta'], ['restart', 'beta'], ['reboot'], ['start']].map((words) => ({ words })))('$words', ({ words }) => {
    it.each([
      { name: 'a relative path', folder: 'owner/work', code: 4, reason: 'absolute' },
      { name: 'an unclean path', folder: `${FOLDER}/.`, code: 4, reason: 'absolute' },
      { name: 'a missing folder', folder: FOLDER, code: 1, reason: 'not a folder' },
      { name: 'a file in place of the folder', folder: FOLDER, code: 1, reason: 'not a folder' },
      { name: 'a linked parent', folder: '/alias/work', links: { '/alias': '/owner' }, code: 4, reason: FOLDER },
      { name: 'a linked folder', folder: '/alias', links: { '/alias': FOLDER }, code: 4, reason: FOLDER },
      { name: 'the factory folder', folder: HOME, code: 4, reason: 'it is or holds the factory folder' },
      { name: 'the parent of the factory folder', folder: '/w', code: 4, reason: 'it is or holds the factory folder' },
      { name: 'the setup folder', folder: `${HOME}/setup`, code: 4, reason: 'it is a reserved part of the factory folder' },
      { name: 'the state folder', folder: STATE_DIR, code: 4, reason: 'it is a reserved part of the factory folder' },
      { name: 'the coordinator folder', folder: COORDINATOR, code: 4, reason: 'it is a reserved part of the factory folder' },
      { name: 'a work copy', folder: `${COPIES}/alpha`, code: 4, reason: 'it is a reserved part of the factory folder' },
      { name: 'another factory work copy', folder: OTHER_COPY, code: 4, reason: OTHER_HOME },
      { name: 'the user Claude folder', folder: USER_CLAUDE, code: 4, reason: 'Claude Code' },
      { name: 'the parent of the user Claude folder', folder: '/owner', code: 4, reason: 'Claude Code' },
      { name: 'the parent of the real user Claude folder', folder: '/private-config', links: { [USER_CLAUDE]: REAL_CLAUDE }, code: 4, reason: REAL_CLAUDE },
      { name: 'the moved Claude folder', folder: `${MOVED_CLAUDE}/nested`, code: 4, reason: 'Claude Code' },
      { name: 'the real path of the moved Claude folder', folder: '/moved-config', links: { [MOVED_CLAUDE]: '/moved-config' }, code: 4, reason: 'Claude Code' },
      { name: 'a dead link at the user Claude folder', folder: FOLDER, links: { [USER_CLAUDE]: '/gone/config' }, dead: USER_CLAUDE, code: 4, reason: USER_CLAUDE },
      { name: 'a dead link at the moved Claude folder', folder: FOLDER, links: { [MOVED_CLAUDE]: '/gone/config' }, dead: MOVED_CLAUDE, code: 4, reason: MOVED_CLAUDE },
    ])('refuses $name and starts no pane for it', async ({ name, folder, links, dead, code, reason }) => {
      const made = await withFolder(words[0] ?? '', links);
      made.deps.seedDir(REAL_CLAUDE);
      made.deps.seedDir(folder);
      made.deps.seed(`${OTHER_HOME}/factory.yaml`, '');
      registerRoot(made.deps, OTHER_HOME, 'other');
      seedFolder(made.deps, folder);
      if (name === 'a missing folder') await made.deps.fs.remove(folder);
      if (name === 'a file in place of the folder') made.deps.seed(folder, 'not a folder');
      if (dead !== undefined) await made.deps.fs.remove(dead);
      const before = outsideOf(made.deps);
      const result = await run(made.deps, words);
      expect(outsideOf(made.deps)).toEqual(before);
      expect(result.code, result.text).toBe(words[0] === 'start' ? 0 : code);
      expect(result.text).toContain('worker beta');
      expect(result.text).toContain(folder);
      expect(result.text.toLowerCase()).toContain(reason.toLowerCase());
      const remedy = words[0] === 'reboot' ? 'dismiss beta' : words[0] === 'restart' ? 'restart beta' : 'worker resume beta';
      expect(result.text).toContain(`factory ${remedy}`);
      expectNothingStopped(made);
      if (words[0] === 'start') {
        expect(made.deps.warned.filter((warning) => warning.includes('worker beta'))).toHaveLength(1);
        expect(workerPanes(made).map((pane) => pane.cwd)).toEqual([`${COPIES}/alpha`]);
      } else {
        expect(countOf(made, 'split-window')).toBe(0);
      }
    });
  });

  it('names the two ways out one time when a reboot finds that the folder is gone', async () => {
    const made = await withFolder('reboot');
    await made.deps.fs.remove(FOLDER);
    const result = await run(made.deps, ['reboot']);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain('Restore the folder. Or run "factory dismiss beta". Then run "factory reboot" again.');
    expectNothingStopped(made);
  });

  const BETA_SETTINGS = `${FOLDER}/.claude/settings.local.json`;
  const WAY_OUT = 'Or run "factory dismiss beta". Then run "factory reboot" again.';
  it.each([
    { command: ['reboot'], name: 'is not JSON', code: 1, hint: `Fix the file, or move it away. ${WAY_OUT}` },
    { command: ['reboot'], name: 'is a link', code: 4, hint: `Replace the link with a real file. ${WAY_OUT}` },
    { command: ['reboot'], name: 'is a folder', code: 1, hint: `Check the settings file. ${WAY_OUT}` },
    { command: ['restart', 'beta'], name: 'is not JSON', code: 1, hint: 'Fix the file, or move it away. Then run "factory restart beta" again.' },
    { command: ['restart', 'beta'], name: 'is a link', code: 4, hint: 'Replace the link with a real file. Then run "factory restart beta" again.' },
  ])('names the worker when $command finds that the settings file $name', async ({ command, name, code, hint }) => {
    const made = await withFolder(command[0] ?? '', name === 'is a link' ? { [BETA_SETTINGS]: '/owner/other.json' } : undefined);
    if (name === 'is not JSON') made.deps.seed(BETA_SETTINGS, 'not JSON\n');
    if (name === 'is a folder') {
      await made.deps.fs.remove(BETA_SETTINGS);
      made.deps.seedDir(BETA_SETTINGS);
    }
    const before = outsideOf(made.deps);
    const result = await run(made.deps, command);
    expect(result.code, result.text).toBe(code);
    expect(result.text).toContain(`cannot use the folder ${FOLDER} of the worker beta: `);
    expect(result.text).toContain(BETA_SETTINGS);
    expect(result.text).toContain(hint);
    expect(result.text.split('Then run')).toHaveLength(2);
    expect(outsideOf(made.deps)).toEqual(before);
    expectNothingStopped(made);
    expect(countOf(made, 'split-window')).toBe(0);
  });

  it('keeps the text of a settings fault of a worker with a work copy', async () => {
    const made = await withFolder('reboot');
    made.deps.seed(`${COPIES}/alpha/.claude/settings.local.json`, 'not JSON\n');
    const result = await run(made.deps, ['reboot']);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain('Fix the file, or move it away. Then run "factory reboot" again.');
    expect(result.text).not.toMatch(/cannot use the folder|factory dismiss/);
    expectNothingStopped(made);
  });

  it('names the kept settings in full sentences when a restart starts no pane', async () => {
    const made = await withFolder('restart', undefined, undefined, [], 'split-window');
    made.deps.seed(`${FOLDER}/.claude/settings.local.json`, JSON.stringify({ statusLine: { type: 'command', command: 'my-line' } }));
    const result = await run(made.deps, ['restart', 'beta']);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toMatch(/A copy of the file is in \S+-claude-settings-worker-beta\.json\. \S/);
    expect(result.text).not.toContain('.json..');
  });

  it.each(['worker', 'restart', 'reboot', 'start'])('starts the worker in its folder with %s', async (command) => {
    const made = await withFolder(command);
    const words = command === 'worker' ? [command, 'resume', 'beta'] : command === 'restart' ? [command, 'beta'] : [command];
    const result = await run(made.deps, words);
    expect(result.code, result.text).toBe(0);
    expect(paneOfWorker(made, 'beta')?.cwd).toBe(FOLDER);
    expect(resumesOf(made).beta).toBe(SESSION.beta);
    if (command === 'reboot' || command === 'start') {
      // The copy worker starts again as before: in its work copy, with its own conversation.
      expect(paneOfWorker(made, 'alpha')?.cwd).toBe(`${COPIES}/alpha`);
      expect(resumesOf(made).alpha).toBe(SESSION.alpha);
    } else {
      // The command names one worker: the pane of the copy worker stays.
      expect(paneOfWorker(made, 'alpha')?.id).toBe(PANE.alpha);
      expect(made.deps.terminated).not.toContain(PID.alpha);
    }
  });

  it.each(['reboot', 'start'])('starts a new conversation for a folder worker with no prompt yet with %s', async (command) => {
    const made = await withFolder(command, undefined, undefined, [SESSION.beta]);
    const result = await run(made.deps, [command]);
    expect(result.code, result.text).toBe(0);
    expect(paneOfWorker(made, 'beta')?.cwd).toBe(FOLDER);
    expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha, beta: undefined });
    expect(result.text).toContain(`holds no conversation ${SESSION.beta}`);
  });

  it.each(['reboot', 'start'])('keeps the id of the lost conversation of a folder worker with %s, and says it in one line', async (command) => {
    const made = await withFolder(command);
    made.deps.files.delete(conversationFile(SESSION.beta));
    const result = await run(made.deps, [command]);
    expect(result.code, result.text).toBe(0);
    expect(paneOfWorker(made, 'beta')?.cwd).toBe(FOLDER);
    expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha, beta: SESSION.beta });
    const lines = made.deps.warned.join('\n').split('\n')
      .filter((line) => line.includes(`does not find the conversation ${SESSION.beta}`));
    expect(lines).toHaveLength(1);
  });

  it.each([USER_CLAUDE, MOVED_CLAUDE])('starts the worker when %s does not exist', async (path) => {
    const made = await withFolder('worker');
    await made.deps.fs.remove(path);
    const result = await run(made.deps, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(0);
    expect(workerPanes(made).find((pane) => pane.options[tmuxNames.optionWorker] === 'beta')?.cwd).toBe(FOLDER);
  });

  it('resolves the linked default Claude folder without a read, list or open call there', async () => {
    const made = await withFolder('worker', { [USER_CLAUDE]: REAL_CLAUDE });
    made.deps.seedDir(REAL_CLAUDE);
    const calls: string[] = [];
    const watched = withFsWatch(made.deps, (method, path) => {
      if ([USER_CLAUDE, REAL_CLAUDE].some((root) => path === root || path.startsWith(`${root}/`))) calls.push(`${method} ${path}`);
    });
    const result = await run(watched, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(0);
    expect(calls).toContain(`realpath ${USER_CLAUDE}`);
    expect(calls.filter((call) => /^(read|open|list)/.test(call))).toEqual([]);
  });

  it('names the folder of the worker in the trust remedy', async () => {
    const made = await withFolder('worker', undefined, recordedScreen('add-folder'));
    const result = await run(made.deps, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(3);
    expect(result.text).toContain(`Run "claude" once in ${FOLDER}`);
    expect(result.text).not.toContain(`Run "claude" once in ${HOME}`);
  });

  it.each([true, false])('refuses a folder that holds another listed factory folder only while that one exists (exists: %s)', async (exists) => {
    const made = await withFolder('worker');
    const inner = `${FOLDER}/tools/factory`;
    registerRoot(made.deps, inner, 'inner');
    if (exists) made.deps.seed(`${inner}/factory.yaml`, '');
    const before = outsideOf(made.deps);
    const result = await run(made.deps, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(exists ? 4 : 0);
    expect(countOf(made, 'split-window')).toBe(exists ? 0 : 1);
    if (!exists) return;
    expect(result.text).toContain(`it is or holds the factory folder ${inner}`);
    expect(outsideOf(made.deps)).toEqual(before);
  });

  it('permits a folder in a listed project clone', async () => {
    const made = await withFolder('worker');
    const clone = `${HOME}/project-clone`;
    registerRoot(made.deps, HOME, NODE, [clone]);
    made.deps.seed(`${clone}/src/.claude/settings.local.json`, OWN_SETTINGS);
    seedFolder(made.deps, `${clone}/src`);
    const result = await run(made.deps, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(0);
    expect(workerPanes(made).find((pane) => pane.options[tmuxNames.optionWorker] === 'beta')?.cwd).toBe(`${clone}/src`);
  });
});

describe.each(['restart', 'reboot'] as const)('%s: linked folders', (command) => {
  it('exits 4 for a linked work copy, shows the current remedy, and starts no pane', async () => {
    const made = await make({ links: { [`${COPIES}/alpha`]: '/elsewhere/folder' } });
    made.deps.seedDir('/elsewhere/folder');
    const error = await failed(command === 'restart' ? restart(made, 'alpha') : reboot(made));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toBe('work-copies/web/alpha is a link, so factory does not use it');
    expect(error.hint).toBe('Replace the link with a plain file inside the factory folder, then run "factory doctor".');
    expectNothingStopped(made);
    expect(countOf(made, 'split-window')).toBe(0);
    expect(countOf(made, 'new-window')).toBe(0);
    expect(countOf(made, 'new-session')).toBe(0);
  });

  it('exits 4 for a linked .claude folder, names a plain folder, and starts no pane', async () => {
    const made = await make({ links: { [`${COPIES}/alpha/.claude`]: '/elsewhere/folder' } });
    made.deps.seedDir('/elsewhere/folder');
    const error = await failed(command === 'restart' ? restart(made, 'alpha') : reboot(made));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(`the .claude folder ${COPIES}/alpha/.claude is a link`);
    expect(error.hint).toContain('Replace the link with a real folder.');
    expectNothingStopped(made);
    expect(countOf(made, 'split-window')).toBe(0);
    expect(countOf(made, 'new-window')).toBe(0);
    expect(countOf(made, 'new-session')).toBe(0);
  });
});

describe('shutdown', () => {
  it('says that nothing runs and exits 0 when the tmux session does not run', async () => {
    const made = await make({ sessions: {} });
    const output = await succeeded(shutdown(made));
    expect(textOf(output)).toBe(`Nothing runs: the tmux session ${NODE} does not run.`);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ schema: schemaIds.shutdown, running: false, workers: [] });
    expectNothingStopped(made);
  });

  it('still ends the workers and the session when the setup file of the workers has a fault: no worker starts again', async () => {
    const made = await make({ workers: { alpha: {}, beta: { settings: BAD_SETTINGS } } });
    seedFaultySetup(made.deps, HOME);
    const output = await succeeded(shutdown(made));
    expect(made.deps.terminated).toEqual(expect.arrayContaining([PID.alpha, PID.beta]));
    expect(countOf(made, 'kill-session')).toBe(1);
    expect(output.failed).toBe(false);
  });

  it.each([
    ['another home', { [NODE]: OTHER_HOME }],
    ['no home option', { [NODE]: null }],
  ])('ends nothing and exits 4 for a session of the same name with %s, and names factory shutdown', async (_name, sessions) => {
    const made = await make({ sessions });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.hint).toContain('Run "factory shutdown" in the factory folder that owns the session');
    expectNothingStopped(made);
    expect(made.tmux.sessions().has(NODE)).toBe(true);
    expect(paneLists(made)).toBe(0);
  });

  it('stops each worker with TERM in order, then ends the session by its exact name', async () => {
    const made = await make({ workers: { alpha: { event: 'UserPromptSubmit' }, beta: {}, gamma: { event: 'UserPromptSubmit' } } });
    const output = await succeeded(shutdown(made));
    expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma, made.coordinatorPid]);
    expect(made.tmux.commands().filter((command) => command.startsWith('kill-pane'))).toEqual([
      `kill-pane -t ${PANE.alpha}`,
      `kill-pane -t ${PANE.beta}`,
      `kill-pane -t ${PANE.gamma}`,
    ]);
    expect(made.tmux.commands().filter((command) => command.startsWith('kill-session'))).toEqual([`kill-session -t =${NODE}`]);
    expect(made.events.at(-1)).toBe('tmux kill-session');
    expect(made.tmux.sessions().has(NODE)).toBe(false);
    expect(textOf(output)).toBe(`Stopped the workers: alpha, beta, gamma.\nEnded the tmux session ${NODE}.`);
    expect(output.json).toMatchObject({ schema: schemaIds.shutdown, running: true, workers: ['alpha', 'beta', 'gamma'] });
  });

  describe('the end of the coordinator', () => {
    it.each([
      ['shutdown', shutdown],
      ['reboot', reboot],
    ] as const)('%s from outside the session: the coordinator gets TERM after the workers and before the session ends', async (_name, run) => {
      const made = await make();
      await succeeded(run(made));
      const termAt = made.events.indexOf(`terminate ${made.coordinatorPid}`);
      expect(termAt).toBeGreaterThan(made.events.lastIndexOf(`terminate ${PID.gamma}`));
      expect(termAt).toBeLessThan(made.events.indexOf('tmux kill-session'));
      expect(made.deps.terminated.filter((pid) => pid === made.coordinatorPid)).toHaveLength(1);
    });

    it('shutdown from the board pane: the coordinator gets TERM, then the report is printed, then the session ends', async () => {
      const made = await make({ from: 'board' });
      const output = await succeeded(shutdown(made));
      const termAt = made.events.indexOf(`terminate ${made.coordinatorPid}`);
      const reportAt = made.events.indexOf('warn');
      expect(termAt).toBeGreaterThan(made.events.lastIndexOf(`terminate ${PID.gamma}`));
      expect(reportAt).toBeGreaterThan(termAt);
      expect(made.events.indexOf('tmux kill-session')).toBeGreaterThan(made.events.lastIndexOf('warn'));
      expect(made.deps.warned.join('\n')).toContain(`The tmux session ${NODE} ends next`);
      expect(output.json).toMatchObject({ schema: schemaIds.shutdown, running: true, workers: ['alpha', 'beta', 'gamma'] });
    });

    it.each([
      ['shutdown', shutdown, 'Run "factory shutdown" again, or end the process yourself.'],
      ['reboot', reboot, REBOOT_AGAIN],
    ] as const)('%s: a coordinator that does not end keeps the session, sends no other signal and gives a remedy', async (_name, run, hint) => {
      const made = await make({ stuck: 'coordinator', mark: 'own' });
      const error = await failed(run(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(`the process ${made.coordinatorPid} of the pane ${made.coordinator} did not end`);
      expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
      expect(error.hint).toContain(hint);
      expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma, made.coordinatorPid]);
      expect(countOf(made, 'kill-session')).toBe(0);
      expect(countOf(made, 'new-session')).toBe(0);
      expect(made.tmux.sessions().has(NODE)).toBe(true);
    });

    it('exits 1, sends nothing to the coordinator and keeps the session when tmux gives an answer about its pane that is not one pane', async () => {
      const made = await make();
      const run = made.deps.run;
      const unreadable: Made = {
        ...made,
        deps: {
          ...made.deps,
          run: (command, args, options) =>
            command === 'tmux' && args[0] === 'display-message' && args.some((word) => word.endsWith('{left}'))
              ? Promise.resolve(exited(0, 'not a pane\n'))
              : run(command, args, options),
        },
      };
      const error = await failed(shutdown(unreadable));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('cannot read the pane of the coordinator');
      expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
      expect(error.hint).toBe('Run "factory shutdown" again.');
      expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma]);
      expect(countOf(made, 'kill-session')).toBe(0);
    });

    it('sends no signal to a coordinator whose program has ended, and still ends the session', async () => {
      const made = await make({ endedCoordinator: true });
      await succeeded(shutdown(made));
      expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma]);
      expect(made.tmux.sessions().has(NODE)).toBe(false);
    });

    it('sends no signal to a pane that has lost the node mark, and still ends the session', async () => {
      const made = await make();
      expect((await made.deps.run('tmux', ['set-option', '-p', '-u', '-t', made.coordinator, tmuxNames.optionNode])).ok).toBe(true);
      await succeeded(shutdown(made));
      expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma]);
      expect(made.tmux.sessions().has(NODE)).toBe(false);
    });
  });

  it('does one session check and one list of the panes for three workers', async () => {
    const made = await make();
    await succeeded(shutdown(made));
    expect(countOf(made, 'has-session')).toBe(1);
    expect(countOf(made, 'show-options')).toBe(1);
    expect(paneLists(made)).toBe(1);
  });

  it('exits 3 and stops nothing when one worker is in an unknown state', async () => {
    const made = await make({ workers: { alpha: {}, beta: { event: null }, gamma: {} } });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('the worker beta');
    expect(error.message).toContain(`The pane ${PANE.beta} runs the process ${PID.beta}`);
    expectNothingStopped(made);
    expect(made.tmux.sessions().has(NODE)).toBe(true);
  });

  it.each([
    ['shutdown', (made: Made) => shutdown(made)],
    ['restart', (made: Made) => restart(made, 'beta')],
    ['reboot', (made: Made) => reboot(made)],
  ] as const)('%s exits 3 and stops nothing for a worker with every hook off, and for an event of an earlier process', async (_name, run) => {
    const off = await make({ workers: { alpha: {}, beta: { settings: '{"disableAllHooks":true}' } } });
    const hooks = await failed(run(off));
    expect(exitCodeOf[hooks.kind]).toBe(3);
    expect(hooks.message).toContain(`disableAllHooks is true in ${COPIES}/beta/.claude/settings.local.json`);
    expect(hooks.hint).toContain(`run "kill -TERM ${PID.beta}" yourself`);
    expectNothingStopped(off);

    const old = await make({ startOf: (pid) => (pid === PID.beta ? Date.parse('2030-01-02T03:04:06.000Z') : 0) });
    const time = await failed(run(old));
    expect(exitCodeOf[time.kind]).toBe(3);
    expect(time.message).toContain('the worker beta');
    expect(time.message).toContain('not later than the start of the session');
    expectNothingStopped(old);
  });

  it('restarts a worker after the steps of the remedy: the key is gone and the program of the pane ended', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'dead' } } });
    const output = await succeeded(restart(made, 'beta'));
    expect(output.json).toMatchObject({ id: 'beta', sessionId: SESSION.beta });
  });

  it('exits 3 and stops nothing for a line of another session', async () => {
    const made = await make({ workers: { alpha: { marker: 'gamma' }, beta: {}, gamma: {} } });
    expect(exitCodeOf[(await failed(shutdown(made))).kind]).toBe(3);
    expectNothingStopped(made);
  });

  it('exits 3 and stops nothing for a line that holds no event', async () => {
    const made = await make();
    seedLineWithoutEvent(made.deps, 'beta');
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('the last-seen line holds no event');
    expectNothingStopped(made);
  });

  it('ends a session that has no worker pane, and leaves the other sessions alone', async () => {
    const made = await make({
      workers: {},
      sessions: { [NODE]: HOME, other: OTHER_HOME },
      otherPanes: [{ session: 'other', options: { '@worker': 'alpha' }, pid: 9001 }],
    });
    const output = await succeeded(shutdown(made));
    expect(textOf(output)).toBe(`Ended the tmux session ${NODE}.`);
    expect(made.tmux.sessions().get('other')).toBe(OTHER_HOME);
    expect(made.tmux.panes().some((pane) => pane.session === 'other')).toBe(true);
    expect(made.deps.terminated).toEqual([made.coordinatorPid]);
  });

  it('closes the pane of a worker whose program ended, with no signal', async () => {
    const made = await make({ workers: { alpha: { pane: 'dead' } } });
    const output = await succeeded(shutdown(made));
    expect(made.deps.terminated).toEqual([made.coordinatorPid]);
    expect(made.tmux.commands()).toContain(`kill-pane -t ${PANE.alpha}`);
    expect(output.json).toMatchObject({ workers: ['alpha'] });
  });

  it('exits 2 and stops nothing when the command runs in the pane of a worker that it would stop', async () => {
    const made = await make({ from: 'beta' });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(`its own pane ${PANE.beta}`);
    expectNothingStopped(made);
  });

  it('names the workers that stopped when a process does not end, and keeps the session and the mark', async () => {
    const made = await make({ stuck: 'beta', mark: 'own' });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the process ${PID.beta}`);
    expect(error.message).toContain('Stopped before this fault: alpha');
    expect(made.deps.terminated).toEqual([PID.alpha, PID.beta]);
    expect(countOf(made, 'kill-session')).toBe(0);
    expect(made.deps.files.has(MARK_FILE)).toBe(true);
  });

  it('exits 4 and stops nothing for a pane that the launch did not make, also when workers come before it in order', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'forged' } } });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(`the pane ${PANE.beta} carries the mark of the worker beta`);
    expectNothingStopped(made);
  });

  it('exits 2 and stops nothing when a worker has two live panes', async () => {
    const made = await make({ otherPanes: [workerPane('beta', { id: '%20', pid: 4200 })] });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('the worker beta has 2 live panes');
    expect(error.hint).toContain('Then run "factory shutdown" again.');
    expectNothingStopped(made);
  });

  it('exits 4 and stops nothing for a worker pane in the view window that no summon put there', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'view' } } });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(`is in the window ${tmuxNames.windowView}, but no summon put it there`);
    expectNothingStopped(made);
  });

  it('names the workers that stopped, and the command to run again, when the session does not end', async () => {
    const made = await make({ failing: 'kill-session' });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
    expect(error.hint).toBe('Run "factory shutdown" again.');
  });

  describe('from a pane of its own session', () => {
    it('prints the report before it ends the session, because the end of the session ends the command', async () => {
      const made = await make({ from: 'coordinator', mark: 'own' });
      const output = await succeeded(shutdown(made));
      const killAt = made.events.indexOf('tmux kill-session');
      expect(made.events.slice(0, killAt)).toContain('warn');
      expect(made.events.slice(killAt)).not.toContain('warn');
      const report = made.deps.warned.join('\n');
      expect(report).toContain('Stopped the workers: alpha, beta, gamma.');
      expect(report).toContain('Cleared the mark of the active machine.');
      expect(report).toContain(`The tmux session ${NODE} ends next`);
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ schema: schemaIds.shutdown, running: true, workers: ['alpha', 'beta', 'gamma'], mark: 'cleared' });
    });

    it('sends no signal to its own coordinator pane: the report comes first, then the session ends', async () => {
      const made = await make({ from: 'coordinator' });
      await succeeded(shutdown(made));
      expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma]);
      expect(made.events.indexOf('warn')).toBeGreaterThan(made.events.lastIndexOf(`terminate ${PID.gamma}`));
      expect(made.events.indexOf('warn')).toBeLessThan(made.events.indexOf('tmux kill-session'));
    });

    it('exits 1 with the message of the fault when the session does not end', async () => {
      const made = await make({ from: 'coordinator', failing: 'kill-session' });
      const error = await failed(shutdown(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
    });

    it('prints nothing at once when it runs outside the session', async () => {
      const made = await make({ mark: 'own' });
      await succeeded(shutdown(made));
      expect(made.deps.warned).toEqual([]);
      expect(made.events).not.toContain('warn');
    });
  });

  describe('the mark of the active machine', () => {
    it('clears the mark of this machine before it ends the session, and commits the removal', async () => {
      const made = await make({ mark: 'own' });
      const output = await succeeded(shutdown(made));
      expect(made.deps.files.has(MARK_FILE)).toBe(false);
      expect(textOf(output)).toContain('Cleared the mark of the active machine.');
      expect(output.json).toMatchObject({ mark: 'cleared' });
      expect(countOf(made, 'kill-session')).toBe(1);
      const commitAt = made.events.indexOf('git update-ref');
      expect(commitAt).toBeGreaterThan(made.events.lastIndexOf(`terminate ${PID.gamma}`));
      expect(commitAt).toBeLessThan(made.events.indexOf('tmux kill-session'));
    });

    it.each([
      ['shutdown', shutdown, 'Run "factory shutdown" again.'],
      ['reboot', reboot, REBOOT_AGAIN],
    ] as const)('%s: the mark is cleared and committed already when the session does not end, and the remedy names the command', async (_name, run, hint) => {
      const made = await make({ mark: 'own', failing: 'kill-session' });
      const error = await failed(run(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
      expect(error.hint).toBe(hint);
      expect(made.deps.files.has(MARK_FILE)).toBe(false);
      const commitAt = made.events.indexOf('git update-ref');
      expect(commitAt).toBeGreaterThanOrEqual(0);
      expect(commitAt).toBeLessThan(made.events.indexOf('tmux kill-session'));
    });

    it('keeps a mark that names another machine, and says so', async () => {
      const made = await make({ mark: 'other' });
      const output = await succeeded(shutdown(made));
      expect(made.deps.files.get(MARK_FILE)).toBe(markText(OTHER_MACHINE));
      expect(textOf(output)).toContain('names another machine, so it stays');
      expect(made.deps.warned).toEqual([]);
    });

    it('clears the mark of this machine also when no session runs', async () => {
      const made = await make({ sessions: {}, mark: 'own' });
      const output = await succeeded(shutdown(made));
      expect(made.deps.files.has(MARK_FILE)).toBe(false);
      expect(textOf(output)).toContain('Nothing runs');
      expect(textOf(output)).toContain('Cleared the mark of the active machine.');
    });

    it('names shutdown in the warning when the mark can not be cleared', async () => {
      const made = await make({ mark: 'own', identity: false });
      await succeeded(shutdown(made));
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('The mark of the active machine is not cleared');
      expect(made.deps.warned[0]).toContain('then run "factory shutdown" again.');
    });

    it('warns and still ends the session, with exit 0, when the commit of the mark fails', async () => {
      const made = await make({ mark: 'own', commitExit: 1 });
      const output = await succeeded(shutdown(made));
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('The mark of the active machine is not cleared');
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ mark: 'failed' });
      expect(made.deps.warned[0]).toContain(files.activeMachine);
      expect(countOf(made, 'kill-session')).toBe(1);
      expect(made.deps.files.get(MARK_FILE)).toBe(markText(OWN_MACHINE));
    });

    it('ends the session and reports an uncommitted removal when the state lock is lost', async () => {
      const made = await make({ mark: 'own' });
      const lock = `${layoutOf(HOME).locksDir}/${stateLock.name}${stateLock.lock.suffix}`;
      const base = made.deps;
      const deps = { ...base, fs: { ...base.fs, removeFile: async (path: string) => {
        const removed = await base.fs.removeFile(path);
        if (removed.ok && path === MARK_FILE) base.seed(lock, 'other owner\n');
        return removed;
      } } };
      const output = await succeeded(shutdown({ ...made, deps }));
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ mark: 'failed' });
      expect(countOf(made, 'kill-session')).toBe(1);
      expect(base.files.has(MARK_FILE)).toBe(false);
      expect(base.warned[0]).toContain('removed on disk');
      expect(base.warned[0]).toContain('active-machine.json');
      expect(base.warned[0]).toContain('Wait for the other command');
    });

    it('warns with the lock path, writes and commits nothing, and still ends the session, with exit 0, when another writer holds the state lock', async () => {
      const lockFile = `${layoutOf(HOME).locksDir}/${stateLock.name}${stateLock.lock.suffix}`;
      const made = await make({ mark: 'own' });
      made.deps.seed(lockFile, '1\n');
      const output = await succeeded(shutdown(made));
      expect(output.failed).toBe(false);
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('The mark of the active machine is not cleared');
      expect(made.deps.warned[0]).toContain(lockFile);
      expect(output.json).toMatchObject({ mark: 'failed' });
      expect(made.deps.files.get(MARK_FILE)).toBe(markText(OWN_MACHINE));
      expect(made.deps.files.get(lockFile)).toBe('1\n');
      expect(made.events.filter((event) => event.startsWith('git '))).toEqual([]);
      expect(countOf(made, 'kill-session')).toBe(1);
    });
  });
});

describe('restart', () => {
  it('stops one worker with TERM and starts it again with its session id, and the other workers keep their panes', async () => {
    const made = await make();
    const output = await succeeded(restart(made, 'beta'));
    expect(made.deps.terminated).toEqual([PID.beta]);
    expect(made.tmux.panes().map((pane) => pane.id)).toEqual(expect.arrayContaining([PANE.alpha, PANE.gamma]));
    expect(made.tmux.panes().map((pane) => pane.id)).not.toContain(PANE.beta);
    expect(resumesOf(made)).toEqual({ alpha: undefined, gamma: undefined, beta: SESSION.beta });
    expect(countOf(made, 'kill-session')).toBe(0);
    expect(textOf(output)).toContain('Stopped the worker beta.');
    expect(textOf(output)).toContain('Resumed the worker beta in the pane');
    expect(output.json).toMatchObject({ schema: schemaIds.restart, id: 'beta', stopped: true, sessionId: SESSION.beta });
  });

  it('starts a new conversation for a worker that never got a prompt', async () => {
    const made = await make({ unsaved: [SESSION.beta] });
    const output = await succeeded(restart(made, 'beta'));
    expect(made.deps.terminated).toEqual([PID.beta]);
    expect(resumesOf(made)).toMatchObject({ beta: undefined });
    expect(textOf(output)).toContain('Started the worker beta in the pane');
    expect(textOf(output)).toContain('It starts a new conversation.');
    expect(made.deps.warned.join('\n')).toContain(`holds no conversation ${SESSION.beta}`);
    expect(output.json).toMatchObject({ id: 'beta', stopped: true, sessionId: null });
  });

  it('resumes a conversation that the worker saves while it stops', async () => {
    const made = await make({ unsaved: [SESSION.beta] });
    const deps: FakeDeps = { ...made.deps, terminate: (pid) => {
      seedConversations(made.deps, SESSION.beta);
      return made.deps.terminate(pid);
    } };
    const output = await succeeded(restart({ ...made, deps }, 'beta'));
    expect(resumesOf(made)).toMatchObject({ beta: SESSION.beta });
    expect(output.json).toMatchObject({ sessionId: SESSION.beta });
  });

  it('starts a worker that has no pane, with its session id, and stops nothing', async () => {
    const made = await make({ workers: { alpha: { pane: 'none' } } });
    const output = await succeeded(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([]);
    expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha });
    expect(output.json).toMatchObject({ stopped: false });
  });

  it('keeps assignment.md and resume.md in the folder of the worker', async () => {
    const made = await make();
    const { inboxDir } = workerPathsOf(HOME, 'beta');
    made.deps.seed(`${inboxDir}/assignment.md`, 'the task');
    made.deps.seed(`${inboxDir}/resume.md`, 'the notes');
    await succeeded(restart(made, 'beta'));
    expect(made.deps.files.get(`${inboxDir}/assignment.md`)).toBe('the task');
    expect(made.deps.files.get(`${inboxDir}/resume.md`)).toBe('the notes');
  });

  it('does one session check and one list of the panes', async () => {
    const made = await make();
    await succeeded(restart(made, 'alpha'));
    expect(countOf(made, 'has-session')).toBe(1);
    expect(countOf(made, 'show-options')).toBe(1);
    expect(paneLists(made)).toBe(1);
  });

  it('exits 3 and names factory start when no tmux session runs', async () => {
    const made = await make({ sessions: {} });
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.hint).toContain('"factory start"');
    expect(error.hint).toContain('"factory restart alpha"');
  });

  it.each([
    ['no pointer', { event: null }],
    ['a line of another session', { marker: 'gamma' }],
    ['a line with no session marker', { marker: null }],
  ] as const)('exits 3 and stops nothing for a worker with %s', async (_name, spec) => {
    const made = await make({ workers: { alpha: {}, beta: spec } });
    const error = await failed(restart(made, 'beta'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('the worker beta has no session id that it may resume');
    expect(error.hint).toContain('"factory worker resume beta"');
    expectNothingStopped(made);
  });

  it('exits 3 and stops nothing for a session whose line holds no event', async () => {
    const made = await make({ workers: { alpha: {} } });
    seedLineWithoutEvent(made.deps, 'alpha');
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expectNothingStopped(made);
  });

  it('exits 2 for an id that has no record, and for a call with no id or two ids', async () => {
    const made = await make();
    expect(exitCodeOf[(await failed(restart(made, 'delta'))).kind]).toBe(2);
    expect(exitCodeOf[(await failed(runRestart(made.deps, { home: HOME, words: [] }))).kind]).toBe(2);
    expect(exitCodeOf[(await failed(runRestart(made.deps, { home: HOME, words: ['alpha', 'beta'] }))).kind]).toBe(2);
    expectNothingStopped(made);
  });

  it('exits 4 and stops nothing for a session of another home, and the remedy names factory shutdown', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.hint).toContain('Run "factory shutdown"');
    expect(error.hint).toContain('Then run "factory restart alpha" again.');
    expectNothingStopped(made);
  });

  it('exits 2 and stops nothing when the worker has two live panes', async () => {
    const made = await make({ otherPanes: [workerPane('beta', { id: '%20', pid: 4200 })] });
    const error = await failed(restart(made, 'beta'));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.hint).toContain('Then run "factory restart beta" again.');
    expectNothingStopped(made);
  });

  it('exits 2 when the command runs in the pane of the worker that it would stop', async () => {
    const made = await make({ from: 'alpha' });
    expect(exitCodeOf[(await failed(restart(made, 'alpha'))).kind]).toBe(2);
    expectNothingStopped(made);
  });

  it('does not check the other workers: one that is in an unknown state does not stop the restart of another', async () => {
    const made = await make({ workers: { alpha: {}, beta: { event: null } } });
    await succeeded(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
  });

  describe('the checks of the root come before any stop', () => {
    it('exits 4 and stops nothing when the coordinator file has a broken marker line', async () => {
      const made = await make({ claudeFile: BROKEN_MARKER });
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(4);
      expectNothingStopped(made);
    });

    it('prints a root warning once and goes on', async () => {
      const made = await make({ tracked: [SHARED_RULES] });
      made.deps.seed(`${HOME}/${SHARED_RULES}`, 'rules\n');
      await succeeded(restart(made, 'alpha'));
      expect(made.deps.warned.filter((warning) => warning.includes(SHARED_RULES))).toHaveLength(1);
      expect(made.deps.terminated).toEqual([PID.alpha]);
    });
  });

  describe('the settings of the work copy', () => {
    it('exits 1 and stops nothing for a settings file that can not get the hooks', async () => {
      const made = await make({ workers: { alpha: { settings: BAD_SETTINGS }, beta: {} } });
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(`${COPIES}/alpha/.claude/settings.local.json`);
      expect(error.hint).toContain('Fix the file, or move it away.');
      expectNothingStopped(made);
      expect(countOf(made, 'split-window')).toBe(0);
    });

    it('writes the hooks that lack after the stop and before the pane, and shows the change once', async () => {
      const made = await make({ workers: { alpha: {}, beta: {} } });
      const file = `${COPIES}/alpha/.claude/settings.local.json`;
      made.deps.files.delete(file);
      await succeeded(restart(made, 'alpha'));
      expect(made.deps.files.get(file)).toBe(OWN_SETTINGS);
      expect(made.deps.warned.filter((warning) => warning.includes(file))).toHaveLength(1);
      const writeAt = made.events.indexOf(`write ${file}`);
      expect(writeAt).toBeGreaterThan(made.events.indexOf(`terminate ${PID.alpha}`));
      expect(writeAt).toBeLessThan(made.events.indexOf('tmux split-window'));
    });

    it('exits 1 and stops nothing for a work copy that is not a folder', async () => {
      const made = await make({ workers: { alpha: {} } });
      made.deps.files.set(`${COPIES}/alpha`, 'a file');
      made.deps.dirs.delete(`${COPIES}/alpha`);
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expectNothingStopped(made);
    });
  });

  describe('the role text of the worker', () => {
    it('exits 1 and stops nothing for a setup file with a fault, and names the restart as the command to run again', async () => {
      const made = await make();
      seedFaultySetup(made.deps, HOME);
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.hint).toContain('"factory restart alpha"');
      expectNothingStopped(made);
      expect(countOf(made, 'split-window')).toBe(0);
    });

    it('exits 1 and stops nothing for a text above the cap, and names its size and the cap', async () => {
      const made = await make();
      seedSetupText(made.deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toMatch(/^the role text has \d+ characters, and the cap is 9000 characters$/);
      expectNothingStopped(made);
    });

    it('stops nothing for a worker that has no pane when the setup file has a fault', async () => {
      const made = await make({ workers: { alpha: { pane: 'none' } } });
      seedFaultySetup(made.deps, HOME);
      expect(exitCodeOf[(await failed(restart(made, 'alpha'))).kind]).toBe(1);
      expect(countOf(made, 'split-window')).toBe(0);
    });
  });

  it('says that the worker stopped and did not start again when its new session writes no line, and names the retry', async () => {
    const made = await make({ program: () => undefined });
    const error = await failed(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(error.message).toContain('resume not confirmed');
    expect(error.message).toContain('The worker alpha stopped and did not start again');
    expect(error.hint).toContain('factory worker resume alpha');
  });

  it('says that the worker stopped and did not start again when its new pane ends at once', async () => {
    const made = await make({ program: endsPane });
    const error = await failed(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(error.message).toContain('The worker alpha stopped and did not start again');
  });

  it('does not say that the worker stopped when the worker had no pane', async () => {
    const made = await make({ workers: { alpha: { pane: 'none' } }, program: () => undefined });
    const error = await failed(restart(made, 'alpha'));
    expect(error.message).not.toContain('stopped and did not start again');
  });

  it('exits 1, starts nothing and keeps every pane when the process of the worker does not end', async () => {
    const made = await make({ stuck: 'alpha' });
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the process ${PID.alpha}`);
    expect(error.message).not.toContain('did not start again');
    expect(error.hint).toContain('factory worker stop alpha');
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(countOf(made, 'kill-pane')).toBe(0);
    expect(countOf(made, 'split-window')).toBe(0);
    expect(workerPanes(made)).toHaveLength(3);
  });
});

describe('reboot', () => {
  it('ends the session as shutdown does and starts it again with each worker resumed by its id', async () => {
    const made = await make({
      sessions: { [NODE]: HOME, other: OTHER_HOME },
      otherPanes: [{ session: 'other', options: { '@worker': 'alpha' }, pid: 9001 }],
    });
    const output = await succeeded(reboot(made));
    expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma, made.coordinatorPid]);
    expect(countOf(made, 'kill-session')).toBe(1);
    expect(countOf(made, 'new-session')).toBe(1);
    expect(made.events.indexOf('tmux kill-session')).toBeGreaterThan(made.events.lastIndexOf(`terminate ${PID.gamma}`));
    expect(made.events.indexOf('tmux new-session')).toBeGreaterThan(made.events.indexOf('tmux kill-session'));
    expect(resumesOf(made)).toEqual(SESSION);
    expect(made.tmux.sessions().get('other')).toBe(OTHER_HOME);
    expect(made.tmux.panes().some((pane) => pane.session === 'other' && pane.pid === 9001)).toBe(true);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({
      schema: schemaIds.reboot,
      inSession: false,
      started: true,
      stopped: ['alpha', 'beta', 'gamma'],
      workers: { resumed: ['alpha', 'beta', 'gamma'], started: [], skipped: [], failed: [] },
    });
    expect(textOf(output)).toContain('Started the session demo again.');
    expect(textOf(output)).toContain('Attach with: tmux attach -t demo');
  });

  it.each([
    { place: 'outside the session', setup: {} },
    { place: 'in the board pane', setup: { from: 'board' } },
  ] as const)('names the coordinator question and keeps exit 0 $place', async ({ setup }) => {
    const made = await make({ ...setup, coordinatorScreen: recordedScreen('add-folder') });
    const output = await succeeded(reboot(made));
    const pane = made.tmux.panes().find(({ options }) => options[tmuxNames.optionNode] === NODE);

    expect(output.warnings).toContainEqual(expect.stringContaining(
      `The coordinator waits on a folder question. Answer the folder question in pane ${pane?.id}.`,
    ));
    expect(output.json).toMatchObject({ session: NODE });
    expect(output.failed).toBe(false);
    expect(output.exitCode ?? 0).toBe(0);
    expect(made.tmux.typed()).toEqual([]);
  });

  it('says that the coordinator resumes its earlier conversation, and that it must follow the current rules of the block', async () => {
    const made = await make({ coordinatorResumes: true });
    const output = await succeeded(reboot(made));
    expect(output.json).toMatchObject({ coordinatorResumed: true });
    expect(output.lines.map((line) => line.text)).toContain(
      'The coordinator resumes its earlier conversation. It must follow the current rules of the coordinator block.',
    );
  });

  it('exits 4 and ends nothing for a session of the same name that belongs to another home', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    const error = await failed(reboot(made));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.hint).toContain('Then run "factory reboot" again.');
    expectNothingStopped(made);
    expect(countOf(made, 'new-session')).toBe(0);
  });

  it('exits 3 and stops nothing when one worker has no session id that it may resume', async () => {
    const made = await make({ workers: { alpha: {}, beta: { event: null }, gamma: {} } });
    const error = await failed(reboot(made));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('the worker beta');
    expectNothingStopped(made);
    expect(countOf(made, 'new-session')).toBe(0);
  });

  it('exits 3 and stops nothing for a worker with no pane and no usable id, too', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'none', marker: null } } });
    expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(3);
    expectNothingStopped(made);
  });

  describe('the checks come before any stop', () => {
    it('exits 4 and stops nothing when the coordinator file has a broken marker line', async () => {
      const made = await make({ claudeFile: BROKEN_MARKER });
      expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(4);
      expectNothingStopped(made);
    });

    it('prints a root warning once and goes on', async () => {
      const made = await make({ tracked: [SHARED_RULES] });
      made.deps.seed(`${HOME}/${SHARED_RULES}`, 'rules\n');
      await succeeded(reboot(made));
      expect(made.deps.warned.filter((warning) => warning.includes(SHARED_RULES))).toHaveLength(1);
      expect(made.deps.terminated).toHaveLength(IDS.length + 1);
    });

    it('exits 1 and stops nothing when the settings file of one work copy can not get the hooks', async () => {
      const made = await make({ workers: { alpha: {}, beta: { settings: BAD_SETTINGS }, gamma: {} } });
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.hint).toContain('Fix the file, or move it away.');
      expectNothingStopped(made);
    });

    it('writes the hooks of a work copy that has none, and starts every worker', async () => {
      const made = await make();
      const file = `${COPIES}/gamma/.claude/settings.local.json`;
      made.deps.files.delete(file);
      await succeeded(reboot(made));
      expect(made.deps.files.get(file)).toBe(OWN_SETTINGS);
      expect(resumesOf(made)).toEqual(SESSION);
    });

    it('exits 1 and stops nothing when the setup file of the workers has a fault, and names the reboot as the command to run again', async () => {
      const made = await make();
      seedFaultySetup(made.deps, HOME);
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.hint).toContain('"factory reboot"');
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
    });

    it('exits 2 and stops nothing when the command runs in the pane of a worker', async () => {
      const made = await make({ from: 'gamma' });
      expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(2);
      expectNothingStopped(made);
    });

    it('exits 4 and stops nothing when a pane carries a worker mark that the launch did not make', async () => {
      const made = await make({ workers: { alpha: {}, beta: { pane: 'forged' }, gamma: {} } });
      expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(4);
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
    });
  });

  describe('the git that the start path needs (git 2.26)', () => {
    /** The exit code of a git that does not know the option `--show-scope`. */
    const UNKNOWN_OPTION = 129;
    const writes = (made: Made): string[] => made.events.filter((event) => event.startsWith('write '));

    it('exits 1, stops nothing and makes no session when git cannot list the config scopes', async () => {
      const made = await make({ configListExit: UNKNOWN_OPTION });
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('git 2.26');
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
      expect(made.tmux.sessions().get(NODE)).toBe(HOME);
      expect(writes(made)).toEqual([]);
      expect(made.deps.warned).toEqual([]);
    });

    it('exits 1 and makes no session when no session runs', async () => {
      const made = await make({ sessions: {}, configListExit: UNKNOWN_OPTION });
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('git 2.26');
      expect(countOf(made, 'new-session')).toBe(0);
      expect(made.tmux.sessions().size).toBe(0);
      expect(made.events.some((event) => event.startsWith('git update-ref'))).toBe(false);
    });

    it.each([
      ['git version 2.25.1\n', 'git 2.25 is older than 2.26'],
      ['', 'cannot read the version of git'],
    ])('exits 1, stops nothing and makes no session for the git version %j', async (gitVersion, shown) => {
      const made = await make({ gitVersion });
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(shown);
      expect(error.hint).toContain('factory doctor');
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
    });

    it('goes on for another fault of the config list, which stays a warning of the claim of the active machine', async () => {
      const made = await make({ configListExit: 128 });
      const output = await succeeded(reboot(made));
      expect(output.json).toMatchObject({ started: true });
      expect(countOf(made, 'new-session')).toBe(1);
    });
  });

  describe('the steps of start that change a file, outside the session', () => {
    const CLAUDE_FILE = `${COORDINATOR}/CLAUDE.md`;
    const RENDERED_NOTICE =
      'The managed block coordinator was rendered again, because the package or a setting changed the text.';
    const outOfDate = (): Setup => ({ claudeFile: olderClaudeFileText(sampleConfig()) });

    it('renders a block that is out of date, before the first stop and before the session starts again', async () => {
      const setup = outOfDate();
      const made = await make(setup);
      await succeeded(reboot(made));
      expect(made.deps.files.get(CLAUDE_FILE)).toBe(claudeFileText(sampleConfig()));
      expect(made.deps.warned).toContain(RENDERED_NOTICE);
      const renderAt = made.events.indexOf(`write ${CLAUDE_FILE}`);
      expect(renderAt).toBeGreaterThanOrEqual(0);
      expect(renderAt).toBeLessThan(made.events.indexOf(`terminate ${PID.alpha}`));
      expect(renderAt).toBeLessThan(made.events.indexOf('tmux new-session'));
      expect(made.deps.terminated).toHaveLength(IDS.length + 1);
      expect(countOf(made, 'new-session')).toBe(1);
    });

    it('exits 1 and stops nothing when a block that is out of date can not be rendered again', async () => {
      const setup = outOfDate();
      const made = await make(setup);
      const faulty: Made = { ...made, deps: withFailingWrites(made.deps, (path, attempt) => path === CLAUDE_FILE && attempt === 1) };
      const error = await failed(reboot(faulty));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(`cannot write ${CLAUDE_FILE}`);
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
      expect(made.deps.files.get(CLAUDE_FILE)).toBe(setup.claudeFile);
      expect(made.deps.warned).not.toContain(RENDERED_NOTICE);
    });

    it('renders a block that is out of date when no session runs', async () => {
      const made = await make({ ...outOfDate(), sessions: {}, workers: {} });
      await succeeded(reboot(made));
      expect(made.deps.warned).toContain(RENDERED_NOTICE);
      expect(countOf(made, 'new-session')).toBe(1);
    });

    it('leaves a block that is out of date as it is when it runs in a pane of the session', async () => {
      const setup = outOfDate();
      const made = await make({ ...setup, from: 'coordinator' });
      await succeeded(reboot(made));
      expect(made.deps.files.get(CLAUDE_FILE)).toBe(setup.claudeFile);
    });

    it('writes the hook settings with no question, before the first stop', async () => {
      const made = await make({ hookSettings: '{}\n' });
      await succeeded(reboot(made));
      expect(made.deps.prompts).toEqual([]);
      expect(made.deps.files.get(SETTINGS_FILE)).toBe(OWN_SETTINGS);
      const writeAt = made.events.indexOf(`write ${SETTINGS_FILE}`);
      expect(writeAt).toBeGreaterThanOrEqual(0);
      expect(writeAt).toBeLessThan(made.events.indexOf(`terminate ${PID.alpha}`));
      expect(made.deps.terminated).toHaveLength(IDS.length + 1);
    });
  });

  describe('idle compaction', () => {
    const oldSettings = `${JSON.stringify({ hooks: ownSettingsEntries.hooks, statusLine: ownSettingsEntries.statusLine })}\n`;

    it.each([{}, { [env.session]: NODE }])('writes the value for every session folder with no question (environment: %j)', async (extra) => {
      const made = await make({
        hookSettings: oldSettings,
        workers: { alpha: { settings: oldSettings }, beta: { settings: oldSettings }, gamma: { settings: oldSettings } },
      });
      const output = await succeeded(reboot({ ...made, deps: { ...made.deps, env: { ...made.deps.env, ...extra } } }));
      expect(output.json).toMatchObject({ started: true, workers: { resumed: [...IDS], started: [], skipped: [], failed: [] } });
      expect(resumesOf(made)).toEqual(SESSION);
      for (const folder of [COORDINATOR, ...IDS.map((id) => `${COPIES}/${id}`)]) {
        expect(made.deps.files.get(`${folder}/.claude/settings.local.json`)).toBe(OWN_SETTINGS);
      }
      expect(made.deps.prompts).toEqual([]);
    });

    it.each([false, true])('writes the config value %s before any session stops', async (idle) => {
      const base = sampleConfig();
      const config = { ...base, core: { ...base.core, session: { ...base.core.session, idle_compaction: idle } } };
      const made = await make({ config, hookSettings: oldSettings });
      await succeeded(reboot(made));
      expect(JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? 'null')).toEqual({ ...ownSettingsEntries, idleCompaction: idle });
      const writeAt = made.events.indexOf(`write ${SETTINGS_FILE}`);
      expect(writeAt).toBeGreaterThanOrEqual(0);
      expect(writeAt).toBeLessThan(made.events.indexOf(`terminate ${PID.alpha}`));
    });

    it('refuses a non-boolean config value before any write or stop', async () => {
      const made = await make({ hookSettings: oldSettings });
      const file = `${HOME}/factory.yaml`;
      made.deps.seed(file, (made.deps.files.get(file) ?? '').replace('idle_compaction: false', 'idle_compaction: "false"'));
      const before = new Map(made.deps.files);
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('session.idle_compaction');
      expect(made.deps.files).toEqual(before);
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
    });
  });

  it('keeps the coordinator pane and the session when it runs in a pane of the session', async () => {
    const made = await make({ from: 'coordinator' });
    const output = await succeeded(reboot(made));
    expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma]);
    expect(countOf(made, 'kill-session')).toBe(0);
    expect(countOf(made, 'new-session')).toBe(0);
    const ids = made.tmux.panes().map((pane) => pane.id);
    expect(ids).toContain(made.coordinator);
    for (const id of IDS) expect(ids).not.toContain(PANE[id]);
    expect(resumesOf(made)).toEqual(SESSION);
    expect(output.json).toMatchObject({ inSession: true, started: false, workers: { resumed: ['alpha', 'beta', 'gamma'] } });
    expect(textOf(output)).toContain('Kept the session demo and the coordinator pane.');
  });

  it('starts a worker with no pane when it runs in a pane of the session', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'none' } }, from: 'coordinator' });
    await succeeded(reboot(made));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha, beta: SESSION.beta });
  });

  it('starts the session with the recovery when no session runs, and stops nothing', async () => {
    const made = await make({ sessions: {}, workers: { alpha: { pane: 'none' }, beta: { pane: 'none', event: null } } });
    const output = await succeeded(reboot(made));
    expect(countOf(made, 'kill-session')).toBe(0);
    expect(countOf(made, 'new-session')).toBe(1);
    expect(output.json).toMatchObject({ workers: { resumed: ['alpha'], started: [], skipped: ['beta'] } });
    expect(made.deps.warned.join(' ')).toContain('beta');
  });

  it('reports a worker that did not start again, and exits 1', async () => {
    const silentBeta: Program = async (wait) => {
      if (wait.resumeId === SESSION.beta) return;
      await startsSessions(HOME, byResume)(wait);
    };
    const made = await make({ program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.json).toMatchObject({ workers: { resumed: ['alpha', 'gamma'], started: [], failed: ['beta'] } });
    expect(textOf(output)).toContain('Did not start again: beta.');
    expect(countOf(made, 'kill-session')).toBe(1);
  });

  it('says which workers stopped when a stop fails, and does not start the session again', async () => {
    const made = await make({ stuck: 'gamma' });
    const error = await failed(reboot(made));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('Stopped before this fault: alpha, beta');
    expect(error.hint).toBe(REBOOT_AGAIN);
    expect(countOf(made, 'new-session')).toBe(0);
    expect(countOf(made, 'kill-session')).toBe(0);
  });

  it('names factory reboot, not factory shutdown, when the session does not end after the workers stopped', async () => {
    const made = await make({ failing: 'kill-session' });
    const error = await failed(reboot(made));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
    expect(error.hint).toBe(REBOOT_AGAIN);
    expect(countOf(made, 'new-session')).toBe(0);
  });

  it('names factory start when the session ended and the new session does not start', async () => {
    const made = await make({ failing: 'new-session' });
    const error = await failed(reboot(made));
    expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
    expect(error.hint).toBe(START_AFTER_END);
    expect(countOf(made, 'kill-session')).toBe(1);
  });

  it('names factory reboot when the workers stopped inside the session and the recovery fails', async () => {
    const made = await make({ from: 'coordinator' });
    const workersDir = layoutOf(HOME).workersDir;
    const listing = made.deps.fs.list;
    // The list of the workers fails once every worker has stopped: the fault comes from the recovery, after the stops.
    const faulty: Made = {
      ...made,
      deps: {
        ...made.deps,
        fs: {
          ...made.deps.fs,
          list: async (path) =>
            path === workersDir && made.deps.terminated.length === IDS.length
              ? failure('cannot list the workers')
              : listing(path),
        },
      },
    };
    const error = await failed(reboot(faulty));
    expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
    expect(error.hint).toBe(REBOOT_AGAIN);
    expect(countOf(made, 'kill-session')).toBe(0);
  });

  it('names reboot in the warning when the mark can not be cleared', async () => {
    const made = await make({ mark: 'own', identity: false });
    await succeeded(reboot(made));
    const warning = made.deps.warned.find((message) => message.includes('is not cleared'));
    expect(warning).toContain('then run "factory reboot" again.');
    expect(warning).not.toContain('factory shutdown');
  });

  describe('the output is short', () => {
    it('has a short first line and few lines, from outside the session, from inside it, with no session, and with a worker that did not start', async () => {
      const silentBeta: Program = async (wait) => {
        if (wait.resumeId === SESSION.beta) return;
        await startsSessions(HOME, byResume)(wait);
      };
      const shapes = [
        await make(),
        await make({ from: 'coordinator' }),
        await make({ sessions: {}, workers: { alpha: { pane: 'none' }, beta: { pane: 'none', event: null } } }),
        await make({ program: silentBeta }),
      ];
      for (const made of shapes) expectShortOutput(plainText(await succeeded(reboot(made))));
    });

    it('has the size of its output on the fixture of three workers in the token budget, row 3', async () => {
      const text = plainText(await succeeded(reboot(await make())));
      const row = budgetRow(3);
      expect(row.command).toBe('`factory reboot`');
      expect(row.measured).toBe(tokensOf(text));
      expect(tokensOf(text)).toBeLessThanOrEqual(row.budget);
    });
  });

  describe('the proxy is asked once for each run', () => {
    it('sends one health check for three workers on one proxy, from outside the session', async () => {
      const made = await make({ config: withProxy() });
      await succeeded(reboot(made));
      expect(made.deps.fetched).toHaveLength(1);
    });

    it('sends one health check for three workers on one proxy, from inside the session', async () => {
      const made = await make({ config: withProxy(), from: 'coordinator' });
      await succeeded(reboot(made));
      expect(made.deps.fetched).toHaveLength(1);
    });

    it.each<[string, 'coordinator' | undefined]>([
      ['from outside the session', undefined],
      ['from inside the session', 'coordinator'],
    ])('stops nothing and exits 1 when the proxy does not answer, %s: the proxy check comes before the first stop', async (_name, from) => {
      const made = await make({ config: withProxy(), fetch: () => failure('no answer'), ...(from === undefined ? {} : { from }) });
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.hint).toContain('factory reboot');
      expectNothingStopped(made);
      expect(workerPanes(made)).toHaveLength(3);
      expect(made.deps.fetched).toHaveLength(1);
    });
  });

  describe('a worker with a proxy of its own is asked too', () => {
    it.each<[string, 'coordinator' | undefined]>([
      ['from outside the session', undefined],
      ['from inside the session', 'coordinator'],
    ])('stops nothing and exits 1 when that proxy does not answer, %s: the remedy names the setting of the worker', async (_name, from) => {
      const made = await make({ config: withWorkerProxy(), fetch: secondProxyDown, ...(from === undefined ? {} : { from }) });
      const error = await failed(reboot(made));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('second');
      expect(error.hint).toContain('workers.beta.proxy');
      expect(error.hint).toContain('factory reboot');
      expectNothingStopped(made);
      expect(countOf(made, 'new-session')).toBe(0);
      expect(workerPanes(made)).toHaveLength(3);
    });

    it('asks each proxy once, and starts each worker with the proxy of its own', async () => {
      const made = await make({ config: withWorkerProxy() });
      await succeeded(reboot(made));
      expect(made.deps.fetched).toHaveLength(2);
      expect(baseUrlsOf(made)).toEqual({ alpha: PROXY_URL, beta: SECOND_PROXY_URL, gamma: PROXY_URL });
    });
  });
});

describe('restart and reboot of a worker whose new pane waits on a folder trust question', () => {
  const TRUST_SCREEN = 'Quick safety check: Is this a project you created or one you trust?\n> 1. Yes, I trust this folder\n  2. No, exit\n';
  /** The id of the newest pane with the mark of the worker. */
  const newPaneOf = (made: Made, id: Id): string | undefined =>
    made.tmux.panes().filter((pane) => pane.options[tmuxNames.optionWorker] === id).at(-1)?.id;
  const trustRemedy = (pane: string | undefined, id: Id): string =>
    `The owner answers each folder trust question in the pane ${pane ?? 'none'}. Then run "factory worker watch --ready ${id}".`;
  /** Each resume starts its session, except for these workers: their panes run and write no line. */
  const silentWorkers = (...ids: readonly Id[]): Program => async (wait) => {
    if (ids.some((id) => wait.resumeId === SESSION[id])) return;
    await startsSessions(HOME, byResume)(wait);
  };
  const silentBeta = silentWorkers('beta');

  it('restart exits 3, says that the worker stopped, and names the pane and worker watch --ready', async () => {
    const made = await make({ newPaneScreen: TRUST_SCREEN, program: () => undefined });
    const error = await failed(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('waits on a folder trust question');
    expect(error.message).toContain('The worker alpha stopped and did not start again');
    expect(error.hint).toContain(trustRemedy(newPaneOf(made, 'alpha'), 'alpha'));
    expect(made.tmux.typed()).toEqual([]);
  });

  it('reboot exits 3 when each worker that did not start again waits on the question, and names the remedy', async () => {
    const made = await make({ newPaneScreen: TRUST_SCREEN, program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(3);
    expect(output.json['workers']).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: ['beta'] });
    expect(textOf(output)).toContain('Did not start again: beta.');
    expect(made.deps.warned.join('\n')).toContain(trustRemedy(newPaneOf(made, 'beta'), 'beta'));
    expect(made.tmux.typed()).toEqual([]);
  });

  it('reboot exits 3 and warns for each pane when beta and gamma wait on the question', async () => {
    const made = await make({ newPaneScreen: TRUST_SCREEN, program: silentWorkers('beta', 'gamma') });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(3);
    expect(output.json['workers']).toEqual({ resumed: ['alpha'], started: [], skipped: [], failed: ['beta', 'gamma'] });
    expect(made.deps.warned).toEqual(expect.arrayContaining([
      expect.stringContaining(trustRemedy(newPaneOf(made, 'beta'), 'beta')),
      expect.stringContaining(trustRemedy(newPaneOf(made, 'gamma'), 'gamma')),
    ]));
  });

  it('reboot in the coordinator pane exits 3 when each worker that did not start again waits on the question', async () => {
    const made = await make({ from: 'coordinator', newPaneScreen: TRUST_SCREEN, program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.json).toMatchObject({ inSession: true, workers: { resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: ['beta'] } });
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(3);
    expect(made.deps.warned.join('\n')).toContain(trustRemedy(newPaneOf(made, 'beta'), 'beta'));
    expect(made.tmux.typed()).toEqual([]);
  });

  it.each([
    ['gamma', 'alpha', ['beta', 'gamma']],
    ['alpha', 'gamma', ['alpha', 'beta']],
  ] as const)('reboot keeps exit 1 when the pane of %s ends and beta waits on the question', async (ended, resumed, failedIds) => {
    const program: Program = async (wait) => {
      if (wait.resumeId === SESSION[ended]) {
        await endsPane(wait);
        return;
      }
      await silentBeta(wait);
    };
    const made = await make({ newPaneScreen: TRUST_SCREEN, program });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBeUndefined();
    expect(output.json['workers']).toEqual({ resumed: [resumed], started: [], skipped: [], failed: failedIds });
  });

  it('reboot keeps exit 1 when the new pane of a worker that did not start again shows no trust question', async () => {
    const made = await make({ program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBeUndefined();
    expect(made.deps.warned.join('\n')).toContain('resume not confirmed');
  });

  it('reboot keeps exit 1 and the old remedy when the new pane shows earlier conversation text with "trust" but no "folder" on that line', async () => {
    const made = await make({ newPaneScreen: 'The work copy is trusted now.\nTrust comes from the git root.\n> ', program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBeUndefined();
    expect(made.deps.warned.join('\n')).toContain('resume not confirmed');
    expect(made.deps.warned.join('\n')).not.toContain('factory worker watch --ready');
  });

  it('reboot keeps exit 1 when the pane shows a trust quote with no choice list', async () => {
    const quote = 'Earlier answer: "Yes, I trust this folder".';
    const made = await make({ newPaneScreen: `${quote}\n> `, program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBeUndefined();
    const warning = made.deps.warned.join('\n');
    expect(warning).toContain('the last event is Stop, not SessionStart');
    expect(warning).toContain('factory worker summon beta');
    expect(warning).not.toContain('factory worker watch --ready');
    expect(warning).not.toContain(quote);
  });
});

describe('restart: the proxy of the worker', () => {
  it('asks the proxy once, before the stop, and the launch uses that answer', async () => {
    const made = await make({ config: withProxy() });
    await succeeded(restart(made, 'alpha'));
    expect(made.deps.fetched).toHaveLength(1);
    expect(baseUrlsOf(made).alpha).toBe(PROXY_URL);
  });

  it('asks the proxy of the worker, and not the proxy of the session, and starts the worker with it', async () => {
    const made = await make({ config: withWorkerProxy() });
    await succeeded(restart(made, 'beta'));
    expect(made.deps.fetched).toHaveLength(1);
    expect(made.deps.fetched[0]).toContain(SECOND_PROXY_URL);
    expect(baseUrlsOf(made).beta).toBe(SECOND_PROXY_URL);
  });

  it('stops nothing and exits 1 when the proxy of the worker does not answer, and the remedy names the setting of the worker', async () => {
    const made = await make({ config: withWorkerProxy(), fetch: secondProxyDown });
    const error = await failed(restart(made, 'beta'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toContain('workers.beta.proxy');
    expect(error.hint).toContain('factory restart beta');
    expectNothingStopped(made);
  });

  it('restarts a worker whose proxy answers when the proxy of another worker does not', async () => {
    const made = await make({ config: withWorkerProxy(), fetch: secondProxyDown });
    await succeeded(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(made.deps.fetched).toHaveLength(1);
    expect(made.deps.fetched[0]).toContain(PROXY_URL);
  });

  it('stops nothing and exits 1 when the proxy of the worker does not answer', async () => {
    const made = await make({ config: withProxy(), fetch: () => failure('no answer') });
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toContain('factory restart alpha');
    expectNothingStopped(made);
    expect(made.deps.fetched).toHaveLength(1);
  });
});

describe('a proxy that does not answer, with no on_fail stop', () => {
  const down = () => make({ config: withProxy('direct'), fetch: () => failure('no answer') });
  const NOTE = 'local (127.0.0.1:8080) does not answer, so the session starts without a proxy.';

  it('restarts the worker with no proxy, and warns', async () => {
    const made = await down();
    const output = await succeeded(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(baseUrlsOf(made).alpha).toBeUndefined();
    expect([...made.deps.warned, ...output.warnings]).toContain(NOTE);
  });

  it('reboots every session with no proxy, and warns', async () => {
    const made = await down();
    const output = await succeeded(reboot(made));
    expect(resumesOf(made)).toEqual(SESSION);
    expect(Object.values(baseUrlsOf(made)).filter((url) => url !== undefined)).toEqual([]);
    expect(made.tmux.calls.flatMap(({ args }) => args).filter((word) => word.startsWith(`${env.proxyBaseUrl}=`))).toEqual([]);
    expect([...made.deps.warned, ...output.warnings]).toContain(NOTE);
  });
});

describe('reboot, through the command: proxies that do not answer', () => {
  it('stops nothing and exits 1 for proxies that do not answer', async () => {
    const made = await make({ config: withWorkerProxy(), fetch: () => failure('no answer') });
    const sink = captureSink();
    expect(await runCli(['reboot', '--home', HOME], made.deps, sink), sink.errors.join('')).toBe(1);
    expect(made.deps.fetched.length > 0).toBe(true);
    expect(countOf(made, 'new-session') > 0).toBe(false);
    expectNothingStopped(made);
  });
});

describe('shutdown and restart: the panes of the workers', () => {
  const shutdownCode = (made: Made): Promise<number> => runCli(['shutdown', '--home', HOME], made.deps, captureSink());

  it('ends no session of the same name with another home', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    expect(await shutdownCode(made)).toBe(4);
    expect(countOf(made, 'kill-session')).toBe(0);
  });

  it('does not stop the worker in the pane of the caller', async () => {
    const made = await make({ from: 'beta' });
    expect(await shutdownCode(made)).toBe(2);
    expect(made.deps.terminated.includes(PID.beta)).toBe(false);
  });

  it('checks the case of each worker before the first stop, and the stop of a worker in an unknown case still refuses', async () => {
    const made = await make({ workers: { alpha: {}, beta: { event: null }, gamma: {} } });
    expect(await shutdownCode(made)).toBe(3);
    expect(made.deps.terminated).toEqual([]);
    expect(countOf(made, 'kill-session')).toBe(0);
  });

  it('refuses a pane that the launch did not make', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'forged' } } });
    expect(await shutdownCode(made)).toBe(4);
    expectNothingStopped(made);
  });

  it('resumes no session that the pointer of another worker holds', async () => {
    const made = await make();
    made.deps.seed(workerPathsOf(HOME, 'beta').lastSessionFile, `${SESSION.alpha}\n`);
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('the pointer of the worker beta names the same session');
    expectNothingStopped(made);
  });
});
