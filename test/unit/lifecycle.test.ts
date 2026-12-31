import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { env, roleText, schemaIds, tmuxNames, workerHold, type HookEvent } from '../../src/names.js';
import { processStartOf } from '../../src/core/process-start.js';
import { writeBackground } from '../../src/workers/background.js';
import { writeHold } from '../../src/workers/hold.js';
import type { Fs } from '../../src/core/deps.js';
import { STATE_GITIGNORE } from '../../src/state/files.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { launchWordsOf } from '../helpers/worker-launch-words.js';
import { writeCoordinatorSession, writeLastSeen } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { writeStopMark } from '../../src/workers/stop-mark.js';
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
import { gitHandler } from '../helpers/git-fake.js';
import { psPanes } from '../helpers/ps-fake.js';
import { captureSink } from '../helpers/sink.js';
import { runReboot, runRestart, runShutdown, runStart } from '../helpers/package-registry.js';
import { seedFaultySetup, seedSetupText } from '../helpers/role-delivery.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { boxedScreen, draftScreen, promptLine, recordedScreen } from '../helpers/screens.js';
import { expectShortOutput, plainText } from '../helpers/short-output.js';
import { HOME, NODE, workerPane } from '../helpers/slot-fixture.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { endsPane, startsSessions, withProgram, type CoordinatorProgram, type Program, withCoordinator } from '../helpers/worker-program.js';

const STATE_DIR = `${HOME}/.factory`;
const RUNTIME_DIR = `${STATE_DIR}/state`;
/** A file that factory 0.9.0 wrote at each start. */
const OLD_MARK_FILE = `${STATE_DIR}/active-machine.json`;
const OLD_MARK = '{"schema":"factory.active-machine/v1","machine":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","at":"2029-12-31T10:00:00.000Z"}\n';
const COORDINATOR = `${HOME}/coordinator`;
/** A tracked instruction file goes to every receiver of the root, so the root checks warn about it. */
const SHARED_RULES = 'AGENTS.md';
const SETTINGS_FILE = `${COORDINATOR}/.claude/settings.local.json`;
const COPIES = `${HOME}/work-copies/web`;
const OWN_SETTINGS = `${JSON.stringify(ownSettingsEntries, null, 2)}\n`;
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
  /** The text that a capture of the screen of the pane prints. Default: empty. */
  readonly screen?: string;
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
  /** The last event of the line of the coordinator. It gives the coordinator a pointer. Default: with a pointer, Stop. */
  readonly coordinatorEvent?: HookEvent;
  /** The sessions whose conversation is not on disk. Default: each known session has one. */
  readonly unsaved?: readonly string[];
  /** More panes: of other sessions of the fixture, and of the session of the node. */
  readonly otherPanes?: readonly PaneFixture[];
  /** The command runs in this pane of the session: the pane of the coordinator, the board pane, or the pane of a worker. Default: outside the session. */
  readonly from?: 'coordinator' | 'board' | Id;
  readonly config?: FactoryConfig;
  readonly claudeFile?: string;
  readonly hookSettings?: string;
  /** The paths that git tracks in the home. Default: none. */
  readonly tracked?: readonly string[];
  /** True: each work copy answers the reads of Git. It is clean, on the branch of its worker, with one commit on no remote. */
  readonly copies?: true;
  readonly links?: Readonly<Record<string, string>>;
  readonly fetch?: FetchHandler;
  /** The process of this worker, or of the coordinator, does not end after TERM. */
  readonly stuck?: Id | 'coordinator';
  /** True: the program of the coordinator pane has ended, and the pane stays. */
  readonly endedCoordinator?: boolean;
  /** The first word of a tmux command that fails with exit code 1, for example `kill-session`. */
  readonly failing?: string;
  /** The process ids that have a child process. Default: none. */
  readonly parents?: readonly number[];
  /** The words of the first process of a pane, as `ps` prints them. Default: a login shell. Null: the read fails. */
  readonly firstProcess?: string | null;
  /** What the program of a new pane does. Default: each resume starts the session of its worker. */
  readonly program?: Program;
  /** The text that a capture of the screen of each new worker pane prints. Default: empty. */
  readonly newPaneScreen?: string;
  readonly coordinatorScreen?: string;
  /** The panes that are in a mode of tmux. */
  readonly panesInMode?: readonly string[];
  /** What the hooks of a new coordinator write (`withCoordinator`). Default: they start the session, and take a line. */
  readonly coordinatorProgram?: CoordinatorProgram;
  /** True: the program of a new coordinator ends at once, and its pane stays. */
  readonly newCoordinatorEnds?: true;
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

/** The reads of a work copy that the list of `shutdown` makes, or null for another call. */
const workCopyAnswer = (call: RunCall) => {
  const [, dir = '', ...words] = call.args;
  if (!dir.startsWith(`${COPIES}/`)) return null;
  const command = words.filter((word, index) => word !== '-c' && words[index - 1] !== '-c').join(' ');
  if (command === 'rev-parse --is-inside-work-tree --show-prefix') return exited(0, 'true\n\n');
  if (command === 'symbolic-ref --quiet HEAD') return exited(0, `refs/heads/worker/${dir.slice(COPIES.length + 1)}\n`);
  if (command === 'rev-list --count HEAD --not --remotes') return exited(0, '1\n');
  if (command === '--no-optional-locks status --porcelain -z --untracked-files=all') return exited(0);
  return command === 'ls-files -v --stage -z' ? exited(0) : null;
};

const gitAnswer = (setup: Setup, { handler } = gitHandler({ saves: { [STATE_DIR]: {} } })) => (call: RunCall) => {
  if (call.args[1] === STATE_DIR) return handler(call);
  const work = setup.copies === true ? workCopyAnswer(call) : null;
  if (work !== null) return work;
  const command = call.args.slice(2).join(' ');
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
      ...(spec.screen === undefined ? {} : { screen: spec.screen }),
      ...(kind === 'forged' ? { command: [] } : {}),
      ...(kind === 'view' ? { window: tmuxNames.windowView } : {}),
    }),
  ];
};

const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
  if (!result.ok) throw new Error(result.error?.message ?? 'the seed failed');
};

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
  const fixturePanes = [...panes, ...(setup.otherPanes ?? [])];
  const { handler, log } = tmuxHandler({
    sessions,
    panes: fixturePanes,
    ...(setup.failing === undefined ? {} : { failing: setup.failing }),
    ...(setup.endedCoordinator === true ? { endedCoordinators: [NODE] } : {}),
    ...(setup.newPaneScreen === undefined ? {} : { newPaneScreen: setup.newPaneScreen }),
    ...(setup.coordinatorScreen === undefined ? {} : { coordinatorScreen: setup.coordinatorScreen }),
    ...(setup.panesInMode === undefined ? {} : { panesInMode: setup.panesInMode }),
    ...(setup.newCoordinatorEnds === undefined ? {} : { programEndsAtOnce: setup.newCoordinatorEnds }),
  });
  // The fixture makes the panes of the session after the panes with an id: the coordinator pane comes first among them, then the board pane.
  const coordinator = `%${Math.max(-1, ...fixturePanes.map((pane) => Number((pane.id ?? '%-1').slice(1)))) + 1}`;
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
      if (call.command === 'ps' && call.args.includes('ppid=')) return exited(0, (setup.parents ?? [1]).join('\n'));
      if (call.command === 'ps' && call.args.includes('args=')) {
        return setup.firstProcess === null ? exited(1) : exited(0, `${setup.firstProcess ?? '-zsh'}\n`);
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
      writeTextAtomic: (path, text, mode) => {
        events.push(`write ${path}`);
        return base.fs.writeTextAtomic(path, text, mode);
      },
      rename: (from, to) => {
        events.push(`write ${to}`);
        return base.fs.rename(from, to);
      },
    },
    writeStdout: (text) => {
      events.push('stdout');
      return base.writeStdout(text);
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
  if (setup.coordinatorResumes === true || setup.coordinatorEvent !== undefined) {
    const change = setup.coordinatorEvent === undefined
      ? lastEventOf(setup.unsaved?.includes(COORDINATOR_SESSION) !== true)
      : { kind: 'event' as const, event: setup.coordinatorEvent };
    must(await writeCoordinatorSession(deps, HOME, COORDINATOR_SESSION));
    must(await writeLastSeen(deps, HOME, COORDINATOR_SESSION, change, NODE));
  }
  deps.warned.splice(0);
  events.splice(0);
  const workers = withProgram(deps, log, setup.program ?? startsSessions(HOME, byResume));
  return { deps: withCoordinator(workers, NODE, setup.coordinatorProgram), tmux: log, coordinator, coordinatorPid, events };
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

/** The lists of the panes that a command acts on: the calls of `list-panes` with the pid and without the program of a pane. */
const paneLists = (made: Made): number =>
  made.tmux.commands().filter((command) =>
    command.startsWith('list-panes') && command.includes('#{pane_pid}') && !command.includes('#{pane_current_command}')).length;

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
      { name: 'a missing folder', folder: FOLDER, code: 1, reason: 'not a folder' },
      { name: 'a file in place of the folder', folder: FOLDER, code: 1, reason: 'not a folder' },
    ])('refuses $name and starts no pane for it', async ({ name, folder, code, reason }) => {
      const made = await withFolder(words[0] ?? '');
      made.deps.seedDir(REAL_CLAUDE);
      made.deps.seedDir(folder);
      seedFolder(made.deps, folder);
      if (name === 'a missing folder') await made.deps.fs.remove(folder);
      if (name === 'a file in place of the folder') made.deps.seed(folder, 'not a folder');
      const before = outsideOf(made.deps);
      const result = await run(made.deps, words);
      expect(outsideOf(made.deps)).toEqual(before);
      expect(result.code, result.text).toBe(code);
      expect(result.text).toContain('worker beta');
      expect(result.text).toContain(folder);
      expect(result.text.toLowerCase()).toContain(reason.toLowerCase());
      expect(result.text).toContain('factory worker resume beta');
      if (words[0] === 'start') {
        expect(made.deps.warned.filter((warning) => warning.includes('worker beta'))).toHaveLength(1);
        expect(workerPanes(made).map((pane) => pane.cwd)).toEqual([`${COPIES}/alpha`]);
      } else {
        expect(paneOfWorker(made, 'beta')).toBeUndefined();
      }
    });
  });

  const BETA_SETTINGS = `${FOLDER}/.claude/settings.local.json`;
  it.each([
    { command: ['reboot'], name: 'is not JSON' },
    { command: ['reboot'], name: 'is a folder' },
    { command: ['restart', 'beta'], name: 'is not JSON' },
  ])('names the worker when $command finds that the settings file $name', async ({ command, name }) => {
    const made = await withFolder(command[0] ?? '');
    if (name === 'is not JSON') made.deps.seed(BETA_SETTINGS, 'not JSON\n');
    if (name === 'is a folder') {
      await made.deps.fs.remove(BETA_SETTINGS);
      made.deps.seedDir(BETA_SETTINGS);
    }
    const before = outsideOf(made.deps);
    const result = await run(made.deps, command);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain('worker beta');
    expect(result.text).toContain('did not start again');
    expect(result.text).toContain('"factory worker resume beta"');
    expect(result.text).toContain(BETA_SETTINGS);
    expect(outsideOf(made.deps)).toEqual(before);
    expect(paneOfWorker(made, 'beta')).toBeUndefined();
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

  it('names the folder of the worker in the trust remedy', async () => {
    const made = await withFolder('worker', undefined, recordedScreen('add-folder'));
    const result = await run(made.deps, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(3);
    expect(result.text).toContain(`Run "claude" once in ${FOLDER}`);
    expect(result.text).not.toContain(`Run "claude" once in ${HOME}`);
  });

  it('permits a folder in a project clone', async () => {
    const made = await withFolder('worker');
    const clone = `${HOME}/project-clone`;
    made.deps.seed(`${clone}/src/.claude/settings.local.json`, OWN_SETTINGS);
    seedFolder(made.deps, `${clone}/src`);
    const result = await run(made.deps, ['worker', 'resume', 'beta']);
    expect(result.code, result.text).toBe(0);
    expect(workerPanes(made).find((pane) => pane.options[tmuxNames.optionWorker] === 'beta')?.cwd).toBe(`${clone}/src`);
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
  ])('ends nothing and exits 3 for a session of the same name with %s, and names factory shutdown', async (_name, sessions) => {
    const made = await make({ sessions });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.hint).toContain('Run "factory shutdown" in the factory folder that owns the session');
    expectNothingStopped(made);
    expect(made.tmux.sessions().has(NODE)).toBe(true);
    expect(paneLists(made)).toBe(0);
  });

  it('stops each worker with TERM in order, then ends the session by its exact name', async () => {
    const made = await make({
      workers: { alpha: { event: 'UserPromptSubmit' }, beta: {}, gamma: { event: 'UserPromptSubmit' } }, coordinatorResumes: true,
    });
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
    expect(textOf(output)).toBe(`Stopped the workers: alpha (it was busy), beta, gamma (it was busy).\nEnded the tmux session ${NODE}.`);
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
      const made = await make({ stuck: 'coordinator' });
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

  it('does a session check and a list of the panes before its list and again before the first stop', async () => {
    const made = await make();
    await succeeded(shutdown(made));
    expect(countOf(made, 'has-session')).toBe(2);
    expect(countOf(made, 'show-options')).toBe(2);
    expect(paneLists(made)).toBe(2);
  });

  describe('when the panes change while the list is written', () => {
    const changedWhileListing = (made: Made, args: readonly string[], setup: Setup = {}) => {
      const deps: FakeDeps = { ...made.deps, writeStdout: async (text) => {
        expect((await made.deps.run('tmux', [...args])).ok).toBe(true);
        return made.deps.writeStdout(text);
      } };
      return runShutdown(deps, { home: HOME, ...setup });
    };
    const UNMARKED: PaneFixture = { session: NODE, id: '%20', pid: 4200 };
    const markAs = (pane: string, id: Id) => ['set-option', '-p', '-t', pane, tmuxNames.optionWorker, id];

    it('stops a worker that started in this time, and names it in the report', async () => {
      const made = await make({ workers: { alpha: {}, gamma: { pane: 'none' } }, otherPanes: [UNMARKED] });
      const output = await succeeded(changedWhileListing(made, markAs('%20', 'gamma')));
      expect(made.deps.terminated).toContain(4200);
      expect(output.json).toMatchObject({ workers: ['alpha', 'gamma'], otherPanes: [] });
    });

    it('stops the other workers and exits 0 when the pane of a worker is gone', async () => {
      const made = await make();
      const output = await succeeded(changedWhileListing(made, ['kill-pane', '-t', PANE.beta]));
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ running: true, workers: ['alpha', 'gamma'] });
      expect(made.tmux.sessions().has(NODE)).toBe(false);
    });

    it('says that nothing runs and exits 0 when the session ended', async () => {
      const made = await make();
      const output = await succeeded(changedWhileListing(made, ['kill-session', '-t', `=${NODE}`]));
      expect(textOf(output)).toBe(`Nothing runs: the tmux session ${NODE} does not run.`);
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ running: false, workers: [] });
      expect(made.deps.terminated).toEqual([]);
    });

    it('exits 3 and stops nothing when another factory owns the session', async () => {
      const made = await make();
      const error = await failed(changedWhileListing(made, ['set-option', '-t', `=${NODE}:`, tmuxNames.optionHome, OTHER_HOME]));
      expect(exitCodeOf[error.kind]).toBe(3);
      expect(error.hint).toContain('Run "factory shutdown" in the factory folder that owns the session');
      expectNothingStopped(made);
    });

    it('exits 2 and stops nothing when the pane of the caller is now the pane of a worker', async () => {
      const made = await make({ from: 'board' });
      const board = made.tmux.panes().find((pane) => pane.options[tmuxNames.optionSlot] !== undefined)?.id ?? '';
      const error = await failed(changedWhileListing(made, markAs(board, 'alpha')));
      expect(exitCodeOf[error.kind]).toBe(2);
      expect(error.message).toContain('from its own pane');
      expectNothingStopped(made);
    });
  });

  it('stops a worker whose state is not known too', async () => {
    const made = await make({ workers: { alpha: {}, beta: { event: null }, gamma: {} } });
    seedLineWithoutEvent(made.deps, 'gamma');
    const output = await succeeded(shutdown(made));
    expect(output.json).toMatchObject({ workers: IDS });
    expect(made.deps.terminated).toEqual([PID.alpha, PID.beta, PID.gamma, made.coordinatorPid]);
    expect(made.tmux.sessions().has(NODE)).toBe(false);
  });

  it('restarts a worker whose program ended', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'dead' } } });
    const output = await succeeded(restart(made, 'beta'));
    expect(output.json).toMatchObject({ id: 'beta', sessionId: SESSION.beta });
  });

  it('ends a session that has no worker pane, and leaves the other sessions alone', async () => {
    const made = await make({
      coordinatorResumes: true,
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

  it('names the workers that stopped when a process does not end, and keeps the session', async () => {
    const made = await make({ stuck: 'beta' });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the process ${PID.beta}`);
    expect(error.message).toContain('Stopped before this fault: alpha');
    expect(made.deps.terminated).toEqual([PID.alpha, PID.beta]);
    expect(countOf(made, 'kill-session')).toBe(0);
  });

  it('sends nothing to the panes of a worker with two live panes, names them, and keeps the session', async () => {
    const made = await make({ otherPanes: [workerPane('beta', { id: '%20', pid: 4200 })] });
    const error = await failed(shutdown(made));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('the worker beta has 2 live panes');
    expect(error.message).toContain('Stopped before this fault: alpha');
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(countOf(made, 'kill-session')).toBe(0);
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
      const made = await make({ from: 'coordinator' });
      const output = await succeeded(shutdown(made));
      const killAt = made.events.indexOf('tmux kill-session');
      expect(made.events.slice(0, killAt)).toContain('warn');
      expect(made.events.slice(killAt)).not.toContain('warn');
      const report = made.deps.warned.join('\n');
      expect(report).toContain('Stopped the workers: alpha, beta, gamma.');
      expect(report).toContain(`The tmux session ${NODE} ends next`);
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ schema: schemaIds.shutdown, running: true, workers: ['alpha', 'beta', 'gamma'] });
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
      const made = await make();
      await succeeded(shutdown(made));
      expect(made.deps.warned).toEqual([]);
      expect(made.events).not.toContain('warn');
    });
  });

  it.each<[string, Setup, number]>([
    ['a session that runs', {}, 1],
    ['no session', { sessions: {} }, 0],
  ])('leaves an old active machine file as it is and makes no commit, with %s', async (_name, setup, ends) => {
    const made = await make(setup);
    made.deps.seed(OLD_MARK_FILE, OLD_MARK);
    const output = await succeeded(shutdown(made));
    expect(output.failed).toBe(false);
    expect(made.deps.warned).toEqual([]);
    expect(made.deps.files.get(OLD_MARK_FILE)).toBe(OLD_MARK);
    expect(made.events.filter((event) => /^git (add|commit|commit-tree|update-ref|update-index)$/.test(event))).toEqual([]);
    expect(countOf(made, 'kill-session')).toBe(ends);
  });
});

describe('shutdown names what it ends before the first stop', () => {
  const HEAD = [
    `This ends the session ${NODE}:`,
    'SESSION      STATE  BRANCH        CHANGED  NOT ON A REMOTE  DRAFT   ENDS',
  ];
  const TEMPORARY = 'A machine restart can empty the temp folders, for example /tmp. Move the files that you need.';
  const DRY = 'Dry run: nothing stops and no file changes.';
  const WRITES: ReadonlySet<string> = new Set<keyof Fs>([
    'appendLine', 'writeText', 'writeTextExclusive', 'syncFile', 'syncDirectory', 'writeTextAtomic', 'chmod', 'mkdir', 'mkdirOne', 'rename',
    'remove', 'removeFile', 'removeEmptyDir', 'copyTree',
  ]);
  const two: Setup = { workers: { alpha: { event: 'UserPromptSubmit' }, beta: { screen: draftScreen('a secret idea') } }, copies: true };

  /** The table of the setup `two`, with the pane of beta. */
  const table = [
    ...HEAD,
    'coordinator  not known  -             -        -                -       not known',
    'alpha        busy       worker/alpha  0 files  1 commit         -       not known',
    `beta         idle       worker/beta   0 files  1 commit         in ${PANE.beta}  not known`,
    TEMPORARY,
  ];
  const rowsOf = (lines: readonly string[]) => lines.map((line) => line.split(/ {2,}/));

  /** A dry run with each call of a file method that changes the disk. */
  const dryRun = async (made: Made) => {
    const writes: string[] = [];
    const watched = withFsWatch(made.deps, (method, path) => {
      if (WRITES.has(method)) writes.push(`${method} ${path}`);
    });
    const result = await runShutdown(watched, { home: HOME, dryRun: true });
    return { result, writes };
  };

  it('prints the state, the branch, the work and the draft of each session to stdout before the first signal', async () => {
    const made = await make(two);
    await succeeded(shutdown(made));
    expect(rowsOf(made.deps.written.join('').trimEnd().split('\n'))).toEqual(rowsOf(table));
    expect(made.events.indexOf('stdout')).toBeGreaterThanOrEqual(0);
    expect(made.events.indexOf('stdout')).toBeLessThan(made.events.indexOf(`terminate ${PID.alpha}`));
    expect(made.events.lastIndexOf('stdout')).toBeLessThan(made.events.indexOf(`terminate ${PID.alpha}`));
    expect(made.deps.written.join('')).not.toContain('secret');
  });

  it('prints it before the first signal in the coordinator pane too, where the pane ends with the session', async () => {
    const made = await make({ ...two, from: 'coordinator' });
    await succeeded(shutdown(made));
    expect(made.events.indexOf('stdout')).toBeGreaterThanOrEqual(0);
    expect(made.events.indexOf('stdout')).toBeLessThan(made.events.indexOf(`terminate ${PID.alpha}`));
  });

  it('ends the session also when the list can not be written', async () => {
    const made = await make(two);
    const deps = { ...made.deps, writeStdout: async () => failure('cannot write to the output: EPIPE') };
    await succeeded(runShutdown(deps, { home: HOME }));
    expect(countOf(made, 'kill-session')).toBe(1);
  });

  it('keeps stdout for the JSON with --json: the list goes to stderr, and the JSON holds no new field', async () => {
    const made = await make(two);
    const output = await succeeded(runShutdown(made.deps, { home: HOME, json: true }));
    expect(made.deps.written).toEqual([]);
    expect(made.deps.noted[0]).toBe(`This ends the session ${NODE}:`);
    expect(made.deps.noted.at(-1)).toBe(TEMPORARY);
    expect(Object.keys(output.json).sort()).toEqual(
      ['coordinatorState', 'drafts', 'otherPanes', 'running', 'schema', 'session', 'workerStates', 'workers'],
    );
  });

  it('prints no list with --quiet, and reads no work copy for it', async () => {
    const made = await make(two);
    await succeeded(runShutdown(made.deps, { home: HOME, quiet: true }));
    expect([...made.deps.written, ...made.deps.noted]).toEqual([]);
    expect(made.events.filter((event) => event.startsWith('git '))).toEqual([]);
  });

  it.each<[string, readonly string[]]>([
    ['--quiet', []],
    ['--json', [`This ends the session ${NODE}:`]],
  ])('takes %s from the command line, so no list goes to stdout', async (flag, firstNoted) => {
    const made = await make(two);
    expect(await runCli(['shutdown', flag, '--home', HOME], made.deps, captureSink())).toBe(0);
    expect(made.deps.written).toEqual([]);
    expect(made.deps.noted.slice(0, 1)).toEqual(firstNoted);
  });

  it('prints no list and stops nothing when the check before the first stop refuses', async () => {
    const made = await make({ ...two, from: 'alpha' });
    expect(exitCodeOf[(await failed(shutdown(made))).kind]).toBe(2);
    expect(made.deps.written).toEqual([]);
    expectNothingStopped(made);
  });

  it('with --dry-run prints the same list, sends no signal and writes no file', async () => {
    const made = await make(two);
    const { result, writes } = await dryRun(made);
    const output = await succeeded(Promise.resolve(result));
    expect(rowsOf(output.lines.map((line) => line.text))).toEqual(rowsOf([DRY, ...table]));
    expect(writes).toEqual([]);
    expect(made.deps.written).toEqual([]);
    expectNothingStopped(made);
    expect(made.events.filter((event) => event.startsWith('tmux send'))).toEqual([]);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({
      schema: schemaIds.shutdown, session: NODE, running: true, dryRun: true, refusal: null,
      sessions: [
        { session: 'coordinator', state: 'unknown', draft: false },
        { session: 'alpha', pane: PANE.alpha, state: 'busy', branch: { name: 'worker/alpha' }, changedFiles: 0, unpushedCommits: 1 },
        { session: 'beta', pane: PANE.beta, state: 'idle', draft: true },
      ],
    });
    expect(JSON.stringify(output.json)).not.toContain('secret');
  });

  it('with --dry-run and no session says that nothing runs, and writes no file', async () => {
    const made = await make({ sessions: {} });
    const { result, writes } = await dryRun(made);
    const output = await succeeded(Promise.resolve(result));
    expect(textOf(output)).toBe(`${DRY}\nNothing runs: the tmux session ${NODE} does not run.`);
    expect(output.json).toMatchObject({ running: false, dryRun: true, sessions: [] });
    expect(writes).toEqual([]);
    expectNothingStopped(made);
  });

  it('writes no file with no session, without --dry-run', async () => {
    const made = await make({ sessions: {} });
    const writes: string[] = [];
    await succeeded(runShutdown(withFsWatch(made.deps, (method) => {
      if (WRITES.has(method)) writes.push(method);
    }), { home: HOME }));
    expect(writes).toEqual([]);
    expect(made.deps.written).toEqual([]);
  });

  it('with --dry-run in the pane of a worker shows the refusal of a real run as a line, and exits 0', async () => {
    const made = await make({ ...two, from: 'alpha' });
    const { result } = await dryRun(made);
    const output = await succeeded(Promise.resolve(result));
    expect(output.lines.at(-1)?.text).toBe(
      `A real run here stops nothing: cannot end the worker alpha from its own pane ${PANE.alpha}. ` +
      'Run "factory shutdown" in another pane or in another terminal window.',
    );
    expect(output.lines.map((line) => line.text)).toContain(HEAD[0]);
    expect(output.failed).toBe(false);
    expectNothingStopped(made);
  });

  it('with --dry-run exits 3 for a session of the same name with another home, as a real run does', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    const error = await failed(runShutdown(made.deps, { home: HOME, dryRun: true }));
    expect(exitCodeOf[error.kind]).toBe(3);
    expectNothingStopped(made);
  });

  it('takes --dry-run as a flag of the command', async () => {
    const made = await make(two);
    const sink = captureSink();
    expect(await runCli(['shutdown', '--dry-run', '--home', HOME], made.deps, sink)).toBe(0);
    expect(sink.out.join('')).toContain(DRY);
    expectNothingStopped(made);
  });
});

describe('what ends with the session is named', () => {
  const busyLine = 'Stopped the coordinator (it was busy).';
  const unknownLine = 'Stopped the coordinator (state not known).';
  const own = (id: string, currentCommand: string, more: Partial<PaneFixture> = {}): PaneFixture => ({ session: NODE, id, currentCommand, ...more });
  const RUNNER = ['/bin/node', '/opt/factory/main.js', 'refresh', '--runner', 'a-token', '--home', HOME];
  const others = [own('%20', 'vim'), own('%21', 'zsh', { window: 'bench' })];
  const othersLine = 'Panes that end with the session: %20 (vim), %21 (zsh).';
  const listed = [{ pane: '%20', program: 'vim' }, { pane: '%21', program: 'zsh' }];
  const decoys = [
    own('%22', 'less', { dead: true }),
    own('%23', 'node', { window: tmuxNames.windowRefresh, command: RUNNER }),
  ];
  const linesOf = (output: CommandOutput): readonly string[] => output.lines.map((line) => line.text);
  const shutdownLines = async (setup: Setup): Promise<readonly string[]> =>
    linesOf(await succeeded(shutdown(await make({ coordinatorResumes: true, ...setup }))));
  const ended = `Ended the tmux session ${NODE}.`;
  const stopped = 'Stopped the workers: alpha, beta, gamma.';

  it.each([['shutdown', shutdown], ['reboot', reboot]] as const)('%s names a busy coordinator, as it was before the signal', async (_name, run) => {
    const made = await make({ coordinatorEvent: 'UserPromptSubmit' });
    // The program ends at the signal, and its session then has no line: a later read would not find it busy.
    const terminate = made.deps.terminate;
    const ending: Made = {
      ...made,
      deps: {
        ...made.deps,
        terminate: (pid) => {
          if (pid === made.coordinatorPid) made.deps.files.delete(`${layoutOf(HOME).heartbeatDir}/${COORDINATOR_SESSION}`);
          return terminate(pid);
        },
      },
    };
    const output = await succeeded(run(ending));
    expect(linesOf(output)).toContain(busyLine);
  });

  it('says that the state of a coordinator with no line is not known', async () => {
    expect(await shutdownLines({ coordinatorResumes: false })).toEqual([stopped, unknownLine, ended]);
  });

  it('has no line for a coordinator that waits at its prompt, and none for an empty session', async () => {
    expect(await shutdownLines({})).toEqual([stopped, ended]);
  });

  it.each([
    ['runs in it', { from: 'coordinator' } as const],
    ['has a coordinator that ended', { endedCoordinator: true }],
  ])('has no coordinator line when the command %s', async (_case, setup) => {
    expect(await shutdownLines({ coordinatorEvent: 'UserPromptSubmit', ...setup })).not.toContain(busyLine);
  });

  it('names each other pane with its program, and no pane that factory opened', async () => {
    const made = await make({
      coordinatorResumes: true, otherPanes: [...others, ...decoys, { session: 'other', id: '%24', currentCommand: 'emacs' }],
      sessions: { [NODE]: HOME, other: null },
    });
    const output = await succeeded(shutdown(made));
    expect(linesOf(output)).toEqual([stopped, othersLine, ended]);
    expect(output.json['otherPanes']).toEqual(listed);
  });

  it('names a pane in a window with the name of the refresh window when factory did not start its program', async () => {
    expect(await shutdownLines({ otherPanes: [own('%20', 'vim', { window: tmuxNames.windowRefresh })] }))
      .toContain('Panes that end with the session: %20 (vim).');
  });

  it('names the empty pane of the workers window when a person runs a program in it', async () => {
    const spare = own('%20', 'vim', { options: { [tmuxNames.optionSpare]: '1' } });
    expect(await shutdownLines({ otherPanes: [spare] })).toContain('Panes that end with the session: %20 (vim).');
  });

  it('names at most 20 panes and then the count of the rest', async () => {
    const many = Array.from({ length: 23 }, (_, index) => own(`%${30 + index}`, 'vim'));
    const names = many.slice(0, 20).map((pane) => `${pane.id} (vim)`).join(', ');
    expect(await shutdownLines({ otherPanes: many })).toContain(`Panes that end with the session: ${names} and 3 more.`);
  });

  const spare = (more: Partial<PaneFixture> = {}) =>
    own('%20', 'bash', { pid: 5000, options: { [tmuxNames.optionSpare]: '1' }, ...more });
  const spareLine = /^Panes that end with the session: .*%20 \(bash\)/m;

  it.each<[string, Setup]>([
    ['a process runs under its first shell', { otherPanes: [spare()], parents: [1, 5000] }],
    ['a script took the place of its first shell', { otherPanes: [spare()], firstProcess: '/bin/bash ./job.sh' }],
    ['tmux made it with a command', { otherPanes: [spare({ command: ['bash', 'job.sh'] })] }],
    ['the read of its processes fails', { otherPanes: [spare()], firstProcess: null }],
  ])('names the empty pane of the workers window when %s', async (_case, setup) => {
    // A setup that changes what each read of a process gives names the other empty pane of the session too.
    expect((await shutdownLines(setup)).join('\n')).toMatch(spareLine);
  });

  it.each(['-zsh', '/bin/zsh -l'])('does not name an empty pane that only its first shell %s runs in', async (firstProcess) => {
    expect(await shutdownLines({ otherPanes: [spare()], firstProcess, parents: [1, 4999] })).toEqual([stopped, ended]);
  });

  it.each(['delta', 'not a worker'])('names a live pane with the worker mark %j that the command did not stop', async (mark) => {
    const made = await make({ coordinatorResumes: true, otherPanes: [own('%20', 'node')] });
    const run = made.deps.run;
    const late: Made = {
      ...made,
      deps: {
        ...made.deps,
        // A worker starts after the first list of the panes.
        run: async (command, args, options) => {
          if (command === 'tmux' && args.some((word) => word.includes('pane_current_command'))) {
            await run('tmux', ['set-option', '-p', '-t', '%20', tmuxNames.optionWorker, mark]);
          }
          return run(command, args, options);
        },
      },
    };
    expect(linesOf(await succeeded(shutdown(late)))).toEqual([stopped, 'Panes that end with the session: %20 (node).', ended]);
  });

  it('names a coordinator that is not in its place with the other panes, and sends it no signal', async () => {
    const made = await make({ coordinatorEvent: 'UserPromptSubmit' });
    const board = `%${Number(made.coordinator.slice(1)) + 1}`;
    expect((await made.deps.run('tmux', ['swap-pane', '-d', '-s', made.coordinator, '-t', board])).ok).toBe(true);
    const output = await succeeded(shutdown(made));
    expect(linesOf(output)).toEqual([stopped, `Panes that end with the session: ${made.coordinator} (zsh).`, ended]);
    expect(made.deps.terminated).not.toContain(made.coordinatorPid);
    expect(output.json['coordinatorState']).toBeNull();
  });

  const tried = 'The command tried to stop the coordinator (it was busy).';

  it.each([
    ['shutdown', shutdown, { stuck: 'coordinator' }],
    ['reboot', reboot, { stuck: 'coordinator' }],
    ['shutdown', shutdown, { failing: 'kill-session' }],
    ['reboot', reboot, { failing: 'kill-session' }],
  ] as const)('%s names the busy coordinator in the error, case %#', async (_name, run, setup) => {
    const error = await failed(run(await make({ coordinatorEvent: 'UserPromptSubmit', ...setup })));
    expect(error.message).toContain(`Stopped before this fault: alpha, beta, gamma. ${tried.slice(0, -1)}`);
  });

  it('does not name a coordinator that waited at its prompt in the error', async () => {
    const error = await failed(shutdown(await make({ coordinatorResumes: true, failing: 'kill-session' })));
    expect(error.message).not.toContain('coordinator');
  });

  const busyWorkers: Setup = {
    workers: { alpha: { event: 'UserPromptSubmit' }, beta: {}, gamma: { pane: 'dead' } }, coordinatorEvent: 'UserPromptSubmit',
  };
  const workerStates = [{ id: 'alpha', state: 'busy' }, { id: 'beta', state: 'idle' }, { id: 'gamma', state: 'ended' }];

  it.each([['shutdown', shutdown], ['reboot', reboot]] as const)('%s gives the states in the JSON document', async (_name, run) => {
    const output = await succeeded(run(await make(busyWorkers)));
    expect(output.json['workerStates']).toEqual(workerStates);
    expect(output.json['coordinatorState']).toBe('busy');
  });

  it('gives a state that is not known, and no state for a coordinator that got no signal, in the JSON document', async () => {
    expect((await succeeded(shutdown(await make()))).json['coordinatorState']).toBe('unknown');
    expect((await succeeded(shutdown(await make({ sessions: {} })))).json).toMatchObject({ coordinatorState: null, workerStates: [] });
    const inside = await succeeded(reboot(await make({ from: 'board', coordinatorEvent: 'UserPromptSubmit' })));
    expect(inside.json['coordinatorState']).toBeNull();
  });

  it('ends the session and says so when the list of the other panes can not be read', async () => {
    const made = await make({ coordinatorResumes: true, otherPanes: others });
    const run = made.deps.run;
    const blind: Made = {
      ...made,
      deps: {
        ...made.deps,
        run: (command, args, options) => command === 'tmux' && args.some((word) => word.includes('pane_current_command'))
          ? Promise.resolve(exited(1, '', 'no server\n'))
          : run(command, args, options),
      },
    };
    const output = await succeeded(shutdown(blind));
    expect(linesOf(output)).toEqual([stopped, 'The list of the other panes of the session could not be read.', ended]);
    expect(output.json['otherPanes']).toBeNull();
    expect(made.tmux.sessions().has(NODE)).toBe(false);
  });

  it('prints the lines before the end from a pane of the session', async () => {
    const made = await make({ from: 'board', coordinatorEvent: 'UserPromptSubmit', otherPanes: others });
    await succeeded(shutdown(made));
    expect(made.deps.warned).toEqual([stopped, busyLine, othersLine, `The tmux session ${NODE} ends next: this command runs in a pane of it.`]);
  });

  it('gives an empty list when no session runs', async () => {
    const output = await succeeded(shutdown(await make({ sessions: {} })));
    expect(output.json['otherPanes']).toEqual([]);
  });

  it('are in the result of a reboot from outside', async () => {
    const output = await succeeded(reboot(await make({ coordinatorEvent: 'UserPromptSubmit', otherPanes: others })));
    expect(linesOf(output).slice(0, 4)).toEqual([stopped, busyLine, othersLine, `Started the session ${NODE} again.`]);
    expect(output.json['otherPanes']).toEqual(listed);
  });

  it('are printed when a reboot from outside fails after the session ended', async () => {
    const made = await make({ coordinatorEvent: 'UserPromptSubmit', otherPanes: others, failing: 'new-session' });
    await failed(reboot(made));
    expect(made.deps.warned).toEqual(expect.arrayContaining([busyLine, othersLine]));
  });

  it('do not end with a reboot from inside, which keeps the session', async () => {
    const output = await succeeded(reboot(await make({ from: 'board', coordinatorEvent: 'UserPromptSubmit', otherPanes: others })));
    expect(linesOf(output)).not.toContain(othersLine);
    expect(linesOf(output)).not.toContain(busyLine);
    expect(output.json['otherPanes']).toEqual([]);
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

  it('does one session check, one list of the panes before the stop and one before the new pane', async () => {
    const made = await make();
    await succeeded(restart(made, 'alpha'));
    expect(countOf(made, 'has-session')).toBe(1);
    expect(countOf(made, 'show-options')).toBe(1);
    expect(paneLists(made)).toBe(2);
  });

  it('exits 3 and names factory start when no tmux session runs', async () => {
    const made = await make({ sessions: {} });
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.hint).toContain('"factory start"');
    expect(error.hint).toContain('"factory restart alpha"');
  });

  it.each([
    ['no pointer', (_deps: FakeDeps) => {}],
    ['a pointer that is not a session id', (deps: FakeDeps) => deps.seed(workerPathsOf(HOME, 'beta').lastSessionFile, 'not an id\n')],
    ['a pointer to a session with no line', (deps: FakeDeps) => deps.seed(workerPathsOf(HOME, 'beta').lastSessionFile, `${SESSION.beta}\n`)],
  ])('exits 3 and stops nothing for a worker with %s', async (_name, change) => {
    const made = await make({ workers: { alpha: {}, beta: { event: null } }, unsaved: [SESSION.beta] });
    change(made.deps);
    const error = await failed(restart(made, 'beta'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('the worker beta has no session id that it may resume');
    expect(error.hint).toContain('"factory worker resume beta"');
    expectNothingStopped(made);
  });

  it.each([
    ['empty', (made: Made, line: string) => made.deps.seed(line, '')],
    ['gone', (made: Made, line: string) => made.deps.files.delete(line)],
  ])('exits 3 and stops nothing for a line that is %s while the conversation is on disk, and names worker resume', async (_name, lose) => {
    const made = await make();
    lose(made, `${layoutOf(HOME).heartbeatDir}/${SESSION.beta}`);
    const error = await failed(restart(made, 'beta'));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toBe('The last-seen line of the worker beta is lost, but its conversation is on disk.');
    expect(error.hint).toBe('Run "factory worker stop beta". Then run "factory worker resume beta" to continue that conversation.');
    expectNothingStopped(made);
  });

  it('restarts a session whose line holds no event', async () => {
    const made = await make({ workers: { alpha: {} } });
    seedLineWithoutEvent(made.deps, 'alpha');
    const output = await succeeded(restart(made, 'alpha'));
    expect(textOf(output)).toContain('Stopped the worker alpha (state not known).');
    expect(made.deps.terminated).toEqual([PID.alpha]);
  });

  it('exits 2 for an id that has no record, and for a call with no id or two ids', async () => {
    const made = await make();
    expect(exitCodeOf[(await failed(restart(made, 'delta'))).kind]).toBe(2);
    expect(exitCodeOf[(await failed(runRestart(made.deps, { home: HOME, words: [] }))).kind]).toBe(2);
    expect(exitCodeOf[(await failed(runRestart(made.deps, { home: HOME, words: ['alpha', 'beta'] }))).kind]).toBe(2);
    expectNothingStopped(made);
  });

  it('exits 3 and stops nothing for a session of another home, and the remedy names factory shutdown', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    const error = await failed(restart(made, 'alpha'));
    expect(exitCodeOf[error.kind]).toBe(3);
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
    it('exits 1 and stops nothing when the coordinator file has a broken marker line', async () => {
      const made = await make({ claudeFile: BROKEN_MARKER });
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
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
    it('says that the worker stopped and did not start again for a settings file that can not get the hooks', async () => {
      const made = await make({ workers: { alpha: { settings: BAD_SETTINGS }, beta: {} } });
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(`${COPIES}/alpha/.claude/settings.local.json`);
      expect(error.message).toContain('The worker alpha stopped and did not start again');
      expect(error.hint).toContain('Fix the file, or move it away.');
      expect(error.hint).toContain('"factory worker resume alpha"');
      expect(made.deps.terminated).toEqual([PID.alpha]);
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

    it('starts no pane for a work copy that is not a folder', async () => {
      const made = await make({ workers: { alpha: {} } });
      made.deps.files.set(`${COPIES}/alpha`, 'a file');
      made.deps.dirs.delete(`${COPIES}/alpha`);
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.hint).toContain('"factory worker resume alpha"');
      expect(countOf(made, 'split-window')).toBe(0);
    });
  });

  describe('the role text of the worker', () => {
    it('starts no pane for a setup file with a fault, and says that the worker stopped', async () => {
      const made = await make();
      seedFaultySetup(made.deps, HOME);
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('The worker alpha stopped and did not start again');
      expect(error.hint).toContain('"factory worker resume alpha"');
      expect(countOf(made, 'split-window')).toBe(0);
    });

    it('starts no pane for a text above the cap, and names its size and the cap', async () => {
      const made = await make();
      seedSetupText(made.deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
      const error = await failed(restart(made, 'alpha'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toMatch(/^the role text has \d+ characters, and the cap is 9000 characters/);
      expect(countOf(made, 'split-window')).toBe(0);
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
    expect(error.hint).toContain('Run "factory restart alpha" again');
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(countOf(made, 'kill-pane')).toBe(0);
    expect(countOf(made, 'split-window')).toBe(0);
    expect(workerPanes(made)).toHaveLength(3);
  });
});

describe('the stop mark and the last check of the panes', () => {
  const marks = (made: Made): readonly string[] => made.events.filter((event) => event.startsWith('write ') && event.endsWith('/stopped'));

  it.each<[string, (made: Made) => Promise<CliResult<CommandOutput>>]>([
    ['shutdown', shutdown],
    ['restart', (made) => restart(made, 'alpha')],
    ['reboot', reboot],
  ])('%s writes no stop mark', async (_name, command) => {
    const made = await make();
    await succeeded(command(made));
    expect(made.deps.terminated).toContain(PID.alpha);
    expect(marks(made)).toEqual([]);
  });

  /** A live pane with no worker mark that runs the launch of alpha: the stop does not find it, and the launch must. */
  const unmarked = (): Promise<Made> => make({ otherPanes: [{ session: NODE, command: launchWordsOf(HOME, 'alpha') }] });
  const alphaLaunches = (made: Made): number => workerPanes(made).filter((pane) => pane.options[tmuxNames.optionWorker] === 'alpha').length;

  it('restart starts no second pane of a worker beside a live pane that runs its launch', async () => {
    const made = await unmarked();
    const error = await failed(restart(made, 'alpha'));
    expect(error.message).toContain('has a live pane already');
    expect(alphaLaunches(made)).toBe(0);
  });

  it('restart starts no pane when the stop mark can not be removed', async () => {
    const made = await make();
    made.deps.seedDir(workerPathsOf(HOME, 'alpha').stoppedFile);
    expect((await failed(restart(made, 'alpha'))).message).toContain('cannot remove the stop mark');
    expect(alphaLaunches(made)).toBe(0);
  });

  it('reboot starts no pane for a folder at the path of the stop mark, and names it', async () => {
    const made = await make();
    made.deps.seedDir(workerPathsOf(HOME, 'alpha').stoppedFile);
    const output = await succeeded(reboot(made));
    expect(made.deps.warned.join('\n')).toContain(`the stop mark ${workerPathsOf(HOME, 'alpha').stoppedFile}: it is not a file`);
    expect(output.json).toMatchObject({ workers: { stopped: ['alpha'] } });
    expect(alphaLaunches(made)).toBe(0);
  });
});

describe('reboot', () => {
  it.each([undefined, 'coordinator'] as const)('names a busy worker in the stop report (caller: %s)', async (from) => {
    const made = await make({ workers: { alpha: { event: 'UserPromptSubmit' } }, ...(from === undefined ? {} : { from }) });
    const output = await succeeded(reboot(made));
    expect(textOf(output)).toContain('Stopped the workers: alpha (it was busy).');
    expect(output.json).toMatchObject({ stopped: ['alpha'] });
  });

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

  it.each<[string, Setup, number]>([
    // Outside the session the new coordinator did not come back, so it counts in the exit code.
    ['outside the session and exits 3', { coordinatorProgram: 'silent' }, 3],
    // Inside the session, and from the board pane, the coordinator does not start again.
    ['in the board pane and keeps exit 0', { from: 'board' }, 0],
  ])('names the coordinator question %s', async (_name, setup, code) => {
    const made = await make({ ...setup, coordinatorScreen: recordedScreen('add-folder') });
    const output = await succeeded(reboot(made));
    const pane = made.tmux.panes().find(({ options }) => options[tmuxNames.optionNode] === NODE);

    expect(output.warnings).toContainEqual(expect.stringContaining(
      `The coordinator waits on a folder question. Answer the folder question in pane ${pane?.id}.`,
    ));
    expect(output.json).toMatchObject({ session: NODE });
    expect(output.failed).toBe(code !== 0);
    expect(output.exitCode ?? 0).toBe(code);
    expect(made.tmux.typed()).toEqual([]);
  });

  it('says that the coordinator resumes its earlier conversation', async () => {
    const made = await make({ coordinatorResumes: true });
    const output = await succeeded(reboot(made));
    expect(output.json).toMatchObject({ coordinatorResumed: true });
    expect(output.lines.map((line) => line.text)).toContain(
      'The coordinator resumes its earlier conversation.',
    );
  });

  it('exits 3 and ends nothing for a session of the same name that belongs to another home', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    const error = await failed(reboot(made));
    expect(exitCodeOf[error.kind]).toBe(3);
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

  it('exits 3 and stops nothing for a worker with no pane and no session id, too', async () => {
    const made = await make({ workers: { alpha: {}, beta: { pane: 'none', event: null } } });
    expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(3);
    expectNothingStopped(made);
  });

  it('with no session, does not give a worker the id that the pointer of the coordinator held before', async () => {
    const made = await make({ sessions: {}, workers: { alpha: { pane: 'none' }, beta: { pane: 'none' } } });
    must(await writeCoordinatorSession(made.deps, HOME, SESSION.alpha));
    made.deps.seed(`${layoutOf(HOME).heartbeatDir}/${SESSION.alpha}`, '');
    // The hook of the new coordinator replaces the pointer before the workers are read.
    const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
      if (command === 'tmux' && args.includes('new-session')) must(await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION));
      return made.deps.run(command, args, options);
    } };
    const output = await succeeded(runReboot(deps, { home: HOME }));
    expect(output.json).toMatchObject({ coordinatorResumed: false, workers: { resumed: ['beta'], skipped: ['alpha'] } });
    expect(resumesOf(made)).toEqual({ beta: SESSION.beta });
  });

  describe('the checks come before any stop', () => {
    it('exits 1 and stops nothing when the coordinator file has a broken marker line', async () => {
      const made = await make({ claudeFile: BROKEN_MARKER });
      expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(1);
      expectNothingStopped(made);
    });

    it('prints a root warning once and goes on', async () => {
      const made = await make({ tracked: [SHARED_RULES] });
      made.deps.seed(`${HOME}/${SHARED_RULES}`, 'rules\n');
      await succeeded(reboot(made));
      expect(made.deps.warned.filter((warning) => warning.includes(SHARED_RULES))).toHaveLength(1);
      expect(made.deps.terminated).toHaveLength(IDS.length + 1);
    });

    it('starts the other workers when the settings file of one work copy can not get the hooks, and names that worker', async () => {
      const made = await make({ workers: { alpha: {}, beta: { settings: BAD_SETTINGS }, gamma: {} } });
      const output = await succeeded(reboot(made));
      expect(output.failed).toBe(true);
      expect(output.json).toMatchObject({ workers: { failed: ['beta'] } });
      expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha, gamma: SESSION.gamma });
    });

    it('writes the hooks of a work copy that has none, and starts every worker', async () => {
      const made = await make();
      const file = `${COPIES}/gamma/.claude/settings.local.json`;
      made.deps.files.delete(file);
      await succeeded(reboot(made));
      expect(made.deps.files.get(file)).toBe(OWN_SETTINGS);
      expect(resumesOf(made)).toEqual(SESSION);
    });

    it('starts no worker when the setup file of the workers has a fault', async () => {
      const made = await make();
      seedFaultySetup(made.deps, HOME);
      const sink = captureSink();
      expect(await runCli(['reboot', '--home', HOME], made.deps, sink)).toBe(1);
      expect(workerPanes(made)).toEqual([]);
    });

    it('exits 2 and stops nothing when the command runs in the pane of a worker', async () => {
      const made = await make({ from: 'gamma' });
      expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(2);
      expectNothingStopped(made);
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
    // A recorded worker with no usable id did not come back.
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBeUndefined();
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
      // The coordinator waits at its prompt with no prompt yet, so it has no line of its own.
      const made = await make({ coordinatorResumes: true, unsaved: [COORDINATOR_SESSION] });
      const text = plainText(await succeeded(reboot(made)));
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
    ])('exits 1 and starts no worker when the proxy does not answer, %s', async (_name, from) => {
      const made = await make({ config: withProxy(), fetch: () => failure('no answer'), ...(from === undefined ? {} : { from }) });
      expect(await runCli(['reboot', '--home', HOME], made.deps, captureSink())).toBe(1);
      expect(countOf(made, 'split-window')).toBe(0);
      expect(made.deps.fetched).toHaveLength(1);
    });
  });

  describe('a worker with a proxy of its own is asked too', () => {
    it.each<[string, 'coordinator' | undefined]>([
      ['from outside the session', undefined],
      ['from inside the session', 'coordinator'],
    ])('starts the other workers when that proxy does not answer, %s, and names the setting of the worker', async (_name, from) => {
      const made = await make({ config: withWorkerProxy(), fetch: secondProxyDown, ...(from === undefined ? {} : { from }) });
      const sink = captureSink();
      expect(await runCli(['reboot', '--home', HOME], made.deps, sink)).toBe(1);
      expect([...sink.errors, ...made.deps.warned].join('\n')).toContain('workers.beta.proxy');
      expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha, gamma: SESSION.gamma });
    });

    it('asks each proxy once, and starts each worker with the proxy of its own', async () => {
      const made = await make({ config: withWorkerProxy() });
      await succeeded(reboot(made));
      expect(made.deps.fetched).toHaveLength(2);
      expect(baseUrlsOf(made)).toEqual({ alpha: PROXY_URL, beta: SECOND_PROXY_URL, gamma: PROXY_URL });
    });
  });
});

describe('reboot and a stopped worker', () => {
  const STAYS = 'The worker beta stays stopped. Start it with "factory worker resume beta".';

  it.each([
    { place: 'outside the session', from: {}, id: 'with a usable id', beta: {} },
    { place: 'outside the session', from: {}, id: 'with no usable id', beta: { event: null } },
    { place: 'in the board pane', from: { from: 'board' }, id: 'with no usable id', beta: { event: null } },
  ] as const)('goes on and leaves a worker $id stopped, $place', async ({ from, beta }) => {
    const made = await make({ ...from, workers: { alpha: {}, beta: { ...beta, pane: 'none' }, gamma: {} } });
    must(await writeStopMark(made.deps, HOME, 'beta'));
    const output = await succeeded(reboot(made));
    expect(Object.keys(resumesOf(made))).toEqual(['alpha', 'gamma']);
    expect(output.json).toMatchObject({ workers: { resumed: ['alpha', 'gamma'], skipped: [], failed: [], stopped: ['beta'] } });
    expect(textOf(output)).toContain(STAYS);
    expect(output.failed).toBe(false);
    expect(output.exitCode ?? 0).toBe(0);
    expect(made.deps.files.has(workerPathsOf(HOME, 'beta').stoppedFile)).toBe(true);
  });
});

describe('restart and reboot of a worker whose new pane waits on a folder trust question', () => {
  const TRUST_SCREEN = 'Quick safety check: Is this a project you created or one you trust?\n> 1. Yes, I trust this folder\n  2. No, exit\n';
  /** The id of the newest pane with the mark of the worker. */
  const newPaneOf = (made: Made, id: Id): string | undefined =>
    made.tmux.panes().filter((pane) => pane.options[tmuxNames.optionWorker] === id).at(-1)?.id;
  const trustRemedy = (pane: string | undefined): string =>
    `The owner answers each folder trust question in the pane ${pane ?? 'none'}. Then run "factory watch ${pane ?? 'none'}".`;
  /** Each resume starts its session, except for these workers: their panes run and write no line. */
  const silentWorkers = (...ids: readonly Id[]): Program => async (wait) => {
    if (ids.some((id) => wait.resumeId === SESSION[id])) return;
    await startsSessions(HOME, byResume)(wait);
  };
  const silentBeta = silentWorkers('beta');

  it('restart exits 3, says that the worker stopped, and names the pane and watch command', async () => {
    const made = await make({ newPaneScreen: TRUST_SCREEN, program: () => undefined });
    const error = await failed(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('waits on a folder trust question');
    expect(error.message).toContain('The worker alpha stopped and did not start again');
    expect(error.hint).toContain(trustRemedy(newPaneOf(made, 'alpha')));
    expect(error.hint).toContain(
      `Run "claude" once in the project clone ${HOME}/web and once in the factory folder ${HOME}. If you trust a folder, answer yes there.`,
    );
    expect(made.tmux.typed()).toEqual([]);
  });

  it('reboot exits 3 when each worker that did not start again waits on the question, and names the remedy', async () => {
    const made = await make({ newPaneScreen: TRUST_SCREEN, program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(3);
    expect(output.json['workers']).toEqual({ resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: ['beta'] });
    expect(textOf(output)).toContain('Did not start again: beta.');
    expect(made.deps.warned.join('\n')).toContain(trustRemedy(newPaneOf(made, 'beta')));
    expect(made.tmux.typed()).toEqual([]);
  });

  it('reboot exits 3 and warns for each pane when beta and gamma wait on the question', async () => {
    const made = await make({ newPaneScreen: TRUST_SCREEN, program: silentWorkers('beta', 'gamma') });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(3);
    expect(output.json['workers']).toEqual({ resumed: ['alpha'], started: [], skipped: [], failed: ['beta', 'gamma'] });
    expect(made.deps.warned).toEqual(expect.arrayContaining([
      expect.stringContaining(trustRemedy(newPaneOf(made, 'beta'))),
      expect.stringContaining(trustRemedy(newPaneOf(made, 'gamma'))),
    ]));
  });

  it('reboot in the coordinator pane exits 3 when each worker that did not start again waits on the question', async () => {
    const made = await make({ from: 'coordinator', newPaneScreen: TRUST_SCREEN, program: silentBeta });
    const output = await succeeded(reboot(made));
    expect(output.json).toMatchObject({ inSession: true, workers: { resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: ['beta'] } });
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(3);
    expect(made.deps.warned.join('\n')).toContain(trustRemedy(newPaneOf(made, 'beta')));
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
    expect(made.deps.warned.join('\n')).not.toContain('factory watch %');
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
    expect(warning).not.toContain('factory watch %');
    expect(warning).not.toContain(quote);
  });
});

describe('restart: the proxy of the worker', () => {
  it('asks the proxy once, and the launch uses that answer', async () => {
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

  it('exits 1 and starts no pane when the proxy of the worker does not answer, and the remedy names the setting of the worker', async () => {
    const made = await make({ config: withWorkerProxy(), fetch: secondProxyDown });
    const error = await failed(restart(made, 'beta'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('The worker beta stopped and did not start again');
    expect(error.hint).toContain('workers.beta.proxy');
    expect(error.hint).toContain('"factory worker resume beta"');
    expect(made.deps.terminated).toEqual([PID.beta]);
    expect(countOf(made, 'split-window')).toBe(0);
  });

  it('restarts a worker whose proxy answers when the proxy of another worker does not', async () => {
    const made = await make({ config: withWorkerProxy(), fetch: secondProxyDown });
    await succeeded(restart(made, 'alpha'));
    expect(made.deps.terminated).toEqual([PID.alpha]);
    expect(made.deps.fetched).toHaveLength(1);
    expect(made.deps.fetched[0]).toContain(PROXY_URL);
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

describe('shutdown and restart: the panes of the workers', () => {
  const shutdownCode = (made: Made): Promise<number> => runCli(['shutdown', '--home', HOME], made.deps, captureSink());

  it('ends no session of the same name with another home', async () => {
    const made = await make({ sessions: { [NODE]: OTHER_HOME } });
    expect(await shutdownCode(made)).toBe(3);
    expect(countOf(made, 'kill-session')).toBe(0);
  });

  it('does not stop the worker in the pane of the caller', async () => {
    const made = await make({ from: 'beta' });
    expect(await shutdownCode(made)).toBe(2);
    expect(made.deps.terminated.includes(PID.beta)).toBe(false);
  });
});

describe('a draft in an input box that ends with its session', () => {
  const worker = { screen: draftScreen('half a thought') };
  const coordinatorScreen = draftScreen('ask the owner');
  const workerLine = (pane: string) => `Deleted the draft in the input box of ${pane}: half a thought`;
  const coordinatorLine = (pane: string) => `Deleted the draft in the input box of ${pane}: ask the owner`;
  const drafted = (setup: Setup = {}) =>
    make({ workers: { alpha: worker, beta: {}, gamma: { screen: draftScreen('\u001b[2mTry "fix a bug"') } }, coordinatorScreen, ...setup });
  const cli = async (made: Made, ...words: readonly string[]) => {
    const sink = captureSink();
    const code = await runCli([...words, '--home', HOME], made.deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };
  const draftsIn = (text: string): readonly string[] => text.split('\n').filter((line) => line.includes('draft'));
  const warnedDrafts = (made: Made): readonly string[] => made.deps.warned.flatMap(draftsIn);

  it.each([[[] as readonly string[]], [['--quiet']]])('shutdown names the pane and the text of each draft %j', async (more) => {
    const made = await drafted();
    const { code, out } = await cli(made, 'shutdown', ...more);
    expect(code).toBe(0);
    expect(draftsIn(out)).toEqual([workerLine('%10'), coordinatorLine(made.coordinator)]);
  });

  it('shutdown gives the drafts in its JSON document', async () => {
    const made = await drafted();
    const { out } = await cli(made, 'shutdown', '--json');
    expect((JSON.parse(out) as { drafts: unknown }).drafts).toEqual([
      { pane: '%10', text: 'half a thought', deleted: true },
      { pane: made.coordinator, text: 'ask the owner', deleted: true },
    ]);
  });

  it('shows a draft of more than one row as one line, cut at the length limit of a typed line', async () => {
    const long = 'x'.repeat(4_100);
    const made = await make({ workers: { alpha: { screen: boxedScreen(promptLine('first row'), long) } } });
    const { out } = await cli(made, 'shutdown');
    expect(draftsIn(out)).toEqual([`Deleted the draft in the input box of %10: first row ${long}`.slice(0, 'Deleted the draft in the input box of %10: '.length + 4_000)]);
  });

  it('reads the box of each live pane for the list and again before it ends, with a limit of one second', async () => {
    const made = await drafted();
    await cli(made, 'shutdown');
    const reads = made.deps.calls.filter(({ command, args }) => command === 'tmux' && args.includes('capture-pane'));
    expect(reads.map(({ timeoutMs }) => timeoutMs)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000]);
  });

  it.each<[string, Setup]>([
    ['an empty box', { workers: { alpha: { screen: draftScreen('') } } }],
    ['a dim hint', { workers: { alpha: { screen: draftScreen('\u001b[2mTry "fix a bug"') } } }],
    ['an ended pane', { workers: { alpha: { ...worker, pane: 'dead' } }, coordinatorScreen, endedCoordinator: true }],
  ])('says nothing about a draft for %s, and the shutdown ends the session', async (_case, setup) => {
    const made = await make(setup);
    const { code, out, err } = await cli(made, 'shutdown', '--json');
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(JSON.parse(out)).not.toHaveProperty('drafts');
    expect(warnedDrafts(made)).toEqual([]);
    expect(countOf(made, 'kill-session')).toBe(1);
  });

  it('reads no box of an ended pane', async () => {
    const made = await make({ workers: { alpha: { ...worker, pane: 'dead' } }, endedCoordinator: true });
    await cli(made, 'shutdown');
    expect(countOf(made, 'capture-pane')).toBe(0);
  });

  it('warns that it could not read a box, and ends the session', async () => {
    const made = await make({ workers: { alpha: { screen: '$ half a thought' } } });
    expect((await cli(made, 'shutdown')).code).toBe(0);
    expect(warnedDrafts(made)).toEqual(['The input box of %10 could not be read. If it holds a draft, the draft ends with the session.']);
    expect(countOf(made, 'kill-session')).toBe(1);
  });

  it('warns of the drafts of the ended sessions when a later stop fails, and of the draft that can still go', async () => {
    const made = await make({ workers: { alpha: worker, beta: worker }, coordinatorScreen, stuck: 'beta' });
    const { code, out, err } = await cli(made, 'shutdown');
    expect({ code, out }).toEqual({ code: 1, out: '' });
    expect(err).toContain('did not end');
    expect([...warnedDrafts(made)].sort()).toEqual([workerLine('%10'), 'The draft in the input box of %11 may be deleted: half a thought']);
  });

  it('says that the draft of a coordinator that does not end may be deleted', async () => {
    const made = await make({ workers: { alpha: worker }, coordinatorScreen, stuck: 'coordinator' });
    expect((await cli(made, 'shutdown')).code).toBe(1);
    expect([...warnedDrafts(made)].sort()).toEqual([
      workerLine('%10'), `The draft in the input box of ${made.coordinator} may be deleted: ask the owner`,
    ]);
  });

  it('warns of each draft when the session does not end', async () => {
    const made = await make({ workers: { alpha: worker }, coordinatorScreen, failing: 'kill-session' });
    expect((await cli(made, 'shutdown')).code).toBe(1);
    expect(warnedDrafts(made)).toEqual([workerLine('%10'), coordinatorLine(made.coordinator)]);
  });

  it('prints the drafts before the session ends from a pane of the session', async () => {
    const made = await make({ workers: { alpha: worker }, coordinatorScreen, from: 'coordinator' });
    const warnedAtEnd: string[] = [];
    const run = made.deps.run;
    const deps: FakeDeps = {
      ...made.deps,
      run: (command, args, options) => {
        if (args[0] === 'kill-session') warnedAtEnd.push(...warnedDrafts(made));
        return run(command, args, options);
      },
    };
    await cli({ ...made, deps }, 'shutdown');
    expect(warnedAtEnd).toEqual([workerLine('%10'), `The draft in the input box of ${made.coordinator} ends with the session: ask the owner`]);
  });

  it('names a draft once when the session does not end from a pane of the session', async () => {
    const made = await make({ workers: { alpha: worker }, coordinatorScreen, from: 'coordinator', failing: 'kill-session' });
    expect((await cli(made, 'shutdown')).code).toBe(1);
    expect(warnedDrafts(made)).toEqual([workerLine('%10'), `The draft in the input box of ${made.coordinator} ends with the session: ask the owner`]);
  });

  it('reboot outside the session names each draft, also in JSON', async () => {
    const made = await drafted();
    const { code, out } = await cli(made, 'reboot');
    expect(code).toBe(0);
    expect(draftsIn(out)).toEqual([workerLine('%10'), coordinatorLine(made.coordinator)]);
    const json = await cli(await drafted(), 'reboot', '--json');
    expect((JSON.parse(json.out) as { drafts: unknown }).drafts).toHaveLength(2);
  });

  it('reboot warns of the drafts when the session does not start again', async () => {
    const made = await make({ workers: { alpha: worker }, coordinatorScreen, failing: 'new-session' });
    expect((await cli(made, 'reboot')).code).toBe(1);
    expect(warnedDrafts(made)).toEqual([workerLine('%10'), coordinatorLine(made.coordinator)]);
  });

  it('reboot inside the session names the drafts of the workers, and keeps the box of the coordinator', async () => {
    const made = await make({ workers: { alpha: worker, beta: {} }, coordinatorScreen, from: 'coordinator' });
    const { code, out } = await cli(made, 'reboot', '--json');
    expect(code).toBe(0);
    expect((JSON.parse(out) as { drafts: unknown }).drafts).toEqual([{ pane: '%10', text: 'half a thought', deleted: true }]);
    const text = await cli(await make({ workers: { alpha: worker }, coordinatorScreen, from: 'coordinator' }), 'reboot');
    expect(draftsIn(text.out)).toEqual([workerLine('%10')]);
  });

  it('reboot inside the session warns of the drafts when a later stop fails', async () => {
    const made = await make({ workers: { alpha: worker, beta: {} }, from: 'coordinator', stuck: 'beta' });
    expect((await cli(made, 'reboot')).code).toBe(1);
    expect(warnedDrafts(made)).toEqual([workerLine('%10')]);
  });

  it('restart names the draft of the worker, also with --quiet and in JSON', async () => {
    const alpha = { workers: { alpha: worker } };
    expect(draftsIn((await cli(await make(alpha), 'restart', 'alpha')).out)).toEqual([workerLine('%10')]);
    expect(draftsIn((await cli(await make(alpha), 'restart', 'alpha', '--quiet')).out)).toEqual([workerLine('%10')]);
    const json = await cli(await make(alpha), 'restart', 'alpha', '--json');
    expect((JSON.parse(json.out) as { drafts: unknown }).drafts).toEqual([{ pane: '%10', text: 'half a thought', deleted: true }]);
  });

  it('restart warns of the draft when the worker does not start again', async () => {
    const made = await make({ workers: { alpha: worker }, failing: 'split-window' });
    expect((await cli(made, 'restart', 'alpha')).code).toBe(1);
    expect(warnedDrafts(made)).toEqual([workerLine('%10')]);
  });
});

describe('reboot and restart of a worker whose line is lost', () => {
  const emptied = async (setup: Setup = {}): Promise<Made> => {
    const made = await make(setup);
    made.deps.seed(`${layoutOf(HOME).heartbeatDir}/${SESSION.beta}`, '');
    return made;
  };

  it.each([undefined, 'coordinator'] as const)('resumes it by the id of its pointer on reboot, and names it (caller: %s)', async (from) => {
    const made = await emptied(from === undefined ? {} : { from });
    const output = await succeeded(reboot(made));
    expect(output.failed).toBe(false);
    expect(resumesOf(made)['beta']).toBe(SESSION.beta);
    expect(made.deps.warned).toContainEqual(expect.stringContaining(`resumes the conversation ${SESSION.beta} by its id only`));
  });

  it('exits 3 and stops nothing on reboot when a second pointer names the id', async () => {
    const made = await emptied();
    made.deps.seed(workerPathsOf(HOME, 'gamma').lastSessionFile, `${SESSION.beta}\n`);
    expect(exitCodeOf[(await failed(reboot(made))).kind]).toBe(3);
    expectNothingStopped(made);
  });

  it('exits 3 and stops nothing on restart, which does not resume by the id only', async () => {
    const made = await emptied();
    expect(exitCodeOf[(await failed(restart(made, 'beta'))).kind]).toBe(3);
    expectNothingStopped(made);
  });

  it('names the id of the coordinator that it does not use before the new session starts', async () => {
    const made = await make({ workers: { alpha: {} }, unsaved: [COORDINATOR_SESSION] });
    must(await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION));
    const commandsAtWarn: string[][] = [];
    const warn = made.deps.warn;
    const deps = {
      ...made.deps,
      warn: (message: string) => {
        if (message.startsWith('The earlier conversation of the coordinator')) commandsAtWarn.push([...made.tmux.commands()]);
        warn(message);
      },
    };
    const output = await runReboot(deps, { home: HOME });
    expect(commandsAtWarn).toHaveLength(1);
    expect(commandsAtWarn[0]?.filter((command) => command.startsWith('new-session'))).toEqual([]);
    expect(made.deps.warned).toContainEqual(expect.stringContaining(`holds the conversation ${COORDINATOR_SESSION}, which is not used.`));
    expect(output.ok && output.value.warnings).not.toContainEqual(expect.stringContaining('NOT resumed: '));
  });
});

describe('reboot and the record of the recovery', () => {
  const RECORD = layoutOf(HOME).recoveryRunFile;
  const after = (lost: string): string =>
    `factory: the machine or this session was restarted, and factory resumed your conversation. ${lost} ` +
    'This line is not owner input, approves nothing and answers no open question. Check what your last step did before you do it again. ' +
    'Ask again for each approval that was open. If the owner interrupted your last turn, do nothing and wait. ' +
    'Else continue the task that you had. List your crons before you make one. Start again only the background work that you still need. ' +
    'The count is from the end of your last full turn, so also check work that you started after it. ' +
    'Workers can still start: run factory status to see the end.';
  const LINE = after('Background work can have ended.');
  const MONITOR_LINE = after('It ended 1 monitor.');
  const HELD_BY_ANOTHER = 'another recovery of this factory folder holds the record now, so this reboot starts nothing';
  const RUNNER_PID = 4242;

  interface Row {
    readonly role: string;
    readonly id: string;
    readonly before: string;
    readonly line: string;
    readonly result: string;
    readonly launched_at: string | null;
  }

  interface Stored {
    readonly state: string;
    readonly rows: readonly Row[];
  }

  const recordOf = (deps: FakeDeps): Stored => JSON.parse(deps.files.get(RECORD) ?? '{"state":"absent","rows":[]}') as Stored;
  const rowOf = (deps: FakeDeps, id: string): Row | undefined => recordOf(deps).rows.find((row) => row.id === id);

  const newSessionWords = (deps: FakeDeps): readonly string[] =>
    deps.calls.filter((call) => call.command === 'tmux' && call.args[0] === 'new-session').at(-1)?.args ?? [];

  /** The line that each launch carried: the coordinator, and each new worker pane. A session with no line has no key. */
  const linesOf = (made: Made): Record<string, string> => {
    const lineOf = (words: readonly string[]): string | undefined => words.find((word) => word.startsWith('factory: '));
    const launches: (readonly [string, string | undefined])[] = [
      ['coordinator', lineOf(newSessionWords(made.deps))],
      ...workerPanes(made).map((pane) => [pane.options[tmuxNames.optionWorker] ?? '', lineOf(pane.command)] as const),
    ];
    return Object.fromEntries(launches.flatMap(([who, line]) => (line === undefined ? [] : [[who, line]])));
  };

  const progressOf = (made: Made): readonly string[] => made.deps.noted.map((line) => line.replace(/^\d+ of \d+: /, ''));

  /** Runs `change` one time, directly before the first call of tmux that `matches`: after the claim of the record. */
  const atCall = (deps: FakeDeps, matches: (args: readonly string[]) => boolean, change: () => Promise<void>): FakeDeps => {
    let done = false;
    return {
      ...deps,
      run: async (command, args, options) => {
        if (!done && command === 'tmux' && matches(args)) {
          done = true;
          await change();
        }
        return deps.run(command, args, options);
      },
    };
  };
  /** The stop of a session reads its input box one time, directly before its signal. */
  const beforeStopOf = (deps: FakeDeps, pane: string, change: () => Promise<void>): FakeDeps =>
    atCall(deps, (args) => args[0] === 'capture-pane' && args.includes(pane), change);

  const event = async (deps: FakeDeps, id: Id | 'coordinator', name: HookEvent): Promise<void> => {
    const [session, marker] = id === 'coordinator' ? [COORDINATOR_SESSION, NODE] : [SESSION[id], id];
    must(await writeLastSeen(deps, HOME, session, { kind: 'event', event: name }, marker));
  };

  const lostMonitor = async (deps: FakeDeps, id: Id | 'coordinator'): Promise<void> => {
    const [session, marker, worker] = id === 'coordinator' ? [COORDINATOR_SESSION, NODE, null] : [SESSION[id], id, id];
    must(await writeBackground(deps, HOME, { marker, worker }, session, { command: 0, monitor: 1, agent: 0, wakeup: 0, other: 0 }));
  };

  const BUSY = { alpha: { event: 'UserPromptSubmit' }, beta: { event: 'UserPromptSubmit' }, gamma: { event: 'UserPromptSubmit' } } as const;
  const busy = (setup: Setup = {}): Promise<Made> => make({ workers: BUSY, coordinatorEvent: 'UserPromptSubmit', ...setup });

  const paneStarts = (made: Made): number => countOf(made, 'split-window') + countOf(made, 'new-session');

  /** Each resumed session starts, and takes the line when its launch has one. */
  const takesLine: Program = async (wait) => {
    await startsSessions(HOME, byResume)(wait);
    const id = IDS.find((known) => SESSION[known] === wait.resumeId);
    const split = [...wait.deps.calls].reverse().find((call) => call.args[0] === 'split-window');
    if (id !== undefined && split?.args.some((word) => word.startsWith('factory: ')) === true) await event(wait.deps, id, 'UserPromptSubmit');
  };

  describe('the decision after the stops', () => {
    it('gives no line to a worker that ended its turn before its stop, and the line to a busy one and to one that lost a monitor', async () => {
      const made = await make({ workers: { alpha: BUSY.alpha, beta: BUSY.beta, gamma: {} }, program: takesLine });
      await lostMonitor(made.deps, 'gamma');
      const deps = beforeStopOf(made.deps, PANE.alpha, () => event(made.deps, 'alpha', 'Stop'));

      const output = await succeeded(runReboot(deps, { home: HOME }));

      expect(linesOf(made)).toEqual({ beta: LINE, gamma: MONITOR_LINE });
      expect(recordOf(made.deps).rows.filter((row) => row.role === 'worker')).toMatchObject([
        { id: 'alpha', before: 'prompt', line: 'none', result: 'back' },
        { id: 'beta', before: 'busy', line: 'sent', result: 'back' },
        { id: 'gamma', before: 'prompt', line: 'sent', result: 'back' },
      ]);
      expect(recordOf(made.deps).state).toBe('done');
      expect(progressOf(made)).toEqual(expect.arrayContaining([
        'alpha is back. It was idle.',
        'beta is back. It was busy and got the line to continue.',
        'gamma is back. It lost 1 monitor and got the line to continue.',
      ]));
      expect(made.deps.warned).toEqual([]);
      expect(output.failed).toBe(false);
    });

    it.each<[string, (made: Made) => Promise<void>, ((made: Made) => Promise<void>) | null, Record<string, string>, string]>([
      ['ends its turn before its stop', (made) => event(made.deps, 'coordinator', 'UserPromptSubmit'),
        (made) => event(made.deps, 'coordinator', 'Stop'), {}, 'The coordinator is back. It was idle.'],
      ['stays busy', (made) => event(made.deps, 'coordinator', 'UserPromptSubmit'), null,
        { coordinator: LINE }, 'The coordinator is back. It was busy and got the line to continue.'],
      ['is idle and lost a monitor', (made) => lostMonitor(made.deps, 'coordinator'), null,
        { coordinator: MONITOR_LINE }, 'The coordinator is back. It lost 1 monitor and got the line to continue.'],
      ['starts a turn before its stop', async () => {}, (made) => event(made.deps, 'coordinator', 'UserPromptSubmit'),
        { coordinator: LINE }, 'The coordinator is back. It was busy and got the line to continue.'],
    ])('decides for a coordinator that %s', async (_name, seed, late, lines, progress) => {
      const made = await make({ workers: { alpha: {} }, coordinatorEvent: 'Stop' });
      await seed(made);
      const deps = late === null ? made.deps : beforeStopOf(made.deps, made.coordinator, () => late(made));

      await succeeded(runReboot(deps, { home: HOME }));

      expect(linesOf(made)).toEqual(lines);
      expect(progressOf(made)).toContain(progress);
    });

    it.each([
      ['with no flag', false, 'none'],
      ['with off on the disk for the same event', true, 'off'],
    ])('starts a worker with no line when a person sets a hold word before its stop, %s', async (_name, noContinue, word) => {
      const made = await make({ workers: { alpha: BUSY.alpha } });
      const deps = beforeStopOf(made.deps, PANE.alpha, async () => {
        must(await writeHold(made.deps, HOME, 'alpha', workerHold.words.parked));
      });

      const output = await succeeded(runReboot(deps, { home: HOME, noContinue }));

      expect(linesOf(made)).toEqual({});
      expect(resumesOf(made)).toEqual({ alpha: SESSION.alpha });
      expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: word, result: 'back' });
      expect(progressOf(made)).toContain('alpha is back. It has a hold word, so it got no line.');
      expect(made.deps.warned).toEqual([]);
      expect(output.failed).toBe(false);
    });

    it('leaves a worker stopped that a person stops with a mark before its stop', async () => {
      const made = await make({ workers: BUSY });
      const deps = beforeStopOf(made.deps, PANE.alpha, async () => {
        must(await writeStopMark(made.deps, HOME, 'alpha'));
      });

      const output = await succeeded(runReboot(deps, { home: HOME }));

      expect(Object.keys(resumesOf(made))).toEqual(['beta', 'gamma']);
      expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: 'none', result: 'stopped' });
      expect(progressOf(made)).toContain('alpha stays stopped. Start it with "factory worker resume alpha".');
      expect(output.json).toMatchObject({ workers: { resumed: ['beta', 'gamma'], stopped: ['alpha'] } });
      expect(output.failed).toBe(false);
    });

    it('starts a session with no line when its row can not be written after the stops, and warns once', async () => {
      const made = await make({ workers: BUSY, from: 'coordinator' });
      let writes = 0;
      const deps: FakeDeps = { ...made.deps, fs: { ...made.deps.fs, writeTextAtomic: async (path, text, mode) => {
        // The first write is the claim. The second one is the row of alpha after the stops.
        if (path === RECORD && (writes += 1) === 2) return failure('disk full');
        return made.deps.fs.writeTextAtomic(path, text, mode);
      } } };

      const output = await succeeded(runReboot(deps, { home: HOME }));

      expect(linesOf(made)).toEqual({ beta: LINE, gamma: LINE });
      expect(resumesOf(made)).toEqual(SESSION);
      expect(made.deps.warned).toEqual([
        'The recovery record is not up to date for the worker alpha: disk full. It gets no line.',
      ]);
      expect(progressOf(made)).toContain('alpha is back. It was busy. It got no line in this run.');
      expect(output.failed).toBe(false);
    });

    it.each<[string, 'coordinator' | undefined, (args: readonly string[]) => boolean, string]>([
      ['inside the session', 'coordinator', (args) => args[0] === 'capture-pane' && args.includes(PANE.gamma), REBOOT_AGAIN],
      ['outside the session', undefined, (args) => args[0] === 'kill-session', START_AFTER_END],
    ])('starts no pane when another run takes the record, %s, and names the stopped workers', async (_name, from, moment, remedy) => {
      const made = await make({ ...(from === undefined ? {} : { from }) });
      let taken = '';
      const deps = atCall(made.deps, moment, async () => {
        taken = `${JSON.stringify({ ...JSON.parse(made.deps.files.get(RECORD) ?? '{}') as object, runner: { pid: 7, start_ms: 7 } })}\n`;
        made.deps.files.set(RECORD, taken);
      });

      const error = await failed(runReboot(deps, { home: HOME }));

      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(HELD_BY_ANOTHER);
      expect(error.message).toContain('Stopped before this fault: alpha, beta, gamma');
      expect(error.hint).toBe(remedy);
      expect(paneStarts(made)).toBe(0);
      expect(made.deps.files.get(RECORD)).toBe(taken);
    });
  });

  describe('the claim', () => {
    it.each<[string, 'coordinator' | undefined]>([
      ['outside the session', undefined],
      ['inside the session', 'coordinator'],
    ])('writes the record before the first stop, and says sent before each pane, %s', async (_name, from) => {
      const made = await busy(from === undefined ? {} : { from });
      const sentAtStart: string[] = [];
      const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
        if (command === 'tmux' && args[0] === 'new-session') sentAtStart.push(`coordinator ${rowOf(made.deps, NODE)?.line}`);
        if (command === 'tmux' && args[0] === 'split-window') {
          const id = byResume[args[args.indexOf('--resume') + 1] ?? ''];
          if (id !== undefined) sentAtStart.push(`${id} ${rowOf(made.deps, id)?.line}`);
        }
        return made.deps.run(command, args, options);
      } };

      await succeeded(runReboot(deps, { home: HOME }));

      const record = made.events.indexOf(`write ${RECORD}`);
      expect(record).toBeGreaterThanOrEqual(0);
      expect(record).toBeLessThan(made.events.findIndex((what) => what.startsWith('terminate ')));
      expect(sentAtStart).toEqual([
        ...(from === undefined ? ['coordinator sent'] : []), 'alpha sent', 'beta sent', 'gamma sent',
      ]);
      expect(recordOf(made.deps).state).toBe('done');
    });

    it('keeps the old row of the coordinator inside the session, and does not launch it', async () => {
      const made = await busy({ from: 'coordinator' });
      const old = {
        role: 'coordinator', id: NODE, session_id: COORDINATOR_SESSION, unused_id: null, before: 'busy',
        event_at: '2029-12-31T10:00:00.000Z', finished_at: null,
        lost: { command: null, monitor: null, agent: null, wakeup: null, other: null }, line: 'sent', launched_at: null, result: 'back',
      };
      made.deps.seed(RECORD, `${JSON.stringify({
        schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: 0, state: 'done', runner: { pid: 7, start_ms: 7 }, rows: [old],
      })}\n`);

      await succeeded(reboot(made));

      expect(rowOf(made.deps, NODE)).toEqual(old);
      expect(countOf(made, 'new-session')).toBe(0);
      expect(linesOf(made)).toEqual({ alpha: LINE, beta: LINE, gamma: LINE });
    });

    /** A record that another run holds: its process is `RUNNER_PID`. */
    const holdRecord = async (made: Made): Promise<string> => {
      const start = await processStartOf(made.deps, RUNNER_PID);
      if (!start.ok) throw new Error(start.error);
      const text = `${JSON.stringify({
        schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: 0, state: 'running',
        runner: { pid: RUNNER_PID, start_ms: start.value }, rows: [],
      })}\n`;
      made.deps.seed(RECORD, text);
      return text;
    };
    const runnerCheck = (deps: FakeDeps, answer: ReturnType<FakeDeps['isRunning']>): FakeDeps => ({
      ...deps, isRunning: (pid) => (pid === RUNNER_PID ? answer : deps.isRunning(pid)),
    });
    const AT_WORK = 'another start or reboot of this factory folder is at work, so this reboot stops nothing and starts nothing';
    const NOT_CHECKED = 'factory cannot check if an earlier recovery still runs, so this reboot stops nothing and starts nothing';
    const WAIT = 'Wait until it ends, then run "factory reboot" again.';
    const SHUT_DOWN = 'Run "factory shutdown", then run "factory start" in a terminal outside the tmux session.';

    it.each<[string, Setup, ReturnType<FakeDeps['isRunning']>, string, string]>([
      ['is at work, outside the session', {}, ok(true), AT_WORK, WAIT],
      ['is at work, inside the session', { from: 'coordinator' }, ok(true), AT_WORK, WAIT],
      ['is at work, with no session', { sessions: {} }, ok(true), AT_WORK, WAIT],
      ['cannot be checked, outside the session', {}, failure('EPERM'), NOT_CHECKED, SHUT_DOWN],
      ['cannot be checked, inside the session', { from: 'coordinator' }, failure('EPERM'), NOT_CHECKED, SHUT_DOWN],
    ])('stops nothing and starts nothing while the run of the record %s', async (_name, setup, answer, message, hint) => {
      const made = await busy(setup);
      const stored = await holdRecord(made);

      const error = await failed(runReboot(runnerCheck(made.deps, answer), { home: HOME }));

      expect(error.message).toBe(message);
      expect(error.hint).toBe(hint);
      expect(exitCodeOf[error.kind]).toBe(1);
      expectNothingStopped(made);
      expect(paneStarts(made)).toBe(0);
      expect(made.deps.files.get(RECORD)).toBe(stored);
    });

    it('can go on with shutdown and then start when the earlier run can not be checked', async () => {
      const made = await busy();
      await holdRecord(made);
      const deps = runnerCheck(made.deps, failure('EPERM'));
      await failed(runReboot(deps, { home: HOME }));

      await succeeded(runShutdown(deps, { home: HOME }));
      await succeeded(runStart(deps, { home: HOME, dryRun: false }));

      expect(resumesOf(made)).toEqual(SESSION);
      expect(recordOf(made.deps).state).toBe('done');
    });

    /** The deps whose list of the workers fails each time that `fails` says so, from the number of the list. */
    const failingList = (made: Made, fails: (list: number) => boolean): FakeDeps => {
      const listing = made.deps.fs.list;
      let lists = 0;
      return { ...made.deps, fs: { ...made.deps.fs, list: async (path) =>
        path === layoutOf(HOME).workersDir && fails((lists += 1)) ? failure('EIO') : listing(path) } };
    };

    it.each<[string, 'coordinator' | undefined]>([
      ['outside the session', undefined],
      ['inside the session', 'coordinator'],
    ])('reads the workers one time before the first stop, so a second read that would fail stops no launch, %s', async (_name, from) => {
      const made = await busy(from === undefined ? {} : { from });
      const deps = failingList(made, (list) => list > 1 && made.deps.terminated.length === 0);

      const output = await succeeded(runReboot(deps, { home: HOME }));

      expect(resumesOf(made)).toEqual(SESSION);
      expect(linesOf(made)).toEqual({ ...(from === undefined ? { coordinator: LINE } : {}), alpha: LINE, beta: LINE, gamma: LINE });
      expect(made.deps.warned).toEqual([]);
      expect(output.failed).toBe(false);
    });

    it('starts all workers with no line, and says why, when the list of the workers fails one time and no session runs', async () => {
      const made = await busy({ sessions: {} });

      const output = await succeeded(runReboot(failingList(made, (list) => list === 1), { home: HOME }));

      expect(resumesOf(made)).toEqual(SESSION);
      expect(linesOf(made)).toEqual({});
      expect(made.deps.warned).toEqual(['This reboot sends no line to a session, because the workers cannot be listed: EIO.']);
      expect(output.failed).toBe(false);
    });

    it.each<[string, (made: Made) => Promise<{ made: Made; deps: FakeDeps }>, string]>([
      ['git tracks a path of the state folder', async (made) => ({ made, deps: made.deps }), 'git tracks a path of the folder .factory/.'],
      ['the check of git fails', async (made) => ({ made, deps: { ...made.deps, run: async (command, args, options) =>
        command === 'git' && args[1] === HOME && args.includes('ls-files')
          ? exited(128, '', 'fatal: index file corrupt\n')
          : made.deps.run(command, args, options) } }), 'git cannot check if it tracks a path of .factory/'],
      ['the record cannot be written', async (made) => ({ made, deps: { ...made.deps, fs: { ...made.deps.fs,
        writeTextAtomic: async (path, text, mode) =>
          path === RECORD ? failure('disk full') : made.deps.fs.writeTextAtomic(path, text, mode) } } }),
      'the recovery record cannot be written: disk full.'],
    ])('sends no line, writes no record and says why one time, when %s', async (name, change, reason) => {
      const seeded = await busy(name === 'git tracks a path of the state folder' ? { tracked: ['.factory/lessons.md'] } : {});
      const { made, deps } = await change(seeded);

      const output = await succeeded(runReboot(deps, { home: HOME }));

      expect(linesOf(made)).toEqual({});
      expect(resumesOf(made)).toEqual(SESSION);
      expect(made.deps.files.has(RECORD)).toBe(false);
      expect(made.deps.warned.filter((line) => line.startsWith('This reboot sends no line to a session, because '))).toEqual([
        expect.stringContaining(reason),
      ]);
      // One line for each of the three workers, and one for the coordinator.
      expect(made.deps.noted).toEqual([
        expect.stringMatching(/^1 of 3: alpha is back\. /),
        expect.stringMatching(/^2 of 3: beta is back\. /),
        expect.stringMatching(/^3 of 3: gamma is back\. /),
        expect.stringMatching(/^The coordinator is back\. /),
      ]);
      expect(output.failed).toBe(false);
    });
  });

  describe('a worker that is made during the reboot', () => {
    const NEW_WORKER =
      'The worker gamma was made during this reboot, so it did not start again. Run "factory worker resume gamma".';
    const NOT_CHECKED = 'The workers are not checked: tmux list-panes failed (exit code 1): no answer.';

    /** A reboot of alpha and beta. `atStop` runs at the stop of the session, after the claim of the record. */
    const rebootWith = async (setup: Setup, atStop: (made: Made) => Promise<void>, before: (made: Made) => Promise<void> = async () => {}) => {
      const made = await busy({ workers: { alpha: BUSY.alpha, beta: BUSY.beta }, ...setup });
      await before(made);
      const deps = atCall(made.deps, (args) => args[0] === 'kill-session', () => atStop(made));
      return { made, output: await succeeded(runReboot(deps, { home: HOME })) };
    };
    const makeGamma = (made: Made): Promise<void> => seedWorker(made.deps, 'gamma', {}, true);

    it('names it with the command that starts it, and exits 1', async () => {
      const { made, output } = await rebootWith({}, makeGamma);
      expect(made.deps.warned).toEqual([NEW_WORKER]);
      expect(output.failed).toBe(true);
      expect(output.exitCode).toBeUndefined();
      expect(Object.keys(resumesOf(made))).toEqual(['alpha', 'beta']);
    });

    it.each<[string, Setup, (made: Made) => Promise<void>]>([
      ['no worker is made', {}, async () => {}],
      ['the new worker has a stop mark', {}, async (made) => {
        await makeGamma(made);
        must(await writeStopMark(made.deps, HOME, 'gamma'));
      }],
      ['the run has no record, so the new worker starts too', { tracked: ['.factory/lessons.md'] }, makeGamma],
    ])('says nothing of it and exits 0, when %s', async (_name, setup, atStop) => {
      const { made, output } = await rebootWith(setup, atStop);
      expect(made.deps.warned.filter((line) => line.includes('was made during this reboot'))).toEqual([]);
      expect(output.failed).toBe(false);
    });

    it.each<[string, Setup]>([
      ['has a record', {}],
      ['has no record', { tracked: ['.factory/lessons.md'] }],
    ])('does not name a second time a worker that the run launched and that ended again, when the run %s', async (_name, setup) => {
      const program: Program = async (wait) => {
        if (wait.resumeId === SESSION.beta) return endsPane(wait);
        await startsSessions(HOME, byResume)(wait);
      };
      const { made, output } = await rebootWith({ ...setup, program }, async () => {});
      expect(made.deps.warned.filter((line) => line.includes('was made during this reboot'))).toEqual([]);
      expect(made.deps.warned.filter((line) => line.includes('beta'))).toHaveLength(1);
      expect(output.failed).toBe(true);
    });

    it('says that the workers are not checked, when the panes cannot be read after the start', async () => {
      const made = await busy();
      // The run is marked as done when the start ends, so only a later read of the panes fails.
      const deps: FakeDeps = { ...made.deps, run: async (command, args, options) =>
        command === 'tmux' && args[0] === 'list-panes' && recordOf(made.deps).state === 'done'
          ? exited(1, '', 'no answer\n')
          : made.deps.run(command, args, options) };
      const output = await succeeded(runReboot(deps, { home: HOME }));
      expect(made.deps.warned).toEqual([NOT_CHECKED]);
      expect(output.failed).toBe(false);
    });
  });

  describe('a run that fails', () => {
    it.each<[string, 'coordinator' | undefined, readonly string[]]>([
      ['outside the session', undefined, [NODE, 'alpha', 'beta', 'gamma']],
      ['inside the session', 'coordinator', ['alpha', 'beta', 'gamma']],
    ])('marks the run as done after a fault in a stop, keeps the rows open, and a start then launches the stopped workers, %s', async (
      _name, from, owners,
    ) => {
      const made = await busy({ stuck: 'gamma', ...(from === undefined ? {} : { from }) });

      const error = await failed(reboot(made));

      expect(error.hint).toBe(REBOOT_AGAIN);
      expect(recordOf(made.deps).state).toBe('done');
      expect(recordOf(made.deps).rows.map((row) => [row.id, row.line, row.result])).toEqual(
        owners.map((id) => [id, 'owed', 'pending']),
      );

      await succeeded(runStart(made.deps, { home: HOME, dryRun: false }));

      expect(linesOf(made)).toEqual({ alpha: LINE, beta: LINE });
      expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: 'sent', result: 'back' });
    });

    it('marks the run as done when the new session does not start', async () => {
      const made = await make({ failing: 'new-session' });
      await failed(reboot(made));
      expect(recordOf(made.deps).state).toBe('done');
    });
  });

  describe('with --no-continue', () => {
    it.each<[string, 'coordinator' | undefined, readonly string[]]>([
      ['outside the session', undefined, ['alpha', 'beta', 'gamma', 'The coordinator']],
      ['inside the session', 'coordinator', ['alpha', 'beta', 'gamma']],
    ])('launches every session with no prompt word, and names the busy ones, %s', async (_name, from, names) => {
      const made = await busy(from === undefined ? {} : { from });

      expect(await runCli(['reboot', '--home', HOME, '--no-continue'], made.deps, captureSink())).toBe(0);

      expect(linesOf(made)).toEqual({});
      expect(resumesOf(made)).toEqual(SESSION);
      expect([...progressOf(made)].sort()).toEqual(names.map((who) => `${who} is back. It was busy. It got no line in this run.`).sort());
      expect(recordOf(made.deps).rows.map((row) => row.line)).toEqual(names.map(() => 'off'));
    });
  });

  describe('the exit code counts each session that did not come back', () => {
    const TRUST_SCREEN = 'Quick safety check: Is this a project you created or one you trust?\n> 1. Yes, I trust this folder\n  2. No, exit\n';
    const silentBeta: Program = async (wait) => {
      if (wait.resumeId === SESSION.beta) return;
      await startsSessions(HOME, byResume)(wait);
    };
    const waiting: Setup = { coordinatorProgram: 'silent', coordinatorScreen: TRUST_SCREEN };

    it.each<[string, Setup, number]>([
      ['a coordinator that is not back', { coordinatorProgram: 'silent' }, 1],
      ['a coordinator that waits', waiting, 3],
      ['a coordinator and a worker that wait', { ...waiting, newPaneScreen: TRUST_SCREEN, program: silentBeta }, 3],
      ['a coordinator that waits and a worker that failed', { ...waiting, workers: { alpha: {}, beta: { settings: BAD_SETTINGS } } }, 1],
    ])('exits for %s', async (_name, setup, code) => {
      const made = await make(setup);
      expect(await runCli(['reboot', '--home', HOME], made.deps, captureSink())).toBe(code);
    });

    it('names a coordinator that ended, with the remedy of start, and exits 1', async () => {
      const made = await make({ newCoordinatorEnds: true, coordinatorProgram: 'silent', coordinatorResumes: true });

      const output = await succeeded(reboot(made));

      expect(textOf(output)).toContain('The coordinator of the session demo has ended.');
      expect(textOf(output)).toContain('Then run "factory start --home /w/node" again.');
      expect(textOf(output)).not.toContain('The coordinator resumes its earlier conversation.');
      expect(output.json).toMatchObject({ coordinatorResumed: false, coordinatorEnded: true });
      expect(output.failed).toBe(true);
      expect(output.exitCode).toBeUndefined();
    });

    it('names a coordinator that ended also for a run with no record', async () => {
      const made = await make({
        newCoordinatorEnds: true, coordinatorProgram: 'silent', coordinatorResumes: true, tracked: ['.factory/lessons.md'],
      });

      const output = await succeeded(reboot(made));

      expect(textOf(output)).toContain('The coordinator of the session demo has ended.');
      expect(textOf(output)).not.toContain('The coordinator resumes its earlier conversation.');
      expect(output.failed).toBe(true);
    });

    it('exits 1 when the workers can not be listed after the session started', async () => {
      const made = await make();
      const listing = made.deps.fs.list;
      const deps: FakeDeps = { ...made.deps, fs: { ...made.deps.fs, list: async (path) =>
        path === layoutOf(HOME).workersDir && countOf(made, 'new-session') > 0 ? failure('cannot list the workers') : listing(path) } };

      const output = await succeeded(runReboot(deps, { home: HOME }));

      expect(output.failed).toBe(true);
      expect(output.exitCode).toBeUndefined();
    });
  });
});
