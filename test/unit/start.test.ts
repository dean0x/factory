import { describe, expect, it } from 'vitest';
import { sha256Hex, renderBlock } from '../../src/blocks/managed.js';
import { exitCodeOf, failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { renderStartFiles, startAgain, type StartOptions } from '../../src/commands/start.js';
import { runStart } from '../helpers/package-registry.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { shellWord } from '../../src/core/shell-word.js';
import { ok } from '../../src/core/result.js';
import { stripScript } from '../../src/launch/argv.js';
import { writeBackground } from '../../src/workers/background.js';
import { coordinatorReadArgs } from '../../src/launch/tmux.js';
import {
  commands, env, hookNames, tmuxNames,
  trackedFiles,
} from '../../src/names.js';
import { SHARE_LIST_PART, STATE_GITIGNORE } from '../../src/state/files.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeCoordinatorSession, writeLastSeen } from '../../src/workers/last-seen.js';
import { newProxyAnswers } from '../../src/workers/launch.js';
import { claimRecovery, readSessionFacts } from '../../src/workers/recovery.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { writeStopMark } from '../../src/workers/stop-mark.js';
import { claudeFileText, noSetupTexts, workerFileText } from '../helpers/blocks.js';
import {
  createFakeDeps,
  exited,
  FAKE_PROGRAM_ARGV,
  registerRoot,
  withFailingWrites,
  withFsWatch,
  type FakeDeps,
  type FetchHandler,
  type PromptHandler,
  type RunCall,
} from '../helpers/fake-deps.js';
import { CLAUDE_ENV, lastEventOf, seedConversations } from '../helpers/conversation.js';
import { gitHandler, noGitFilters, NO_REPO_AT_MOUNT_POINT, withoutStateWords } from '../helpers/git-fake.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { boxedScreen, recordedScreen } from '../helpers/screens.js';
import { expectShortOutput, plainText } from '../helpers/short-output.js';
import { procStatPath, procStatText } from '../helpers/ps-fake.js';
import { captureSink } from '../helpers/sink.js';
import { chainOf, tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { launchWordsOf } from '../helpers/worker-launch-words.js';
import { endsPane, startsSessions, withCoordinator, withProgram, type CoordinatorProgram, type Program } from '../helpers/worker-program.js';

const HOME = '/w/node';
const COORDINATOR = '/w/node/coordinator';
/** The words of the board pane after the separator: the program of the fake deps, then the follow view of the home. */
const BOARD_WORDS = [...FAKE_PROGRAM_ARGV, 'item', 'list', '--follow', '--home', HOME];
const CLAUDE_FILE = '/w/node/coordinator/CLAUDE.md';
const SETTINGS_FILE = '/w/node/coordinator/.claude/settings.local.json';
/** The settings file as the writer of the hook settings leaves it. */
const OWN_SETTINGS = `${JSON.stringify(ownSettingsEntries, null, 2)}\n`;
const STATE_DIR = '/w/node/.factory';
const GIT_DIR = '/w/node/.factory/.git';
const GITIGNORE = '/w/node/.gitignore';
const RUNTIME_DIR = '/w/node/.factory/state';
const PROXY_URL = 'http://127.0.0.1:8080/secret-path';
const SET_SESSION_MARKER = `set-environment -t =demo ${env.session} demo`;
const KEEP_PANE = 'set-option -w -t =demo:view remain-on-exit on';
const LAUNCH_BASE = [
  '/bin/sh',
  '-c',
  stripScript,
  'factory-launch',
  'env',
  '-u',
  'ANTHROPIC_BASE_URL',
  'PATH=/bin',
  'FACTORY_HOME=/w/node',
  'FACTORY_SESSION=demo',
  'claude',
  '--permission-mode',
  'auto',
  '--effort',
  'high',
  '--name',
  'demo',
];
/** The folders that the launch adds: the state folder first, then each project. */
const LAUNCH_DIRS = ['--add-dir', '/w/node/.factory', '--add-dir', '/w/node/web'];

interface Setup {
  readonly tmux?: TmuxFixture;
  readonly env?: Record<string, string | undefined>;
  readonly tty?: boolean;
  /** Overrides `tty` for the output only. */
  readonly stdoutTty?: boolean;
  /** False: the local record for the home trust step is missing. */
  readonly homeTrustDone?: boolean;
  readonly config?: FactoryConfig;
  readonly fetch?: FetchHandler;
  /** The programs on PATH. Default: tmux and claude. */
  readonly tools?: readonly string[];
  readonly links?: Record<string, string>;
  /** The top folder of the git work tree that holds the home. Default: the home is in no work tree. */
  readonly workTree?: string;
  /** The current folder. Default: /w. */
  readonly cwd?: string;
  /** False: the factory list has no entry for the home. Default: true. */
  /** False: the home has no coordinator folder. Default: true. */
  readonly coordinatorFolder?: boolean;
  /** The text of coordinator/CLAUDE.md. Default: the blocks as the package renders them for the config. False: no file. */
  readonly claudeFile?: string | false;
  /** The text of coordinator/.claude/settings.local.json. Default: the own entries, so `start` writes nothing. False: no file. */
  readonly hookSettings?: string | false;
  /** The paths of the project folders that exist in the home. Default: the folder of each project of the config. */
  readonly projectFolders?: readonly string[];
  /** The paths that git tracks in the home. Default: none. */
  readonly tracked?: readonly string[];
  /** The paths that git ignores in the home. Default: git ignores every path. */
  readonly ignored?: readonly string[];
  /** The text of the root `.gitignore`. Default: the share list. */
  readonly gitignore?: string;
  /** True: `git check-ignore` fails with exit code 128 for every path. Default: it answers. */
  readonly ignoreFails?: boolean;
  /** True: the home is the top folder of no git work tree, so git can not list its files. */
  readonly noRepo?: boolean;
  /** What git prints on stderr for a folder that no work tree holds. Default: the plain line. */
  readonly noRepoText?: string;
  /** The answer to a question. Default: no answer, so a question fails the command. */
  readonly prompt?: PromptHandler;
  /**
   * The state folder is a git repo of its own. It answers the status, the identity, the staging and the commit.
   * `status` is the porcelain text of `git status` (default: no change). `commitExit` is the exit code of the commit.
   */
  readonly stateRepo?: { readonly status?: string; readonly commitExit?: number };
  /** True: `git ls-files -z` fails for the home. */
  readonly listFails?: boolean;
  /** What the hooks of a new coordinator write (`withCoordinator`). */
  readonly coordinatorProgram?: CoordinatorProgram;
}

/**
 * A fake of git. It knows the top folder of the work tree, and for the home it answers the questions of the root checks:
 * the top of the work tree, the tracked paths and the ignore rules. The tmux log does not record its calls.
 */
const gitAnswer = (setup: Setup, { handler } = gitHandler({ saves: { [STATE_DIR]: {} } })) => (call: RunCall) => {
  const command = withoutStateWords(call.args).slice(2).join(' ');
  if (setup.stateRepo !== undefined && call.args[1] === STATE_DIR) {
    if (command === 'check-attr -z --stdin filter') return noGitFilters(call.input);
    if (command === '--no-optional-locks status --porcelain -z --untracked-files=all --ignore-submodules=dirty') return exited(0, setup.stateRepo.status ?? '');
    if (command === 'config user.name' || command === 'config user.email') return exited(0, 'Git User\n');
    if (command === 'rev-parse --absolute-git-dir') return exited(0, `${GIT_DIR}\n`);
    const exit = setup.stateRepo.commitExit ?? 0;
    if (command.includes(' commit ') || (exit !== 0 && command.startsWith('update-ref '))) return exited(exit);
    if (/^(add|rm|reset)\b/.test(command)) return exited(0);
    return handler(call);
  }
  if (call.args.includes('--show-toplevel') && setup.workTree !== undefined) return exited(0, `${setup.workTree}\n`);
  if (setup.noRepo !== true) {
    if (command === 'rev-parse --is-inside-work-tree --show-prefix') return exited(0, 'true\n\n');
    if (command === 'ls-files -z' && setup.listFails === true) return exited(128, '', 'fatal: index file corrupt\n');
    if (command === 'ls-files -z') return exited(0, (setup.tracked ?? []).map((path) => `${path}\0`).join(''));
    if (call.args[2] === 'check-ignore') {
      if (setup.ignoreFails === true) return exited(128, '', 'fatal: check-ignore failed\n');
      const asked = call.args.slice(call.args.indexOf('--') + 1);
      const rules = setup.ignored;
      return asked.every((path) => rules === undefined || rules.includes(path)) ? exited(0) : exited(1);
    }
  }
  return exited(128, '', setup.noRepoText ?? 'fatal: not a git repository\n');
};

const withProxy = (onFail: 'stop' | 'direct'): FactoryConfig => {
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

const make = (setup: Setup = {}): { deps: FakeDeps; tmux: TmuxLog } => {
  const { handler, log } = tmuxHandler(setup.tmux);
  // The state folder is a git repo of its own, as `init` makes it.
  const git = gitAnswer({ ...setup, stateRepo: setup.stateRepo ?? {} });
  const tty = setup.tty ?? false;
  const deps = createFakeDeps({
    cwd: setup.cwd ?? '/w',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state', ...CLAUDE_ENV, ...setup.env },
    run: (call) => (call.command === 'git' ? git(call) : handler(call)),
    stdinIsTTY: tty,
    stdoutIsTTY: setup.stdoutTty ?? tty,
    ...(setup.prompt === undefined ? {} : { prompt: setup.prompt }),
    ...(setup.fetch === undefined ? {} : { fetch: setup.fetch }),
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  for (const tool of setup.tools ?? ['tmux', 'claude']) deps.seed(`/bin/${tool}`, '');
  deps.seedDir(GIT_DIR);
  deps.seedDir(RUNTIME_DIR);
  if (setup.homeTrustDone !== false) deps.seed(homeTrustRecord, '0\n');
  const config = setup.config ?? sampleConfig();
  seedConfig(deps, HOME, config);
  deps.seed(GITIGNORE, setup.gitignore ?? SHARE_LIST_PART);
  deps.seed(layoutOf(HOME).stateGitignoreFile, STATE_GITIGNORE);
  deps.seed(layoutOf(HOME).workerMd, workerFileText(config, noSetupTexts));
  if (setup.coordinatorFolder !== false) deps.seedDir(COORDINATOR);
  if (setup.coordinatorFolder !== false && setup.claudeFile !== false) {
    deps.seed(CLAUDE_FILE, setup.claudeFile ?? claudeFileText(config));
  }
  if (setup.coordinatorFolder !== false && setup.hookSettings !== false) {
    deps.seed(SETTINGS_FILE, setup.hookSettings ?? OWN_SETTINGS);
  }
  for (const path of setup.projectFolders ?? config.recipe.projects.map((project) => project.path)) {
    deps.seedDir(`${HOME}/${path}`);
  }
  for (const path of setup.tracked ?? []) if (!deps.files.has(`${HOME}/${path}`)) deps.seed(`${HOME}/${path}`, 'text\n');
  registerRoot(deps, HOME, config.core.node.id);
  // The record of a recovery holds the start of the process of this run.
  deps.seed(procStatPath(deps.pid), procStatText(deps.pid, 'node', 100));
  return { deps: withCoordinator(deps, config.core.node.id, setup.coordinatorProgram), tmux: log };
};

/** The line under the warning about a coordinator that has ended, with a pane or with none. */
const ENDED_REMEDY = 'If its pane is still there, the window view shows why. ' +
  'Remove the session with "tmux kill-session -t =demo". Then run "factory start --home /w/node" again.';
const homeTrustRecord = `${RUNTIME_DIR}/home-trust-done`;
const homeTrustRemedy = `Run "claude" once in ${HOME} and answer yes there if you trust the folder.`;
const startFactory = async (deps: FakeDeps, options: Partial<StartOptions> = {}) =>
  runStart(deps, { home: HOME, dryRun: false, ...options });

const succeeded = async (deps: FakeDeps, options: Partial<StartOptions> = {}) => {
  const result = await startFactory(deps, options);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const answers: FetchHandler = () => ok({ status: 200 });
const silent: FetchHandler = () => failure('no answer');

describe('start:a new session', () => {
  it('runs the tmux calls in order, with the launch of the coordinator in the first one', async () => {
    const { deps, tmux } = make();
    await succeeded(deps);
    expect(tmux.commands().filter((line) => !/^(?:-u )?(?:display-message|capture-pane) /.test(line))).toEqual([
      '-V',
      'has-session -t =demo',
      `new-session -d -s demo -n view -c ${COORDINATOR} -- ${[...LAUNCH_BASE, ...LAUNCH_DIRS].join(' ')} ; ${KEEP_PANE}`,
      SET_SESSION_MARKER,
      'set-option -p -t =demo:view.{left} @node demo',
      'set-option -t =demo: @factory_home /w/node',
      `split-window -d -h -t =demo:view -c ${COORDINATOR} -- ${BOARD_WORDS.join(' ')}`,
      'set-option -p -t =demo:view.{right} @slot board',
      `new-window -d -t =demo: -n workers -c ${COORDINATOR} ; set-option -p -t =demo:workers @factory_spare 1`,
    ]);
  });

  it('starts the board pane with the program words and the follow view of the home as separate words', async () => {
    const { deps, tmux } = make();
    await succeeded(deps);
    const split = tmux.calls.find((call) => call.args[0] === 'split-window')?.args ?? [];
    expect(split.slice(split.indexOf('--') + 1)).toEqual(BOARD_WORDS);
    expect(tmux.panes().find((pane) => pane.options['@slot'] === 'board')?.command).toEqual(BOARD_WORDS);
  });

  it('starts no session when the path of its own program is not known, because the board pane has no program', async () => {
    const { deps, tmux } = make();
    const result = await startFactory({ ...deps, programArgv: [] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) expect(result.error.message).toContain('does not know the path of its own program');
    expect(tmux.commands().filter((line) => line.startsWith('new-session') || line.startsWith('split-window'))).toEqual([]);
    expect(tmux.sessions().size).toBe(0);
  });

  it('starts in the coordinator folder, with the root as the home, and adds no folder for the root', async () => {
    const { deps, tmux } = make();
    await succeeded(deps);
    const start = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    expect(start[start.indexOf('-c') + 1]).toBe(COORDINATOR);
    expect(start).toContain('FACTORY_HOME=/w/node');
    const added = start.flatMap((arg, index) => (arg === '--add-dir' ? [start[index + 1]] : []));
    expect(added).toEqual([STATE_DIR, '/w/node/web']);
    expect(added).not.toContain(HOME);
    expect(tmux.commands()).toContain('set-option -t =demo: @factory_home /w/node');
  });

  it('sets remain-on-exit in the call that starts the session, so the pane cannot end before the option applies', async () => {
    const { deps, tmux } = make();
    await succeeded(deps);
    const keeping = tmux.calls.filter((call) => call.args.includes('remain-on-exit'));
    expect(keeping).toHaveLength(1);
    expect(keeping[0]?.args[0]).toBe('new-session');
    const args = keeping[0]?.args ?? [];
    expect(args.slice(args.indexOf(';'))).toEqual([';', 'set-option', '-w', '-t', '=demo:view', 'remain-on-exit', 'on']);
  });

  it('keeps the session and finishes the start when the program of the coordinator ends at once', async () => {
    const { deps, tmux } = make({ tmux: { programEndsAtOnce: true } });
    const output = await succeeded(deps);
    expect(tmux.sessions().has('demo')).toBe(true);
    expect(tmux.commands().some((line) => line.startsWith('kill-session'))).toBe(false);
    expect(tmux.commands()).toContain(`new-window -d -t =demo: -n workers -c ${COORDINATOR} ; set-option -p -t =demo:workers @factory_spare 1`);
    expect(output.json).toMatchObject({ started: true });
  });

  it('keeps a PATH that ends in a semicolon as one word of the launch, and not as the end of a command', async () => {
    const { deps, tmux } = make({ env: { PATH: '/bin:/opt/claude/bin;' } });
    await succeeded(deps);
    const start = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    const [launch, keepPane] = chainOf(start);
    expect(chainOf(start)).toHaveLength(2);
    expect(launch).toContain('PATH=/bin:/opt/claude/bin;');
    expect(launch?.slice(-2)).toEqual(['--add-dir', '/w/node/web']);
    expect(keepPane).toEqual(['set-option', '-w', '-t', '=demo:view', 'remain-on-exit', 'on']);
  });

  it('gives the PATH of this process to the launch, so the PATH of the tmux server does not matter', async () => {
    const { deps, tmux } = make({ env: { PATH: '/opt/claude/bin:/bin' } });
    await succeeded(deps);
    const launch = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    expect(launch).toContain('PATH=/opt/claude/bin:/bin');
    expect(launch.indexOf('PATH=/opt/claude/bin:/bin')).toBeLessThan(launch.indexOf('claude'));
  });

  it('puts the session marker in the environment of the session only, before any other window or pane exists', async () => {
    const { deps, tmux } = make();
    await succeeded(deps);
    const commands = tmux.commands();
    const marker = commands.indexOf(SET_SESSION_MARKER);
    expect(marker).toBeGreaterThan(commands.findIndex((line) => line.startsWith('new-session')));
    expect(marker).toBeLessThan(commands.findIndex((line) => line.startsWith('split-window')));
    expect(marker).toBeLessThan(commands.findIndex((line) => line.startsWith('new-window')));
    expect(tmux.calls.some((call) => call.args.includes(env.session) && call.args.includes('-g'))).toBe(false);
  });

  it('puts no proxy in the environment of the session when the config names a proxy', async () => {
    const { deps, tmux } = make({ config: withProxy('stop'), fetch: answers });
    await succeeded(deps);
    expect(tmux.calls.filter((call) => call.args[0] === 'set-environment').map((call) => call.args)).toEqual([
      ['set-environment', '-t', '=demo', env.session, 'demo'],
    ]);
  });

  it('runs every tmux call with the environment of the process, so the panes get the locale of the person', async () => {
    const { deps, tmux } = make();
    await succeeded(deps);
    const startCalls = tmux.calls.filter((call) => call.args[0] !== '-V');
    expect(startCalls.length).toBeGreaterThan(5);
    expect(startCalls.every((call) => call.inheritEnv === true)).toBe(true);
  });

  it('prints how to attach, and says in JSON that it started and did not attach', async () => {
    const { deps } = make();
    const output = await succeeded(deps);
    expect(output.lines.at(-1)?.text).toBe('Session demo runs. Attach with: tmux attach -t demo');
    expect(output.json).toEqual({
      schema: 'factory.start/v1',
      session: 'demo',
      started: true,
      attached: false,
      proxy: null,
      coordinatorResumed: false,
      workers: { resumed: [], started: [], skipped: [], failed: [] },
    });
    expect(output.failed).toBe(false);
  });

  it('prints a short output', async () => {
    const { deps } = make();
    expectShortOutput(plainText(await succeeded(deps)));
  });

  it('adds one --add-dir for each project, with the absolute path', async () => {
    const config = sampleConfig();
    const second = { ...config.recipe.projects[0]!, id: 'api', url: 'https://github.com/acme/api', path: 'api' };
    const { deps, tmux } = make({ config: { ...config, recipe: { ...config.recipe, projects: [...config.recipe.projects, second] } } });
    await succeeded(deps);
    const call = tmux.calls.find((candidate) => candidate.args[0] === 'new-session')?.args ?? [];
    const launch = call.slice(call.indexOf('--') + 1, call.indexOf(';'));
    expect(launch.slice(launch.indexOf('--add-dir'))).toEqual([...LAUNCH_DIRS, '--add-dir', '/w/node/api']);
  });

  describe('a project folder that is missing', () => {
    const twoProjects = (): FactoryConfig => {
      const config = sampleConfig();
      const second = { ...config.recipe.projects[0]!, id: 'api', url: 'https://github.com/acme/api', path: 'api' };
      return { ...config, recipe: { ...config.recipe, projects: [...config.recipe.projects, second] } };
    };

    it('warns with the path of the folder and adds no --add-dir for it', async () => {
      const { deps, tmux } = make({ config: twoProjects(), projectFolders: ['web'] });
      await succeeded(deps);
      const call = tmux.calls.find((candidate) => candidate.args[0] === 'new-session')?.args ?? [];
      const added = call.flatMap((arg, index) => (arg === '--add-dir' ? [call[index + 1]] : []));
      expect(added).toEqual([STATE_DIR, '/w/node/web']);
      expect(deps.warned).toEqual([expect.stringContaining('/w/node/api')]);
      expect(deps.warned.join(' ')).toContain('missing');
    });

    it('warns once, before the session starts and the person goes into it', async () => {
      const { deps, tmux } = make({ projectFolders: [], tty: true });
      const before: string[] = [];
      const watched: FakeDeps = { ...deps, warn: (message) => { before.push(message, ...tmux.commands().filter((line) => line.startsWith('new-session'))); } };
      const output = await succeeded(watched);
      expect(before).toEqual([expect.stringContaining('/w/node/web')]);
      expect(output.json).toMatchObject({ started: true, attached: true });
      expect(output.warnings).toEqual([]);
    });

    it('still starts the session', async () => {
      const { deps, tmux } = make({ config: twoProjects(), projectFolders: [] });
      await succeeded(deps);
      expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(true);
    });

    it('treats a project path that is a file as a missing folder', async () => {
      const { deps } = make({ projectFolders: [] });
      deps.seed('/w/node/web', 'not a folder');
      await succeeded(deps);
      expect(deps.warned).toEqual([expect.stringContaining('/w/node/web')]);
    });

    it('warns in the dry run, too', async () => {
      const { deps } = make({ projectFolders: [] });
      const output = await succeeded(deps, { dryRun: true });
      expect(output.warnings).toEqual([expect.stringContaining('/w/node/web')]);
    });

    it('gives no warning when every folder is there', async () => {
      const { deps } = make();
      expect((await succeeded(deps)).warnings).toEqual([]);
    });
  });

  it('passes the model and the effort of the config', async () => {
    const config = sampleConfig();
    const { deps, tmux } = make({
      config: { ...config, core: { ...config.core, session: { ...config.core.session, model: 'opus', effort: 'max' } } },
    });
    await succeeded(deps);
    const launch = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    expect(launch.slice(launch.indexOf('--effort'), launch.indexOf('--effort') + 4)).toEqual(['--effort', 'max', '--model', 'opus']);
  });

  it('accepts a tmux that has a letter or a prefix in its version', async () => {
    for (const version of ['tmux 3.5a', 'tmux next-3.7', 'tmux 3.0', 'tmux 10.1']) {
      const { deps, tmux } = make({ tmux: { version } });
      await succeeded(deps);
      expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(true);
    }
  });
});

describe('start:the reviews folder', () => {
  const REVIEWS = layoutOf(HOME).reviewsDir;

  it('makes the reviews folder with mode 0700 in a real run', async () => {
    const { deps } = make();
    await succeeded(deps);
    expect(deps.dirs.has(REVIEWS)).toBe(true);
    expect(deps.modes.get(REVIEWS)).toBe(0o700);
  });

  it('makes no folder in a dry run', async () => {
    const { deps } = make();
    await succeeded(deps, { dryRun: true });
    expect(deps.dirs.has(REVIEWS)).toBe(false);
  });

  it('makes the folder also when the session runs already', async () => {
    const { deps } = make({ tty: true, tmux: { sessions: { demo: HOME } } });
    await succeeded(deps);
    expect(deps.modes.get(REVIEWS)).toBe(0o700);
  });

  it('keeps the files and the mode of a folder that is there', async () => {
    const { deps } = make();
    deps.seed(`${REVIEWS}/item-1.md`, 'Looks fine.\n');
    deps.modes.set(REVIEWS, 0o755);
    await succeeded(deps);
    expect(deps.files.get(`${REVIEWS}/item-1.md`)).toBe('Looks fine.\n');
    expect(deps.modes.get(REVIEWS)).toBe(0o755);
  });

  it('is a failure for a file in the place of the folder, and starts no session', async () => {
    const { deps, tmux } = make();
    deps.seed(REVIEWS, 'not a folder');
    const result = await startFactory(deps);
    expect(!result.ok && exitCodeOf[result.error.kind]).toBe(1);
    expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(false);
  });
});

describe('start: the home trust step', () => {
  it('opens the step before a new coordinator starts', async () => {
    const { deps, tmux } = make({ tty: true, homeTrustDone: false });
    const runAttached: FakeDeps['runAttached'] = (command, args, options) => {
      if (args.at(-1) === '/exit') expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(false);
      return deps.runAttached(command, args, options);
    };
    const output = await succeeded({ ...deps, runAttached });
    expect(output.json).toMatchObject({ started: true });
    expect(deps.attached.map(({ command }) => command)).toEqual(['/bin/sh', 'tmux']);
    expect(deps.attached[0]?.args.at(-1)).toBe('/exit');
    expect(deps.files.has(homeTrustRecord)).toBe(true);
  });

  it('starts without the step and warns once when stdout is not a terminal', async () => {
    const { deps } = make({ tty: true, stdoutTty: false, homeTrustDone: false });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.attached).toEqual([]);
    expect(deps.files.has(homeTrustRecord)).toBe(false);
    expect(deps.warned.filter((line) => line.includes(homeTrustRemedy))).toHaveLength(1);
  });

  it.each(['--dry-run', '--json'])('does not open the step with %s', async (flag) => {
    const { deps } = make({ tty: true, homeTrustDone: false });
    expect(await runCli(['start', '--home', HOME, flag], deps, captureSink())).toBe(0);
    expect(deps.attached.some(({ args }) => args.at(-1) === '/exit')).toBe(false);
    expect(deps.files.has(homeTrustRecord)).toBe(false);
    expect(deps.warned).not.toContain(homeTrustRemedy);
  });

  it('does not open the step when it only attaches to a session', async () => {
    const { deps } = make({ tty: true, homeTrustDone: false, tmux: { sessions: { demo: HOME } } });
    expect((await succeeded(deps)).json).toMatchObject({ started: false, attached: true });
    expect(deps.attached.map(({ command }) => command)).toEqual(['tmux']);
    expect(deps.files.has(homeTrustRecord)).toBe(false);
  });
});

describe('start:attach', () => {
  it('attaches with the terminal when a person types and reads, outside tmux', async () => {
    const { deps, tmux } = make({ tty: true });
    const output = await succeeded(deps);
    expect(deps.attached).toEqual([{ command: 'tmux', args: ['attach', '-t', '=demo'], cwd: undefined }]);
    expect(tmux.commands().some((line) => line.startsWith('switch-client'))).toBe(false);
    expect(output.json).toMatchObject({ started: true, attached: true });
    expect(output.lines.at(-1)?.text).toBe('Left the session demo. It still runs.');
  });

  it('switches the tmux client when it runs inside tmux', async () => {
    const { deps, tmux } = make({ tty: true, env: { TMUX: '/private/tmp/tmux-1/default,1,0' } });
    const output = await succeeded(deps);
    expect(deps.attached).toEqual([]);
    expect(tmux.commands()).toContain('switch-client -t =demo');
    expect(output.json).toMatchObject({ attached: true });
    expect(output.lines.at(-1)?.text).toBe('Switched to the session demo.');
  });

  it('only prints when the output is not a terminal, also when the input is one', async () => {
    const { deps } = make({ tty: true, stdoutTty: false });
    expect(deps.stdinIsTTY).toBe(true);
    const output = await succeeded(deps);
    expect(deps.attached).toEqual([]);
    expect(output.json).toMatchObject({ attached: false });
  });

  it('attaches with no options', async () => {
    const { deps } = make({ tty: true });
    await succeeded(deps);
    expect(deps.attached).toEqual([{ command: 'tmux', args: ['attach', '-t', '=demo'] }]);
  });

  it.each([
    ['ends with a non-zero exit code', { kind: 'code', code: 1 }, 'attach ended with exit code 1'],
    ['is ended by a signal', { kind: 'signal', signal: 'SIGTERM', number: 15 }, 'tmux was stopped by SIGTERM'],
    ['does not start', { kind: 'spawn', code: 'ENOENT' }, 'cannot run tmux: ENOENT'],
  ] as const)('fails when the attach %s', async (_name, end, text) => {
    const { deps } = make({ tty: true });
    const broken = { ...deps, runAttached: async () => end };
    const result = await runStart(broken, { home: HOME, dryRun: false });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) expect(result.error.message).toContain(text);
  });
});

describe('start: a coordinator that waits on a folder question', () => {
  const warning = expect.stringMatching(/^The coordinator waits on a folder question\. Answer the folder question in pane %0\. /);

  it.each(['trust', 'trust-repository', 'add-folder'] as const)('names the pane for the screen %s, and types nothing', async (name) => {
    const { deps, tmux } = make({ coordinatorProgram: 'silent', tmux: { coordinatorScreen: recordedScreen(name) } });
    const output = await succeeded(deps);
    expect(output.warnings).toEqual([warning]);
    expect(output).toMatchObject({ failed: true, exitCode: exitCodeOf['not-ready'] });
    expect(tmux.typed()).toEqual([]);
  });

  it('names the pane when the question appears after the client switch', async () => {
    const { deps, tmux } = make({ coordinatorProgram: 'silent', tty: true, env: { TMUX: '/example/tmux/default,1,0' } });
    let reads = 0;
    const delayed: FakeDeps = {
      ...deps,
      run: async (command, args, options) => {
        if (command === 'tmux' && args[0] === 'capture-pane' && ++reads > 1) {
          return exited(0, recordedScreen('add-folder'));
        }
        return deps.run(command, args, options);
      },
    };
    expect((await succeeded(delayed)).warnings).toEqual([warning]);
    expect(tmux.typed()).toEqual([]);
  });

  it('names the pane also after a person left the session', async () => {
    const { deps } = make({ coordinatorProgram: 'silent', tty: true, tmux: { coordinatorScreen: recordedScreen('add-folder') } });
    const output = await succeeded(deps);
    expect(output.warnings).toEqual([warning]);
    expect(output.failed).toBe(false);
    expect(deps.noted).toEqual(['The coordinator waits at a question in %0. Answer it there.']);
  });

  it('gives no warning, and ends the wait at the first event of the session', async () => {
    const { deps } = make({ tmux: { coordinatorScreen: '────────\n❯\u00a0\n────────\n' } });
    expect((await succeeded(deps)).warnings).toEqual([]);
    expect(deps.sleeps).toHaveLength(1);
  });

  it('ends the wait for a pane that shows neither after 10 waits, and says that the coordinator is not back', async () => {
    const { deps } = make({ coordinatorProgram: 'silent' });
    const output = await succeeded(deps);
    expect(output.warnings).toEqual([]);
    expect(deps.sleeps).toHaveLength(10);
    expect(deps.noted).toEqual(['The coordinator is not back.']);
    expect(deps.warned).toEqual([
      'The coordinator is not confirmed: the pane %0 runs, but the session wrote no SessionStart line. Look at the window view of the session.',
    ]);
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBeUndefined();
  });
});

describe('start:a session that runs already', () => {
  it('starts nothing for a session of this home, and attaches', async () => {
    const { deps, tmux } = make({ tty: true, tmux: { sessions: { demo: HOME } } });
    const output = await succeeded(deps);
    expect(tmux.commands()).toEqual([
      '-V',
      'has-session -t =demo',
      'show-options -q -v -t =demo: @factory_home',
      coordinatorReadArgs('demo').join(' '),
      coordinatorReadArgs('demo').join(' '),
      'capture-pane -p -t %0',
    ]);
    expect(deps.attached).toHaveLength(1);
    expect(output.json).toEqual({ schema: 'factory.start/v1', session: 'demo', started: false, attached: true, proxy: null });
    expect(output.lines.map((line) => line.text).join('\n')).not.toContain('Started');
    expect(output.lines.some((line) => line.level === 'warn')).toBe(false);
  });

  it('says that the coordinator has ended, and gives the remedy, when the pane stays after its program ended', async () => {
    const { deps } = make({ tty: true, tmux: { sessions: { demo: HOME }, endedCoordinators: ['demo'] } });
    const output = await succeeded(deps);
    const warning = output.lines.find((line) => line.level === 'warn');
    expect(warning?.text).toBe('The coordinator of the session demo has ended.');
    const remedy = output.lines.map((line) => line.text).join('\n');
    expect(remedy).toContain(ENDED_REMEDY);
    expect(output.json).toEqual({
      schema: 'factory.start/v1',
      session: 'demo',
      started: false,
      attached: true,
      proxy: null,
      coordinatorEnded: true,
    });
    expect(output.failed).toBe(false);
    expect(deps.attached).toHaveLength(1);
  });

  it('says that the coordinator has ended also when nobody types, and still prints how to attach', async () => {
    const { deps } = make({ tmux: { sessions: { demo: HOME }, endedCoordinators: ['demo'] } });
    const output = await succeeded(deps);
    expect(output.lines.at(-1)?.text).toBe('Session demo runs. Attach with: tmux attach -t demo');
    expect(output.lines.some((line) => line.level === 'warn')).toBe(true);
    expectShortOutput(plainText(output));
  });

  it('says that the session runs when the state of the coordinator pane cannot be read', async () => {
    const { deps } = make({ tmux: { sessions: { demo: HOME }, endedCoordinators: ['demo'] } });
    const output = await succeeded({
      ...deps,
      run: async (command, args, options) =>
        command === 'tmux' && args[0] === 'display-message' ? failure('no answer') : deps.run(command, args, options),
    });
    expect(output.lines.some((line) => line.level === 'warn')).toBe(false);
    expect(output.json).not.toHaveProperty('coordinatorEnded');
  });

  it('does not ask for the coordinator pane in a dry run', async () => {
    const { deps, tmux } = make({ tmux: { sessions: { demo: HOME }, endedCoordinators: ['demo'] } });
    await succeeded(deps, { dryRun: true });
    expect(tmux.commands()).toEqual(['has-session -t =demo']);
  });

  it('prints how to attach when nobody types', async () => {
    const { deps } = make({ tmux: { sessions: { demo: HOME } } });
    const output = await succeeded(deps);
    expect(output.lines).toEqual([{ level: 'text', text: 'Session demo runs. Attach with: tmux attach -t demo' }]);
    expectShortOutput(plainText(output));
  });

  it('knows the home through a link', async () => {
    const { deps, tmux } = make({ tmux: { sessions: { demo: '/w/link' } }, links: { '/w/link': HOME } });
    deps.seedDir('/w/link');
    await succeeded(deps);
    expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(false);
  });

  it.each([
    ['another home', { demo: '/w/other-factory' }],
    ['no home option', { demo: null }],
  ])('refuses with exit 3 for a session with %s, and the remedy names factory shutdown', async (_name, sessions) => {
    const { deps, tmux } = make({ tmux: { sessions } });
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'not-ready' } });
    if (!result.ok) {
      expect(result.error.message).toBe('a tmux session demo belongs to another factory folder');
      expect(result.error.hint).toContain('Run "factory shutdown" in the factory folder that owns the session, or end that session by hand.');
      expect(result.error.hint).toContain('Then run "factory start" again.');
    }
    expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(false);
  });

  it('does not check the proxy when it starts nothing', async () => {
    const { deps } = make({ config: withProxy('stop'), fetch: silent, tmux: { sessions: { demo: HOME } } });
    await succeeded(deps);
    expect(deps.fetched).toEqual([]);
  });
});

describe('start:the proxy', () => {
  it('sets the proxy variable for a proxy that answers, and prints only its label', async () => {
    const { deps, tmux } = make({ config: withProxy('stop'), fetch: answers });
    const output = await succeeded(deps);
    expect(deps.fetched).toEqual(['http://127.0.0.1:8080/secret-path/health']);
    const launch = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    expect(launch).toContain(`ANTHROPIC_BASE_URL=${PROXY_URL}`);
    expect(output.json).toMatchObject({ proxy: 'local (127.0.0.1:8080)' });
    expect(JSON.stringify(output)).not.toContain('secret-path');
  });

  it('stops with the fix when the proxy is down and on_fail is stop', async () => {
    const { deps, tmux } = make({ config: withProxy('stop'), fetch: silent });
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) {
      expect(result.error.message).toBe('local (127.0.0.1:8080) does not answer');
      expect(result.error.hint).toContain('session.proxy to none');
    }
    expect(tmux.commands().some((line) => line.startsWith('new-session'))).toBe(false);
  });

  it('starts without a proxy and warns when the proxy is down and on_fail is not stop', async () => {
    const { deps, tmux } = make({ config: withProxy('direct'), fetch: silent });
    const output = await succeeded(deps);
    const launch = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    expect(launch.filter((arg) => arg.startsWith('ANTHROPIC_BASE_URL='))).toEqual([]);
    expect(launch).toContain('-u');
    expect(deps.warned).toHaveLength(1);
    expect(deps.warned[0]).toContain('starts without a proxy');
    expect(output.json).toMatchObject({ started: true, proxy: null });
  });
});

describe('start:the tools', () => {
  it('names tmux when it is not on PATH, and starts no tmux call', async () => {
    const { deps, tmux } = make({ tools: ['claude'] });
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) expect(result.error.message).toContain('tmux is not on PATH');
    expect(tmux.calls).toEqual([]);
  });

  it('names claude when it is not on PATH', async () => {
    const { deps } = make({ tools: ['tmux'] });
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) expect(result.error.message).toContain('claude is not on PATH');
  });

  it('names both when both are missing', async () => {
    const { deps } = make({ tools: [] });
    const result = await startFactory(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('tmux is not on PATH');
      expect(result.error.message).toContain('claude is not on PATH');
    }
  });

  it.each([['tmux 2.9a'], ['tmux 1.8'], ['tmux 2.99']])('refuses %s as too old', async (version) => {
    const { deps, tmux } = make({ tmux: { version } });
    const result = await startFactory(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('too old');
    expect(tmux.commands()).toEqual(['-V']);
  });

  it('refuses a tmux whose version it cannot read', async () => {
    const { deps } = make({ tmux: { version: 'tmux master' } });
    const result = await startFactory(deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('cannot read the version of tmux');
  });
});

describe('start:a step that fails', () => {
  it('removes the session that it made, and says so', async () => {
    const { deps, tmux } = make({ tmux: { failing: 'split-window' } });
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) {
      expect(result.error.message).toBe('tmux split-window failed (exit code 1): split-window failed. The session demo was removed.');
    }
    expect(tmux.commands().at(-1)).toBe('kill-session -t =demo');
    expect(tmux.sessions().has('demo')).toBe(false);
  });

  it('removes the session when the session marker can not be set, before any other window exists', async () => {
    const { deps, tmux } = make({ tmux: { failing: 'set-environment' } });
    const result = await startFactory(deps);
    expect(result.ok).toBe(false);
    expect(tmux.commands().at(-1)).toBe('kill-session -t =demo');
    expect(tmux.commands().some((line) => line.startsWith('split-window') || line.startsWith('new-window'))).toBe(false);
    expect(tmux.sessions().has('demo')).toBe(false);
  });

  it('does not say that the session stays when the session is gone, and names the likely cause', async () => {
    const { deps, tmux } = make();
    const ended = {
      ...deps,
      run: async (command: string, args: readonly string[], runOptions?: Parameters<typeof deps.run>[2]) => {
        if (args[0] === 'set-environment') tmux.sessions().delete('demo');
        return deps.run(command, args, runOptions);
      },
    };
    const result = await runStart(ended, { home: HOME, dryRun: false });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) {
      expect(result.error.message).toBe(
        "tmux set-environment failed (exit code 1): can't find session. The session demo is gone. " +
          'The coordinator probably ended at once, or the tmux server stopped. Run claude in this shell to read its error.',
      );
    }
    expect(tmux.commands().at(-1)).toBe('has-session -t =demo');
    expect(tmux.commands().some((line) => line.startsWith('kill-session'))).toBe(false);
  });

  it('removes nothing when the first step fails, because no session exists', async () => {
    const { deps, tmux } = make({ tmux: { failing: 'new-session' } });
    const result = await startFactory(deps);
    expect(result.ok).toBe(false);
    expect(tmux.commands().some((line) => line.startsWith('kill-session'))).toBe(false);
  });

  it('tells the person how to remove the session when the removal fails too', async () => {
    const { deps } = make({ tmux: { failing: 'split-window' } });
    const broken = {
      ...deps,
      run: async (command: string, args: readonly string[], runOptions?: Parameters<typeof deps.run>[2]) =>
        args[0] === 'kill-session' ? failure('cannot run tmux: EPERM') : deps.run(command, args, runOptions),
    };
    const result = await runStart(broken, { home: HOME, dryRun: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('remove it with "tmux kill-session -t =demo"');
  });
});

describe('start:--dry-run', () => {
  it('runs only has-session from tmux, and starts nothing', async () => {
    const { deps, tmux } = make();
    const output = await succeeded(deps, { dryRun: true });
    expect(tmux.commands()).toEqual(['has-session -t =demo']);
    expect(tmux.sessions().size).toBe(0);
    const text = output.lines.map((line) => line.text).join('\n');
    expect(text).toContain('Dry run');
    // The dry run shows each word as a person could type it: the strip text is one word in single quotes.
    const typed = [...LAUNCH_BASE, ...LAUNCH_DIRS].map(shellWord).join(' ');
    expect(text).toContain(`tmux new-session -d -s demo -n view -c ${COORDINATOR} -- ${typed}`);
    expect(text).toContain(`tmux new-window -d -t =demo: -n workers -c ${COORDINATOR}`);
    expect(output.json).toMatchObject({ schema: 'factory.start/v1', session: 'demo', started: false, attached: false, dryRun: true });
  });

  it('shows the call of the board pane with each word as a person could type it', async () => {
    const { deps } = make();
    const output = await succeeded(deps, { dryRun: true });
    const text = output.lines.map((line) => line.text).join('\n');
    expect(text).toContain(`tmux split-window -d -h -t =demo:view -c ${COORDINATOR} -- ${BOARD_WORDS.map(shellWord).join(' ')}`);
  });

  it('works without tmux and without claude, and says that a real run stops', async () => {
    const { deps, tmux } = make({ tools: [], tmux: { version: null } });
    const output = await succeeded(deps, { dryRun: true });
    expect(output.failed).toBe(false);
    expect(output.lines.filter((line) => line.level === 'warn').map((line) => line.text)).toEqual([
      'tmux is not on PATH. Install tmux 3.0 or newer. A real run stops here.',
      'claude is not on PATH. A real run stops here.',
    ]);
    expect(tmux.commands()).toEqual(['has-session -t =demo']);
  });

  it('shows the attach call as the last call', async () => {
    const { deps } = make({ tty: true });
    const output = await succeeded(deps, { dryRun: true });
    expect(output.lines.at(-1)?.text).toBe('  tmux attach -t =demo');
    expect(deps.attached).toEqual([]);
  });

  it('shows only the label of a proxy, never its URL', async () => {
    const { deps } = make({ config: withProxy('stop'), fetch: answers });
    const output = await succeeded(deps, { dryRun: true });
    const text = JSON.stringify(output);
    expect(text).not.toContain('secret-path');
    expect(text).not.toContain('127.0.0.1:8080/');
    expect(output.lines.map((line) => line.text).join('\n')).toContain("'ANTHROPIC_BASE_URL=<local (127.0.0.1:8080)>'");
  });

  it('stops for a proxy that is down with on_fail stop, as a real run does', async () => {
    const { deps } = make({ config: withProxy('stop'), fetch: silent });
    const result = await startFactory(deps, { dryRun: true });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
  });

  it('says that the session runs, and shows the attach call only', async () => {
    const { deps, tmux } = make({ tty: true, tmux: { sessions: { demo: '/w/other' } } });
    const output = await succeeded(deps, { dryRun: true });
    expect(tmux.commands()).toEqual(['has-session -t =demo']);
    const text = output.lines.map((line) => line.text).join('\n');
    expect(text).toContain('The session demo runs already');
    expect(text).not.toContain('new-session');
    expect(text).toContain('tmux attach -t =demo');
  });
});

describe('start: another Claude Code settings file', () => {
  it('goes on for another settings file of the session folder, and leaves it as it is', async () => {
    const { deps } = make();
    const file = `${HOME}/coordinator/.claude/settings.json`;
    const text = JSON.stringify({ env: { FACTORY_ANYTHING: '1' } });
    deps.seed(file, text);
    const sink = captureSink();
    expect(await runCli([commands.start, '--home', HOME], deps, sink), sink.errors.join('')).toBe(0);
    expect(deps.files.get(file)).toBe(text);
  });
});

describe('start: a root that is not the top of a work tree', () => {
  it.each([
    ['git gives the plain line', undefined],
    ['git stops at a mount point', NO_REPO_AT_MOUNT_POINT],
  ])('starts when %s', async (_answer, noRepoText) => {
    const { deps, tmux } = make({ noRepo: true, ...(noRepoText === undefined ? {} : { noRepoText }) });
    const sink = captureSink();
    expect(await runCli([commands.start, '--home', HOME], deps, sink), sink.errors.join('')).toBe(0);
    expect(tmux.sessions().size).toBe(1);
    expect(sink.errors.join('')).not.toContain('cannot check the git work tree');
  });
});

describe('start: private files that git does not ignore', () => {
  it('warns and starts', async () => {
    const { deps, tmux } = make({ ignored: [] });
    const sink = captureSink();
    expect(await runCli([commands.start, '--home', HOME], deps, sink), sink.errors.join('')).toBe(0);
    expect(deps.warned.join(' ')).toContain('git does not ignore factory.local.yaml and .factory/');
    expect(tmux.sessions().size).toBe(1);
  });
});

describe('start: a factory folder whose name holds a hash sign', () => {
  /** A ready factory folder at another place: the files of the test home, and its entry in the list. */
  const movedTo = (home: string) => {
    const made = make();
    for (const dir of [...made.deps.dirs]) if (dir.startsWith(`${HOME}/`)) made.deps.seedDir(`${home}${dir.slice(HOME.length)}`);
    for (const [path, content] of [...made.deps.files]) {
      if (path.startsWith(`${HOME}/`)) made.deps.seed(`${home}${path.slice(HOME.length)}`, content);
    }
    registerRoot(made.deps, home, sampleConfig().core.node.id);
    return made;
  };
  const startOf = async (deps: FakeDeps, home: string) => {
    const sink = captureSink();
    const code = await runCli([commands.start, '--home', home], deps, sink);
    return { code, err: sink.errors.join('') };
  };

  it.each(['/w/C#Stuff', '/w/#S', '/w/a#[b'])('starts every pane in the coordinator folder below %s', async (home) => {
    const { deps, tmux } = movedTo(home);
    const result = await startOf(deps, home);
    expect(result.code, result.err).toBe(0);
    expect(new Set(tmux.panes().map((pane) => pane.cwd))).toEqual(new Set([`${home}/coordinator`]));
  });

  it('stops below a folder with two hash signs before [ before its first change', async () => {
    const home = '/w/a##[b';
    const { deps, tmux } = movedTo(home);
    const before = new Map(deps.files);
    const result = await startOf(deps, home);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain('the session would start in another folder');
    expect(result.err).toContain('factory start');
    expect(new Map(deps.files)).toEqual(before);
    expect(tmux.commands().filter((line) => line.startsWith('new-session'))).toEqual([]);
  });
});

describe('start: a proxy that does not answer', () => {
  it('stops for a named proxy with on_fail stop that does not answer', async () => {
    const config = withProxy('stop');
    const { deps, tmux } = make({ config, fetch: silent });
    const sink = captureSink();
    expect(await runCli([commands.start, '--home', HOME], deps, sink), sink.errors.join('')).toBe(1);
    expect(deps.fetched).toHaveLength(1);
    const launch = tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];
    expect(launch.includes(`ANTHROPIC_BASE_URL=${PROXY_URL}`)).toBe(false);
  });
});

describe('start: the hook settings of the coordinator', () => {
  const noFile = { hookSettings: false } as const;
  const WRITE_CALLS = ['writeText', 'writeTextExclusive', 'writeTextAtomic', 'rename', 'remove', 'mkdir', 'chmod', 'copyTree', 'removeEmptyDir'];
  const settingsOf = (deps: FakeDeps): unknown => JSON.parse(deps.files.get(SETTINGS_FILE) ?? 'null');
  const launched = (tmux: TmuxLog): boolean => tmux.commands().some((command) => command.startsWith('new-session'));
  const backupsOf = (deps: FakeDeps): readonly string[] => [...deps.files.keys()].filter((path) => path.startsWith(`${layoutOf(HOME).backupsDir}/`));
  /** Each file and folder, without the settings file and the reviews folder: `start` makes this folder. */
  const otherFiles = (deps: FakeDeps): string =>
    JSON.stringify([...deps.files.entries()].filter(([path]) => path !== SETTINGS_FILE && path !== layoutOf(HOME).recoveryRunFile).sort()) +
    [...deps.dirs].filter((path) => path !== layoutOf(HOME).reviewsDir).sort().join(',');
  const failed = async (deps: FakeDeps, options: Partial<StartOptions> = {}) => {
    const result = await startFactory(deps, options);
    if (result.ok) throw new Error('start should have stopped');
    return result.error;
  };

  describe('the write', () => {
    it.each([
      { setup: {}, name: 'with no terminal window' },
      { setup: { tty: true }, name: 'on a terminal window' },
      { setup: { env: { [env.session]: 'demo' } }, name: 'inside a factory session' },
    ])('shows the change with the file, writes it before the launch and asks nothing $name', async ({ setup }) => {
      const { deps, tmux } = make({ ...noFile, ...setup });
      const seen: boolean[] = [];
      const watched: FakeDeps = {
        ...deps,
        run: async (command, args, options) => {
          if (args.includes('new-session')) seen.push(deps.files.has(SETTINGS_FILE));
          return deps.run(command, args, options);
        },
      };
      await succeeded(watched);
      expect(seen).toEqual([true]);
      const shown = deps.warned.find((line) => line.includes(SETTINGS_FILE)) ?? '';
      for (const event of hookNames.events) expect(shown).toContain(`"factory hook ${event}"`);
      expect(shown).toContain('"factory hook statusline"');
      expect(settingsOf(deps)).toEqual(ownSettingsEntries);
      expect(deps.prompts).toEqual([]);
      expect(launched(tmux)).toBe(true);
    });

    it('writes only the settings file of the coordinator, and keeps its other keys', async () => {
      const { deps } = make({ hookSettings: '{"model":"opus"}\n', coordinatorProgram: 'silent' });
      const before = otherFiles(deps);
      await succeeded(deps);
      expect(settingsOf(deps)).toEqual({ model: 'opus', ...ownSettingsEntries });
      expect(otherFiles(deps)).toBe(before);
    });

    it('keeps the bytes of a file with another status line in the backups folder, and one line names the backup', async () => {
      const old = '{ "statusLine": { "type": "command", "command": "my-line" },\n  "model": "opus" }\n';
      const { deps } = make({ hookSettings: old });
      await succeeded(deps);
      const [backup = '', ...others] = backupsOf(deps);
      expect(others).toEqual([]);
      expect(deps.files.get(backup)).toBe(old);
      expect(settingsOf(deps)).toEqual({ model: 'opus', ...ownSettingsEntries });
      expect(deps.warned.filter((line) => line.includes(backup.slice(HOME.length + 1)))).toHaveLength(1);
      expect(deps.warned.join('\n')).toContain('session.statusline in factory.local.yaml');
    });

    it('stops and leaves the file as it was when the backup fails, and starts nothing', async () => {
      const old = '{"statusLine":{"type":"command","command":"my-line"}}\n';
      const { deps, tmux } = make({ hookSettings: old });
      const broken: FakeDeps = {
        ...deps,
        fs: {
          ...deps.fs,
          writeTextExclusive: async (path, text, mode, sync) =>
            path.startsWith(`${layoutOf(HOME).backupsDir}/`) ? failure('no space left') : deps.fs.writeTextExclusive(path, text, mode, sync),
        },
      };
      expect((await failed(broken)).message).toContain('no space left');
      expect(deps.files.get(SETTINGS_FILE)).toBe(old);
      expect(launched(tmux)).toBe(false);
    });

    it('takes the --yes flag of an older script with no effect', async () => {
      const { deps } = make(noFile);
      const sink = captureSink();
      expect(await runCli([commands.start, '--yes', '--home', HOME], deps, sink), sink.errors.join('')).toBe(0);
      expect(settingsOf(deps)).toEqual(ownSettingsEntries);
    });
  });

  describe('the idle compaction value', () => {
    const oldSettings = { hooks: ownSettingsEntries.hooks, statusLine: ownSettingsEntries.statusLine };
    const configFor = (idle: boolean): FactoryConfig => {
      const base = sampleConfig();
      return { ...base, core: { ...base.core, session: { ...base.core.session, idle_compaction: idle } } };
    };

    it.each([false, true])('writes the config value %s over the other boolean, shows the old value and makes no backup', async (idle) => {
      const { deps } = make({ config: configFor(idle), hookSettings: JSON.stringify({ ...oldSettings, idleCompaction: !idle }) });
      await succeeded(deps);
      expect(settingsOf(deps)).toEqual({ ...oldSettings, idleCompaction: idle });
      expect(deps.warned).toEqual([
        `This changes the settings of Claude Code in ${SETTINGS_FILE}:\n` +
          `  idleCompaction: set to ${idle} (session.idle_compaction in factory.yaml), and replace the value ${!idle}`,
      ]);
      expect(backupsOf(deps)).toEqual([]);
    });

    it('writes nothing when true matches the config', async () => {
      const text = JSON.stringify({ ...ownSettingsEntries, idleCompaction: true });
      const { deps } = make({ config: configFor(true), hookSettings: text });
      await succeeded(deps);
      expect(deps.warned).toEqual([]);
      expect(deps.files.get(SETTINGS_FILE)).toBe(text);
    });

    it.each([false, true])('uses the config value %s for the write of a reboot', async (idle) => {
      const config = configFor(idle);
      const { deps } = make({ config, hookSettings: JSON.stringify(oldSettings) });
      expect(await renderStartFiles(deps, HOME, config, commands.reboot)).toEqual(ok(undefined));
      expect(settingsOf(deps)).toEqual({ ...oldSettings, idleCompaction: idle });
    });

    it('shows an invalid config error before any settings write or launch', async () => {
      const { deps, tmux } = make(noFile);
      const config = deps.files.get(`${HOME}/factory.yaml`) ?? '';
      deps.seed(`${HOME}/factory.yaml`, config.replace('idle_compaction: false', 'idle_compaction: "false"'));
      const before = new Map(deps.files);
      const error = await failed(deps);
      expect(error.kind).toBe('failure');
      expect(error.message).toContain('session.idle_compaction');
      expect(new Map(deps.files)).toEqual(before);
      expect(launched(tmux)).toBe(false);
    });
  });

  it('writes nothing and shows nothing at a second start', async () => {
    const { deps } = make(noFile);
    await succeeded(deps);
    const writes: string[] = [];
    const watched = withFsWatch(deps, (method, path) => {
      if (WRITE_CALLS.includes(method) && path.startsWith(`${COORDINATOR}/.claude`)) writes.push(`${method} ${path}`);
    });
    const warnedBefore = deps.warned.length;
    const output = await succeeded(watched);
    expect(output.failed).toBe(false);
    expect(writes).toEqual([]);
    const warned = [...deps.warned.slice(warnedBefore), ...output.warnings, ...output.lines.filter((line) => line.level === 'warn').map((line) => line.text)];
    expect(warned.filter((line) => line.includes('This changes the settings of Claude Code'))).toEqual([]);
  });

  describe('an error of the writer', () => {
    it('stops start with the exit code of the writer and starts nothing, for a file that is not a JSON object', async () => {
      const { deps, tmux } = make({ hookSettings: '[]\n' });
      const error = await failed(deps);
      expect(error.kind).toBe('failure');
      expect(error.message).toContain('is not a JSON object');
      expect(deps.files.get(SETTINGS_FILE)).toBe('[]\n');
      expect(launched(tmux)).toBe(false);
    });

    it('writes into a .claude folder that is a link, and starts', async () => {
      const { deps, tmux } = make({ ...noFile, links: { [`${COORDINATOR}/.claude`]: '/outside' } });
      deps.seedDir('/outside');
      await succeeded(deps);
      expect(launched(tmux)).toBe(true);
      expect(deps.files.has('/outside/settings.local.json')).toBe(true);
      expect(await deps.fs.lstat(`${COORDINATOR}/.claude`)).toEqual({ ok: true, value: 'link' });
    });
  });

  describe('--dry-run', () => {
    it('shows the change and the file, and writes nothing', async () => {
      const { deps, tmux } = make(noFile);
      const before = JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',');
      const output = await succeeded(deps, { dryRun: true });
      const text = output.lines.map((line) => line.text).join('\n');
      expect(text).toContain(SETTINGS_FILE);
      expect(text).toContain('"factory hook Stop"');
      expect(text).toContain('A real run writes this change.');
      expect(output.failed).toBe(false);
      expect(JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',')).toBe(before);
      expect(launched(tmux)).toBe(false);
    });

    it('shows no change when the entries are in place', async () => {
      const { deps } = make();
      const output = await succeeded(deps, { dryRun: true });
      expect(output.lines.map((line) => line.text).join('\n')).not.toContain('This changes the settings');
    });
  });
});

describe('start:the recovery after a kill of the server', () => {
  const COPIES = `${HOME}/work-copies/web`;
  const IDS = ['alpha', 'beta', 'gamma'] as const;
  const SESSION = {
    alpha: '0b9f3c1e-5d2a-4e7b-9c10-a1b2c3d4e5f6',
    beta: 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd',
    gamma: 'c5b3e4f6-3d4e-4f70-8b12-34567890bcde',
  } as const;
  const COORDINATOR_SESSION = '0b6c1f9e-2d3a-4b5c-8d7e-9f0a1b2c3d4e';
  const byResume: Readonly<Record<string, string>> = Object.fromEntries(IDS.map((id) => [SESSION[id], id]));

  /** Every resume starts its session, except the resume of this session: its pane ends at once. */
  const endsPaneFor =
    (session: string): Program =>
    async (wait) => {
      if (wait.resumeId === session) return endsPane(wait);
      return startsSessions(HOME, byResume)(wait);
    };

  /** Each resumed session starts, and takes the line when its launch has one. */
  const takesLine: Program = async (wait) => {
    await startsSessions(HOME, byResume)(wait);
    const id = wait.resumeId === undefined ? undefined : byResume[wait.resumeId];
    const split = [...wait.deps.calls].reverse().find((call) => call.args[0] === 'split-window');
    if (id === undefined || wait.resumeId === undefined || split?.args.some((word) => word.startsWith('factory: ')) !== true) return;
    must(await writeLastSeen(wait.deps, HOME, wait.resumeId, { kind: 'event', event: 'UserPromptSubmit' }, id));
  };

  /** Every resume starts its session, except the resume of this session: its pane runs, and the session writes no line. */
  const silentFor =
    (session: string): Program =>
    async (wait) => {
      if (wait.resumeId === session) return;
      return startsSessions(HOME, byResume)(wait);
    };

  interface Seed extends Setup {
    /** The workers that have a record. Default: alpha, beta and gamma. */
    readonly workers?: readonly string[];
    /** The text of the pointer of a worker. Null: no pointer. Default: the session of the worker. */
    readonly pointers?: Readonly<Record<string, string | null>>;
    /** The text of the settings file of the work copy of a worker. */
    readonly settings?: Readonly<Record<string, string>>;
    /** The pointer of the coordinator. Default: none. */
    readonly coordinator?: 'none' | 'owned' | 'junk';
    /** The sessions whose conversation is not on disk. Default: each known session has one. */
    readonly unsaved?: readonly string[];
    /** What the program of a new pane does. Default: each resume starts the session of its worker. */
    readonly program?: Program;
    /** The sessions that were in the middle of a turn: worker ids, and `coordinator`. */
    readonly busy?: readonly string[];
  }

  interface Made {
    readonly deps: FakeDeps;
    readonly tmux: TmuxLog;
  }

  const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
    if (!result.ok) throw new Error(result.error?.message ?? 'the seed failed');
  };

  const splitsOf = (deps: FakeDeps): number =>
    deps.calls.filter((call) => call.command === 'tmux' && call.args[0] === 'split-window').length;

  const killsOf = (tmux: TmuxLog): string[] => tmux.commands().filter((command) => command.startsWith('kill-session'));

  /** The panes that carry a worker mark, in the order of their making. */
  const workerPanes = (tmux: TmuxLog) => tmux.panes().filter((pane) => pane.options[tmuxNames.optionWorker] !== undefined);

  /** The session id that the program of each worker pane resumes, by worker. */
  const resumesOf = (tmux: TmuxLog): Record<string, string | undefined> =>
    Object.fromEntries(
      workerPanes(tmux).map((pane) => {
        const at = pane.command.indexOf('--resume');
        return [pane.options[tmuxNames.optionWorker] ?? '', at < 0 ? undefined : pane.command[at + 1]];
      }),
    );

  /** The writes in the state repo: the add, the reset, the remove and the commit calls, each one as the words after `-C <folder>`. */
  const stateWrites = (deps: FakeDeps): string[] =>
    deps.calls
      .filter((call) => call.command === 'git' && call.args[1] === STATE_DIR && call.stateRepo?.indexFile === undefined)
      .map((call) => withoutStateWords(call.args).slice(2).join(' '))
      .filter((call) => /^(add|rm|reset|update-index|update-ref)\b/.test(call) || call.includes(' commit '));

  /** A home whose state folder holds the records, the pointers and the lines of the seed. No pane of a worker exists. */
  const seeded = async (seed: Seed = {}): Promise<Made> => {
    const { deps, tmux } = make(seed);
    for (const id of seed.workers ?? IDS) {
      must(await writeWorkerRecord(deps, HOME, { id, project: 'web', workCopy: `${COPIES}/${id}`, branch: `worker/${id}` }));
      deps.seedDir(`${COPIES}/${id}`);
      deps.seed(`${COPIES}/${id}/.claude/settings.local.json`, OWN_SETTINGS);
      const own = IDS.find((known) => known === id);
      const pointer = seed.pointers !== undefined && id in seed.pointers ? seed.pointers[id] : own === undefined ? null : SESSION[own];
      if (pointer === null || pointer === undefined) continue;
      deps.seed(workerPathsOf(HOME, id).lastSessionFile, `${pointer}\n`);
      if (pointer in byResume) must(await writeLastSeen(deps, HOME, pointer, lastEventOf(seed.unsaved?.includes(pointer) !== true), id));
    }
    for (const [id, text] of Object.entries(seed.settings ?? {})) deps.seed(`${COPIES}/${id}/.claude/settings.local.json`, text);
    if (seed.coordinator === 'junk') deps.seed(layoutOf(HOME).coordinatorLastSessionFile, 'junk\n');
    if (seed.coordinator === 'owned') {
      must(await writeCoordinatorSession(deps, HOME, COORDINATOR_SESSION));
      must(await writeLastSeen(deps, HOME, COORDINATOR_SESSION, lastEventOf(seed.unsaved?.includes(COORDINATOR_SESSION) !== true), 'demo'));
    }
    seedConversations(deps, ...[...Object.values(SESSION), COORDINATOR_SESSION].filter((id) => seed.unsaved?.includes(id) !== true));
    for (const name of seed.busy ?? []) {
      const coordinator = name === 'coordinator';
      const id = coordinator ? COORDINATOR_SESSION : SESSION[IDS.find((known) => known === name) ?? 'alpha'];
      must(await writeLastSeen(deps, HOME, id, { kind: 'event', event: 'UserPromptSubmit' }, coordinator ? 'demo' : name));
    }
    deps.warned.splice(0);
    return { deps: withProgram(deps, tmux, seed.program ?? startsSessions(HOME, byResume)), tmux };
  };

  describe('the workers', () => {
    it('resumes each recorded worker with the session id of its own pointer, and prints the ids that run again', async () => {
      const made = await seeded();
      const output = await succeeded(made.deps);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(output.json).toMatchObject({ started: true, workers: { resumed: ['alpha', 'beta', 'gamma'], started: [], skipped: [], failed: [] } });
      expect(output.lines.map((line) => line.text)).toContain('Resumed the workers: alpha, beta, gamma.');
      expect(made.deps.warned).toEqual([]);
      expect(killsOf(made.tmux)).toEqual([]);
    });

    it('leaves a stopped worker stopped, and names the command that starts it', async () => {
      const made = await seeded();
      must(await writeStopMark(made.deps, HOME, 'beta'));
      const output = await succeeded(made.deps);
      expect(Object.keys(resumesOf(made.tmux))).toEqual(['alpha', 'gamma']);
      expect(output.lines.map((line) => line.text)).toContain('The worker beta stays stopped. Start it with "factory worker resume beta".');
      expect(output.json).toMatchObject({ workers: { resumed: ['alpha', 'gamma'], skipped: [], failed: [], stopped: ['beta'] } });
      expect(output.failed).toBe(false);
      expect(made.deps.warned).toEqual([]);
    });

    it('resumes the workers one at a time, after the session is made and before the person is attached', async () => {
      const attachedAtWaits: number[] = [];
      const program: Program = async (wait) => {
        attachedAtWaits.push(wait.deps.attached.length);
        await startsSessions(HOME, byResume)(wait);
      };
      const made = await seeded({ tty: true, program });
      await succeeded(made.deps);
      expect(made.tmux.commands().findIndex((command) => command.startsWith('new-window'))).toBeLessThan(
        made.tmux.commands().findIndex((command) => command.startsWith('split-window') && !command.includes('=demo:view')),
      );
      expect(attachedAtWaits.length).toBeGreaterThanOrEqual(IDS.length);
      expect(attachedAtWaits.every((count) => count === 0)).toBe(true);
      expect(made.deps.attached).toHaveLength(1);
    });

    it('resumes no worker when there is none, and prints no line about workers', async () => {
      const made = await seeded({ workers: [] });
      const output = await succeeded(made.deps);
      expect(output.json).toMatchObject({ workers: { resumed: [], started: [], skipped: [], failed: [] } });
      expect(output.lines.map((line) => line.text).join('\n')).not.toContain('Resumed the workers');
      expect(made.deps.warned).toEqual([]);
    });

    it('resumes nothing when the session does not start', async () => {
      const made = await seeded({ tmux: { failing: 'new-session' } });
      const result = await startFactory(made.deps);
      expect(result.ok).toBe(false);
      expect(workerPanes(made.tmux)).toEqual([]);
    });

    it('resumes no worker for a session that runs already', async () => {
      const made = await seeded({ tmux: { sessions: { demo: HOME } } });
      const output = await succeeded(made.deps);
      expect(output.json).not.toHaveProperty('workers');
      expect(workerPanes(made.tmux)).toEqual([]);
      expect(splitsOf(made.deps)).toBe(0);
    });

    it('resumes nothing, writes nothing and shows the resume of the coordinator in a dry run', async () => {
      const made = await seeded({ coordinator: 'owned' });
      const output = await succeeded(made.deps, { dryRun: true });
      expect(output.lines.map((line) => line.text).join('\n')).toContain(`--resume ${COORDINATOR_SESSION}`);
      expect(made.tmux.commands()).toEqual(['has-session -t =demo']);
      expect(stateWrites(made.deps)).toEqual([]);
    });

    it.each<[string, Seed]>([
      ['a new session', {}],
      ['a session that runs already', { workers: [], tmux: { sessions: { demo: HOME } } }],
    ])('leaves an old active machine file as it is, and makes no file and no commit, with %s', async (_name, seed) => {
      const file = `${STATE_DIR}/active-machine.json`;
      const old = '{"schema":"factory.active-machine/v1","machine":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","at":"2029-12-31T10:00:00.000Z"}\n';
      const made = await seeded(seed);
      made.deps.seed(file, old);
      const output = await succeeded(made.deps);
      expect(output.failed).toBe(false);
      expect(made.deps.warned).toEqual([]);
      expect(made.deps.files.get(file)).toBe(old);
      expect(made.deps.files.has(`${RUNTIME_DIR}/machine-id`)).toBe(false);
      expect(stateWrites(made.deps)).toEqual([]);
    });
  });

  describe('a session that runs already', () => {
    const RUNNING = { demo: HOME };
    const paneOf = (worker: string, dead = false): PaneFixture => ({
      session: 'demo',
      options: { [tmuxNames.optionWorker]: worker },
      ...(dead ? { dead: true } : {}),
    });

    it('warns once with each worker that has no live pane and the command that starts it, resumes none, and exits 0', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING, panes: [paneOf('beta')] } });
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: false } });
      expect(made.deps.warned).toHaveLength(1);
      const [warning = ''] = made.deps.warned;
      expect(warning).toContain('"factory worker resume alpha"');
      expect(warning).toContain('"factory worker resume gamma"');
      expect(warning).toContain('"factory reboot"');
      expect(warning).not.toContain('beta');
      expect(splitsOf(made.deps)).toBe(0);
      expect(workerPanes(made.tmux)).toHaveLength(1);
      if (result.ok) expect(result.value.json).toMatchObject({ started: false, workersWithoutPane: ['alpha', 'gamma'] });
    });

    it('keeps each worker with no live pane stopped, through the command', async () => {
      const config = sampleConfig();
      const ended: PaneFixture = { ...paneOf('alpha', true), command: launchWordsOf(HOME, 'alpha') };
      const made = await seeded({ config, tmux: { sessions: RUNNING, panes: [ended, paneOf('beta')] } });
      const sink = captureSink();
      expect(await runCli([commands.start, '--home', HOME, '--json'], made.deps, sink), sink.errors.join('')).toBe(0);
      const json = JSON.parse(sink.out.join('')) as Record<string, unknown>;
      expect(splitsOf(made.deps)).toBe(0);
      expect(made.deps.warned.some((line) => line.includes('must stay stopped'))).toBe(true);
      expect(json['workersWithoutPane']).toEqual(['alpha', 'gamma']);
    });

    it('names a stopped worker on its own line, and leaves it out of the warning', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING, panes: [paneOf('beta')] } });
      must(await writeStopMark(made.deps, HOME, 'alpha'));
      const output = await succeeded(made.deps);
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('"factory worker resume gamma"');
      expect(made.deps.warned[0]).not.toContain('alpha');
      expect(output.lines.map((line) => line.text)).toContain('The worker alpha stays stopped. Start it with "factory worker resume alpha".');
      expect(output.json).toMatchObject({ workersWithoutPane: ['alpha', 'gamma'] });
      expect(splitsOf(made.deps)).toBe(0);
    });

    it('prints no warning when a stop mark holds each worker with no live pane, and names a damaged mark', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING, panes: [paneOf('beta')] } });
      must(await writeStopMark(made.deps, HOME, 'alpha'));
      made.deps.seed(workerPathsOf(HOME, 'gamma').stoppedFile, 'no mark\n');
      const output = await succeeded(made.deps);
      expect(made.deps.warned).toEqual([
        `The worker gamma counts as stopped because of the stop mark ${workerPathsOf(HOME, 'gamma').stoppedFile}: it is not a stop mark.`,
      ]);
      expect(output.lines.map((line) => line.text)).toEqual(expect.arrayContaining([
        'The worker alpha stays stopped. Start it with "factory worker resume alpha".',
        'The worker gamma stays stopped. Start it with "factory worker resume gamma".',
      ]));
    });

    it('counts a pane whose program ended as no live pane', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING, panes: [paneOf('alpha', true), paneOf('beta'), paneOf('gamma')] } });
      const output = await succeeded(made.deps);
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('"factory worker resume alpha"');
      expect(output.json).toMatchObject({ workersWithoutPane: ['alpha'] });
    });

    it('prints no warning and no list when each recorded worker has a live pane', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING, panes: IDS.map((id) => paneOf(id)) } });
      const output = await succeeded(made.deps);
      expect(made.deps.warned).toEqual([]);
      expect(output.json).not.toHaveProperty('workersWithoutPane');
    });

    it('warns once, and exits 0, when the workers can not be listed', async () => {
      const made = await seeded({ workers: [], tmux: { sessions: RUNNING } });
      made.deps.seed(layoutOf(HOME).workersDir, 'not a folder');
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: false } });
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain(layoutOf(HOME).workersDir);
      if (result.ok) expect(result.value.json).not.toHaveProperty('workersWithoutPane');
    });

    it('warns once, and exits 0, when the panes can not be listed', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING, failing: 'list-panes' } });
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: false } });
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('The workers are not checked');
      if (result.ok) expect(result.value.json).not.toHaveProperty('workersWithoutPane');
    });

    it('reads nothing of the workers and writes nothing in a dry run', async () => {
      const made = await seeded({ tmux: { sessions: RUNNING } });
      await succeeded(made.deps, { dryRun: true });
      expect(made.tmux.commands()).toEqual(['has-session -t =demo']);
      expect(stateWrites(made.deps)).toEqual([]);
      expect(made.deps.warned).toEqual([]);
    });
  });

  const startArgs = (tmux: TmuxLog): readonly string[] => tmux.calls.find((call) => call.args[0] === 'new-session')?.args ?? [];

  describe('the coordinator', () => {
    it('resumes the session of its pointer in the launch of the new session, before the folders', async () => {
      const made = await seeded({ coordinator: 'owned', workers: [] });
      const output = await succeeded(made.deps);
      const start = startArgs(made.tmux);
      const at = start.indexOf('--resume');
      expect(start.slice(at, at + 2)).toEqual(['--resume', COORDINATOR_SESSION]);
      expect(at).toBeLessThan(start.indexOf('--add-dir'));
      expect(output.json).toMatchObject({ coordinatorResumed: true });
      expect(output.lines.map((line) => line.text)).toContain(
        'The coordinator resumes its earlier conversation.',
      );
      expect(output.warnings).toEqual([]);
    });

    it('does not say that the coordinator resumes when it starts a new conversation', async () => {
      const made = await seeded({ workers: [] });
      const output = await succeeded(made.deps);
      expect(output.lines.map((line) => line.text).filter((line) => line.includes('resumes'))).toEqual([]);
    });

    it('starts a new conversation, with no warning, when it has no pointer', async () => {
      const made = await seeded({ workers: [] });
      const output = await succeeded(made.deps);
      expect(startArgs(made.tmux)).not.toContain('--resume');
      expect(output.json).toMatchObject({ coordinatorResumed: false });
      expect(output.warnings).toEqual([]);
      expect(made.deps.warned).toEqual([]);
    });

    it('starts a new conversation, with one warning that names the pointer file, for a pointer that holds no session id', async () => {
      const made = await seeded({ coordinator: 'junk', workers: [] });
      const output = await succeeded(made.deps);
      expect(startArgs(made.tmux)).not.toContain('--resume');
      expect(output.json).toMatchObject({ started: true, coordinatorResumed: false });
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain(layoutOf(HOME).coordinatorLastSessionFile);
      expect(made.deps.warned[0]).toContain('NOT resumed');
      expect(made.tmux.sessions().has('demo')).toBe(true);
    });
  });

  it('starts a new conversation for a coordinator and a worker whose conversations are not on disk', async () => {
    const made = await seeded({ coordinator: 'owned', unsaved: [COORDINATOR_SESSION, SESSION.alpha] });
    const output = await succeeded(made.deps);
    expect(startArgs(made.tmux)).not.toContain('--resume');
    expect(output.json).toMatchObject({ coordinatorResumed: false, workers: { resumed: ['beta', 'gamma'], started: ['alpha'], skipped: [], failed: [] } });
    expect(made.deps.warned).toContainEqual(expect.stringContaining('A new conversation starts for the coordinator: '));
    expect(output.lines.map((line) => line.text)).toContain('Started with a new conversation: alpha.');
  });

  describe('a session whose line is lost', () => {
    const lose = (deps: FakeDeps, sessionId: string): void => deps.seed(`${layoutOf(HOME).heartbeatDir}/${sessionId}`, '');

    it('resumes the coordinator and the worker by the ids of their pointers, and names them', async () => {
      const made = await seeded({ coordinator: 'owned' });
      lose(made.deps, COORDINATOR_SESSION);
      lose(made.deps, SESSION.beta);
      const output = await succeeded(made.deps);
      expect(startArgs(made.tmux)).toContain(COORDINATOR_SESSION);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(output.json).toMatchObject({ coordinatorResumed: true, workers: { resumed: ['alpha', 'beta', 'gamma'] } });
      expect(made.deps.warned).toEqual([
        expect.stringContaining(`resumes the conversation ${COORDINATOR_SESSION} by its id only`),
        expect.stringContaining(`resumes the conversation ${SESSION.beta} by its id only`),
      ]);
    });

    it('does not give a worker the id that the pointer of the coordinator held before the new coordinator replaced it', async () => {
      const made = await seeded();
      must(await writeCoordinatorSession(made.deps, HOME, SESSION.alpha));
      lose(made.deps, SESSION.alpha);
      // The hook of the new coordinator replaces the pointer before the workers are read.
      const run = made.deps.run;
      const deps: FakeDeps = {
        ...made.deps,
        run: async (command, args, options) => {
          if (command === 'tmux' && args.includes('new-session')) must(await writeCoordinatorSession(made.deps, HOME, COORDINATOR_SESSION));
          return run(command, args, options);
        },
      };
      const output = await succeeded(deps);
      expect(output.json).toMatchObject({ coordinatorResumed: false, workers: { resumed: ['beta', 'gamma'], skipped: ['alpha'] } });
      expect(resumesOf(made.tmux)).toEqual({ beta: SESSION.beta, gamma: SESSION.gamma });
    });
  });

  describe('a worker with no usable id', () => {
    it.each<[string, Seed]>([
      ['no pointer', { pointers: { beta: null } }],
      ['a pointer that holds no session id', { pointers: { beta: 'junk' } }],
    ])('skips the worker with one warning, resumes the others and exits 1, for %s', async (_name, seed) => {
      const made = await seeded(seed);
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: true } });
      expect(made.deps.warned).toHaveLength(1);
      const [warning = ''] = made.deps.warned;
      expect(warning).toContain('beta');
      expect(warning).toContain(workerPathsOf(HOME, 'beta').lastSessionFile);
      expect(warning).toContain('factory worker resume beta');
      expect(resumesOf(made.tmux)).toEqual({ alpha: SESSION.alpha, gamma: SESSION.gamma });
      expect(made.tmux.sessions().has('demo')).toBe(true);
      expect(killsOf(made.tmux)).toEqual([]);
      if (result.ok) expect(result.value.json).toMatchObject({ workers: { resumed: ['alpha', 'gamma'], started: [], skipped: ['beta'], failed: [] } });
    });
  });

  describe('a worker that does not start again', () => {
    it('warns with the worker, does not try again, goes on and keeps the session, when its pane ends at once', async () => {
      const made = await seeded({ program: endsPaneFor(SESSION.beta) });
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: true } });
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('beta');
      expect(splitsOf(made.deps)).toBe(1 + IDS.length);
      expect(resumesOf(made.tmux)).toEqual({ alpha: SESSION.alpha, gamma: SESSION.gamma });
      expect(made.tmux.sessions().has('demo')).toBe(true);
      expect(killsOf(made.tmux)).toEqual([]);
      if (result.ok) expect(result.value.json).toMatchObject({ workers: { resumed: ['alpha', 'gamma'], started: [], skipped: [], failed: ['beta'] } });
    });

    it('warns with the worker, and keeps its pane, when the session writes no line', async () => {
      const made = await seeded({ program: silentFor(SESSION.beta) });
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: true } });
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('beta');
      expect(splitsOf(made.deps)).toBe(1 + IDS.length);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(killsOf(made.tmux)).toEqual([]);
      if (result.ok) expect(result.value.json).toMatchObject({ workers: { resumed: ['alpha', 'gamma'], started: [], failed: ['beta'] } });
    });

    it('starts no pane for a work copy with a wrong settings file, warns with the file, and exits 1', async () => {
      const bad = '[]';
      const made = await seeded({ settings: { beta: bad } });
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: true, value: { failed: true } });
      expect(made.deps.warned).toHaveLength(1);
      expect(made.deps.warned[0]).toContain('work-copies/web/beta/.claude/settings.local.json');
      expect(resumesOf(made.tmux)).toEqual({ alpha: SESSION.alpha, gamma: SESSION.gamma });
    });
  });

  describe('the record of the recovery', () => {
    const RECORD = layoutOf(HOME).recoveryRunFile;
    const LINE =
      'factory: the machine or this session was restarted, and factory resumed your conversation. Background work can have ended. ' +
      'This line is not owner input, approves nothing and answers no open question. Check what your last step did before you do it again. ' +
      'Ask again for each approval that was open. If the owner interrupted your last turn, do nothing and wait. ' +
      'Else continue the task that you had. List your crons before you make one. Start again only the background work that you still need. ' +
      'The count is from the end of your last full turn, so also check work that you started after it. ' +
      'Workers can still start: run factory status to see the end.';

    interface Row {
      readonly role: string;
      readonly id: string;
      readonly line: string;
      readonly result: string;
      readonly launched_at: string | null;
      readonly event_at: string | null;
    }

    const recordOf = (deps: FakeDeps): { readonly state: string; readonly rows: readonly Row[] } =>
      JSON.parse(deps.files.get(RECORD) ?? '{"state":"absent","rows":[]}') as { state: string; rows: readonly Row[] };
    const rowOf = (deps: FakeDeps, id: string): Row | undefined => recordOf(deps).rows.find((row) => row.id === id);

    /** The launches with a continue line: `coordinator`, or the id of the worker. */
    const linedOf = (tmux: TmuxLog): readonly string[] => [
      ...(startArgs(tmux).includes(LINE) ? ['coordinator'] : []),
      ...workerPanes(tmux).filter((pane) => pane.command.includes(LINE)).map((pane) => pane.options[tmuxNames.optionWorker] ?? ''),
    ];

    /** The deps that run `before` at each call that makes the session, and can give another result for it. */
    const atNewSession = (deps: FakeDeps, before: () => ReturnType<FakeDeps['run']> | undefined): FakeDeps => ({
      ...deps,
      run: async (command, args, options) =>
        (command === 'tmux' && args[0] === 'new-session' ? await before() : undefined) ?? deps.run(command, args, options),
    });

    const newSessions = (tmux: TmuxLog): number => tmux.commands().filter((command) => command.startsWith('new-session')).length;

    it('writes the record before the session is made, and says sent for the coordinator line before that call', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      const atStart: (Row | undefined)[] = [];
      await succeeded(atNewSession(made.deps, () => {
        atStart.push(rowOf(made.deps, 'demo'), rowOf(made.deps, 'alpha'));
        return undefined;
      }));
      expect(atStart).toEqual([
        expect.objectContaining({ role: 'coordinator', line: 'sent', result: 'pending', launched_at: expect.any(String) }),
        expect.objectContaining({ role: 'worker', line: 'owed', result: 'pending', launched_at: null }),
      ]);
      expect(linedOf(made.tmux)).toEqual(['coordinator', 'alpha']);
      const words = startArgs(made.tmux);
      const at = words.indexOf('--resume');
      expect(words.slice(at, at + 2)).toEqual(['--resume', COORDINATOR_SESSION]);
      expect(recordOf(made.deps).state).toBe('done');
      expect(rowOf(made.deps, 'demo')?.result).toBe('back');
    });

    it('prints one line for each worker and one for the coordinator before it attaches', async () => {
      const made = await seeded({ tty: true, coordinator: 'owned', busy: ['coordinator', 'alpha'], program: takesLine });
      const events: string[] = [];
      const output = await succeeded({
        ...made.deps,
        note: (message) => { events.push(message); },
        runAttached: async (command, args, options) => {
          events.push('attach');
          return made.deps.runAttached(command, args, options);
        },
      });
      expect(events).toEqual([
        '1 of 3: alpha is back. It was busy and got the line to continue.',
        '2 of 3: beta is back. It was idle.',
        '3 of 3: gamma is back. It was idle.',
        'The coordinator is back. It was busy and got the line to continue.',
        'attach',
      ]);
      expect(output.lines.map((line) => line.text)).toContain('The coordinator resumes its earlier conversation.');
      expect(output.failed).toBe(false);
    });

    it('does not say that the line arrived when the coordinator only started', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator'], workers: [], coordinatorProgram: 'starts-only' });
      await succeeded(made.deps);
      expect(made.deps.noted).toEqual([
        'The coordinator is back. It was busy. Its launch had the line to continue, and no event shows that it arrived.',
      ]);
    });

    it('sends no second line for the same last event, when the coordinator wrote nothing after the first one', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator'], workers: [], coordinatorProgram: 'silent' });
      await succeeded(made.deps);
      expect(linedOf(made.tmux)).toEqual(['coordinator']);
      await made.deps.run('tmux', ['kill-session', '-t', '=demo']);
      await succeeded(made.deps);
      expect(newSessions(made.tmux)).toBe(2);
      const second = made.tmux.calls.filter((call) => call.args[0] === 'new-session')[1]?.args ?? [];
      expect(second).toContain(COORDINATOR_SESSION);
      expect(second).not.toContain(LINE);
      expect(made.deps.noted.at(-1)).toBe('The coordinator is not back.');
    });

    it('sends no line and prints one warning for a damaged record', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      made.deps.seed(RECORD, 'junk\n');
      await succeeded(made.deps);
      expect(linedOf(made.tmux)).toEqual([]);
      expect(made.deps.warned).toEqual([expect.stringContaining('is damaged')]);
      expect(rowOf(made.deps, 'demo')?.line).toBe('off');
      expect(rowOf(made.deps, 'alpha')?.line).toBe('off');
    });

    it('sends no line and prints one warning for a record that cannot be written, and still starts', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      const output = await succeeded(withFailingWrites(made.deps, (path) => path === RECORD));
      expect(linedOf(made.tmux)).toEqual([]);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(made.deps.warned).toEqual([
        `This start sends no line to a session, because the recovery record cannot be written: cannot write ${RECORD}: disk full.`,
      ]);
      expect(output.json).toMatchObject({ started: true, coordinatorResumed: true });
      expect(made.deps.files.has(RECORD)).toBe(false);
    });

    it('keeps the row of a session that this run does not start', async () => {
      const made = await seeded({ workers: [] });
      const zeta = {
        role: 'worker', id: 'zeta', session_id: SESSION.alpha, unused_id: null, before: 'busy', event_at: '2029-12-31T10:00:00.000Z',
        finished_at: null, lost: { command: null, monitor: null, agent: null, wakeup: null, other: null }, line: 'sent',
        launched_at: null, result: 'back',
      };
      made.deps.seed(RECORD, `${JSON.stringify({
        schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: 0, state: 'done', runner: { pid: 7, start_ms: 7 },
        rows: [zeta],
      })}\n`);
      await succeeded(made.deps);
      expect(rowOf(made.deps, 'zeta')).toEqual(zeta);
    });

    it.each<[string, Setup, string]>([
      ['git tracks a path of the state folder', { tracked: ['.factory/lessons.md'] }, 'git tracks a path of the folder .factory/.'],
      ['the check of git fails', { listFails: true }, 'git cannot check if it tracks a path of .factory/'],
    ])('sends no line, writes no record and says why, when %s', async (_name, setup, reason) => {
      const made = await seeded({ ...setup, coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      const output = await succeeded(made.deps);
      expect(linedOf(made.tmux)).toEqual([]);
      expect(made.deps.files.has(RECORD)).toBe(false);
      expect(made.deps.warned.filter((line) => line.startsWith('This start sends no line to a session, because '))).toEqual([
        expect.stringContaining(reason),
      ]);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(output.json).toMatchObject({ started: true, coordinatorResumed: true });
    });

    describe('a run with no record', () => {
      const TRACKED: Setup = { tracked: ['.factory/lessons.md'] };
      const permission = recordedScreen('permission');

      it.each<[string, Setup, (deps: FakeDeps) => FakeDeps]>([
        ['git tracks a path of the state folder', TRACKED, (deps) => deps],
        ['the record cannot be written', {}, (deps) => withFailingWrites(deps, (path) => path === RECORD)],
      ])('prints one line for each worker and one for the coordinator before it attaches, when %s', async (_name, setup, change) => {
        const made = await seeded({ ...setup, tty: true, coordinator: 'owned', busy: ['coordinator', 'alpha'] });
        const events: string[] = [];
        await succeeded(change({
          ...made.deps,
          note: (message) => { events.push(message); },
          runAttached: async (command, args, options) => {
            events.push('attach');
            return made.deps.runAttached(command, args, options);
          },
        }));
        expect(events).toEqual([
          '1 of 3: alpha is back. It was busy. It got no line in this run.',
          '2 of 3: beta is back. It was idle.',
          '3 of 3: gamma is back. It was idle.',
          'The coordinator is back. It was busy. It got no line in this run.',
          'attach',
        ]);
      });

      it('reads no background counts', async () => {
        const made = await seeded({ ...TRACKED, workers: ['alpha'] });
        const counts = { command: 0, monitor: 1, agent: 0, wakeup: 0, other: 0 };
        must(await writeBackground(made.deps, HOME, { marker: 'alpha', worker: 'alpha' }, SESSION.alpha, counts));
        await succeeded(made.deps);
        expect(made.deps.noted).toContain('1 of 1: alpha is back. It was idle.');
      });

      it.each<[string, Setup, number | undefined, string, RegExp]>([
        ['waits at a dialog', { coordinatorProgram: 'silent', tmux: { coordinatorScreen: permission } },
          exitCodeOf['not-ready'], 'The coordinator waits at a dialog in %0. Answer it there.',
          /^The coordinator waits at a dialog in the pane %0\. Answer the dialog in pane %0\. /],
        ['wrote no start line', { coordinatorProgram: 'silent' }, undefined, 'The coordinator is not back.',
          /^The coordinator is not confirmed: the pane %0 runs, but the session wrote no SessionStart line\. /],
      ])('counts a coordinator that %s', async (_name, setup, exitCode, line, warning) => {
        const made = await seeded({ ...TRACKED, ...setup, workers: [] });
        const output = await succeeded(made.deps);
        expect(made.deps.noted).toEqual([line]);
        expect([...made.deps.warned, ...output.warnings].filter((text) => warning.test(text))).toHaveLength(1);
        expect(output.failed).toBe(true);
        expect(output.exitCode).toBe(exitCode);
        expect(output.json).toMatchObject({ coordinatorResumed: false });
      });

      it('names a dialog of the coordinator before it attaches, and exits 0', async () => {
        const made = await seeded({ ...TRACKED, tty: true, workers: [], coordinatorProgram: 'silent', tmux: { coordinatorScreen: permission } });
        const output = await succeeded(made.deps);
        expect(made.deps.noted).toEqual(['The coordinator waits at a dialog in %0. Answer it there.']);
        expect(made.deps.sleeps).toHaveLength(1);
        expect(output.failed).toBe(false);
      });

      it.each<[string, Setup['tmux'], boolean]>([
        ['waits at a dialog', { coordinatorScreen: permission }, true],
        ['wrote no start line', {}, false],
      ])('gives the start path of reboot a coordinator that %s as not back', async (_name, tmux, waits) => {
        const made = await seeded({ workers: [], coordinatorProgram: 'silent', ...(tmux === undefined ? {} : { tmux }) });
        const started = await startAgain(made.deps, HOME, sampleConfig(), newProxyAnswers(), null);
        expect(started).toMatchObject({ ok: true, value: { coordinatorResumed: false, coordinatorEnded: false, absent: [waits] } });
        expect(made.deps.noted).toHaveLength(1);
        expect(made.deps.files.has(RECORD)).toBe(false);
      });
    });

    it('gives no session a line with --no-continue, and names the busy ones', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      expect(await runCli([commands.start, '--home', HOME, '--no-continue'], made.deps, captureSink())).toBe(0);
      expect(linedOf(made.tmux)).toEqual([]);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(made.deps.noted).toContain('1 of 3: alpha is back. It was busy. It got no line in this run.');
      expect(made.deps.noted).toContain('The coordinator is back. It was busy. It got no line in this run.');
    });

    it('starts the coordinator with no line when its row cannot be written', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator'], workers: [] });
      // The first write is the claim, and the second one is the row of the coordinator.
      const output = await succeeded(withFailingWrites(made.deps, (path, attempt) => path === RECORD && attempt === 2));
      expect(newSessions(made.tmux)).toBe(1);
      expect(linedOf(made.tmux)).toEqual([]);
      expect(made.deps.warned).toEqual([
        `The recovery record is not up to date for the coordinator: cannot write ${RECORD}: disk full. It gets no line.`,
      ]);
      expect(made.deps.noted).toEqual(['The coordinator is back. It was busy. It got no line in this run.']);
      expect(output.failed).toBe(false);
    });

    it('starts no session when another run takes the record before the row of the coordinator', async () => {
      const made = await seeded({ coordinator: 'owned', workers: [] });
      let taken = false;
      const deps: FakeDeps = {
        ...made.deps,
        fs: {
          ...made.deps.fs,
          writeTextAtomic: async (path, ...rest) => {
            const written = await made.deps.fs.writeTextAtomic(path, ...rest);
            if (path !== RECORD || taken) return written;
            taken = true;
            made.deps.seed(RECORD, (made.deps.files.get(RECORD) ?? '').replace(/"pid": ?\d+/, '"pid":7'));
            return written;
          },
        },
      };
      expect(await startFactory(deps)).toMatchObject({
        ok: false,
        error: {
          kind: 'failure',
          message: 'another recovery of this factory folder holds the record now, so the session does not start',
          hint: 'Run "factory start" again when it ends.',
        },
      });
      expect(newSessions(made.tmux)).toBe(0);
    });

    it('starts nothing while another start is at work and no session runs', async () => {
      const made = await seeded({ workers: [] });
      made.deps.seed(RECORD, `${JSON.stringify({
        schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: 0, state: 'running',
        runner: { pid: made.deps.pid, start_ms: 1000 }, rows: [],
      })}\n`);
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: 'failure',
          message: 'another start or reboot of this factory folder is at work, so nothing starts',
          hint: 'Wait until it ends, then run "factory start" again.',
        },
      });
      expect(newSessions(made.tmux)).toBe(0);
    });

    it('finishes the record when the session does not start, and sends only the lines that were not sent', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      let failures = 1;
      const deps = atNewSession(made.deps, () => {
        failures -= 1;
        return failures < 0 ? undefined : Promise.resolve(exited(1, '', 'no server\n'));
      });
      expect(await startFactory(deps)).toMatchObject({ ok: false, error: { kind: 'failure' } });
      expect(recordOf(made.deps).state).toBe('done');
      expect(rowOf(made.deps, 'demo')).toMatchObject({ line: 'sent', result: 'not-back' });
      expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: 'owed', result: 'pending' });
      await succeeded(deps);
      expect(linedOf(made.tmux)).toEqual(['alpha']);
    });

    it('gives the start path of reboot the line of the run that it claimed, and finishes that run', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator'], workers: [] });
      const reads = [await readSessionFacts(made.deps, { home: HOME, role: 'coordinator', id: 'demo' })];
      const claim = await claimRecovery(made.deps, HOME, { command: 'reboot', sessionRuns: false, noContinue: false, reads });
      if (!claim.ok || claim.value.kind !== 'claimed') throw new Error('not claimed');
      const started = await startAgain(made.deps, HOME, sampleConfig(), newProxyAnswers(), claim.value.run);
      expect(started).toMatchObject({ ok: true, value: { coordinatorResumed: true, warnings: [] } });
      expect(linedOf(made.tmux)).toEqual(['coordinator']);
      expect(recordOf(made.deps).state).toBe('done');
    });

    describe('a second start', () => {
      const RUNNER = { pid: 4242, start_ms: 1000 };
      const none = { command: null, monitor: null, agent: null, wakeup: null, other: null };
      const splits = (tmux: TmuxLog): number => tmux.commands().filter((command) => command.startsWith('split-window')).length;
      const paneOfWorker = (tmux: TmuxLog, id: string) => workerPanes(tmux).find((pane) => pane.options[tmuxNames.optionWorker] === id);
      const AT_WORK =
        'Another recovery of this factory folder is at work, so this start starts no worker. Run "factory start" again when it ends.';
      const noLivePane = (...ids: readonly string[]): string =>
        'The session runs already. These workers have no live pane: ' +
        `${ids.map((id) => `${id} (start it with "factory worker resume ${id}")`).join(', ')}. ` +
        '"factory start" does not start them, because a worker that was stopped on purpose must stay stopped. ' +
        'To start them with the other workers, run "factory reboot". It stops the running workers first.';

      /**
       * A first start in which the worker alpha did not come back, so its row is open. `fix` removes the fault, and the next
       * start finds the session running.
       */
      const openAlpha = async (seed: Seed = {}): Promise<Made & { readonly fix: () => void }> => {
        let broken = true;
        const program: Program = async (wait) => {
          if (broken && wait.resumeId === SESSION.alpha) return endsPane(wait);
          return takesLine(wait);
        };
        const made = await seeded({ program, ...seed });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        made.deps.noted.splice(0);
        return { ...made, fix: () => { broken = false; } };
      };

      it('launches only the open worker rows with no live pane, never the coordinator, and names the others as today', async () => {
        const made = await openAlpha();
        const gamma = paneOfWorker(made.tmux, 'gamma')?.id ?? '';
        await made.deps.run('tmux', ['kill-pane', '-t', gamma]);
        const coordinator = rowOf(made.deps, 'demo');
        made.fix();
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(before + 1);
        expect(paneOfWorker(made.tmux, 'alpha')).toBeDefined();
        expect(newSessions(made.tmux)).toBe(1);
        expect(made.deps.noted).toEqual(['1 of 1: alpha is back. It was idle.']);
        expect(made.deps.warned).toEqual([expect.stringContaining('"factory worker resume gamma"')]);
        expect(made.deps.warned[0]).not.toContain('alpha');
        expect(output.json).toMatchObject({ started: false, workers: { resumed: ['alpha'], failed: [] }, workersWithoutPane: ['gamma'] });
        expect(output.lines.map((line) => line.text)).toContain('Resumed the workers: alpha.');
        expect(output.failed).toBe(false);
        expect(rowOf(made.deps, 'alpha')?.result).toBe('back');
        expect(rowOf(made.deps, 'demo')).toEqual(coordinator);
        expect(recordOf(made.deps).state).toBe('done');
      });

      it('leaves a stopped worker with an open row stopped', async () => {
        const made = await openAlpha();
        must(await writeStopMark(made.deps, HOME, 'alpha'));
        made.fix();
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(before);
        expect(output.lines.map((line) => line.text)).toContain('The worker alpha stays stopped. Start it with "factory worker resume alpha".');
        expect(output.json).not.toHaveProperty('workers');
        expect(output.failed).toBe(false);
      });

      it.each<[string, boolean, readonly string[]]>([
        ['sends the owed line', false, ['alpha']],
        ['sends no line with --no-continue', true, []],
      ])('%s of a worker whose first launch made no pane', async (_name, noContinue, lined) => {
        const settings = `${COPIES}/alpha/.claude/settings.local.json`;
        const made = await seeded({ settings: { alpha: '[]' }, busy: ['alpha'], program: takesLine });
        await succeeded(made.deps);
        expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: 'owed', result: 'not-back' });
        made.deps.seed(settings, OWN_SETTINGS);
        await succeeded(made.deps, { noContinue });
        expect(linedOf(made.tmux).filter((name) => name !== 'coordinator')).toEqual(lined);
        expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: noContinue ? 'off' : 'sent', result: 'back' });
      });

      it('launches with no proxy of a local file that git tracks', async () => {
        const base = withProxy('stop');
        const config: FactoryConfig = { ...base, core: { ...base.core, workers: { alpha: { proxy: 'local' } } } };
        const made = await openAlpha({ config, fetch: answers });
        made.fix();
        // The home is a git repo, and from now on that repo tracks the local file.
        made.deps.seedDir(`${HOME}/.git`);
        const tracked: FakeDeps = {
          ...made.deps,
          run: async (command, args, options) =>
            command === 'git' && args.includes('ls-files') && args.includes('--') ? exited(0, 'factory.local.yaml\0') : made.deps.run(command, args, options),
        };
        await succeeded(tracked);
        expect(paneOfWorker(made.tmux, 'alpha')?.command).not.toContain(`ANTHROPIC_BASE_URL=${PROXY_URL}`);
      });

      it.each<[string, (deps: FakeDeps) => FakeDeps, readonly string[]]>([
        ['is at work', (deps) => deps, [AT_WORK]],
        ['cannot be checked', (deps) => ({ ...deps, isRunning: () => failure('EPERM') }), [
          'factory cannot check if an earlier recovery still runs, so this start starts no worker. Run "factory start" again. ' +
            'To start one worker now, run "factory worker resume ID".',
          noLivePane('alpha'),
        ]],
      ])('launches nothing while the run of the record %s, and still attaches', async (_name, change, warnings) => {
        const made = await openAlpha({ tty: true });
        made.fix();
        const record = recordOf(made.deps);
        made.deps.seed(RECORD, `${JSON.stringify({ ...record, state: 'running', runner: RUNNER })}\n`);
        const stored = made.deps.files.get(RECORD);
        const before = splits(made.tmux);
        const attached = made.deps.attached.length;
        const output = await succeeded(change(made.deps));
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.files.get(RECORD)).toBe(stored);
        expect(made.deps.attached.length).toBe(attached + 1);
        expect(made.deps.warned).toEqual(warnings);
        expect(output.failed).toBe(false);
      });

      it.each<[string, Setup, string]>([
        ['git tracks a path of the state folder', { tracked: ['.factory/lessons.md'] }, 'git tracks a path of the folder .factory/.'],
        ['the check of git fails', { listFails: true }, 'git cannot check if it tracks a path of .factory/'],
      ])('launches nothing and says why, when %s', async (_name, setup, reason) => {
        const made = await seeded({ ...setup, tmux: { sessions: { demo: HOME } } });
        made.deps.seed(RECORD, `${JSON.stringify({
          schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: 0, state: 'done', runner: RUNNER,
          rows: [{
            role: 'worker', id: 'alpha', session_id: SESSION.alpha, unused_id: null, before: 'busy', event_at: '2029-12-31T10:00:00.000Z',
            finished_at: null, lost: none, line: 'owed', launched_at: null, result: 'pending',
          }],
        })}\n`);
        await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(0);
        expect(made.deps.warned.filter((line) => line.startsWith('This start starts no worker from the recovery record, because '))).toEqual([
          expect.stringContaining(reason),
        ]);
      });

      it.each<[string, (deps: FakeDeps) => FakeDeps, boolean]>([
        ['0 while another run is at work', (deps) => deps, false],
        ['1 when nothing shows if that run still works', (deps) => ({ ...deps, isRunning: () => failure('EPERM') }), true],
      ])('exits %s, when it prints and an open worker is not back', async (_name, change, failed) => {
        const made = await openAlpha();
        made.fix();
        made.deps.seed(RECORD, `${JSON.stringify({ ...recordOf(made.deps), state: 'running', runner: RUNNER })}\n`);
        const output = await succeeded(change(made.deps));
        expect(output.failed).toBe(failed);
        expect(output.exitCode).toBeUndefined();
      });

      it('exits 1 for an open coordinator that has ended, when nothing shows if the run of the record still works', async () => {
        const made = await seeded({ workers: ['alpha'], coordinatorProgram: 'silent', tmux: { programEndsAtOnce: true } });
        await succeeded(made.deps);
        const record = recordOf(made.deps);
        const rows = record.rows.map((row) => (row.role === 'worker' ? { ...row, result: 'not-back' } : row));
        made.deps.seed(RECORD, `${JSON.stringify({ ...record, rows, state: 'running', runner: RUNNER })}\n`);
        must(await writeStopMark(made.deps, HOME, 'alpha'));
        const output = await succeeded({ ...made.deps, isRunning: () => failure('EPERM') });
        expect(output.json).toMatchObject({ started: false, coordinatorEnded: true });
        expect(output.failed).toBe(true);
      });

      it('launches nothing, says why and exits 1, when the record cannot be written', async () => {
        const made = await openAlpha();
        made.fix();
        const before = splits(made.tmux);
        const output = await succeeded(withFailingWrites(made.deps, (path) => path === RECORD));
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.warned).toContainEqual(expect.stringContaining(
          'This start starts no worker from the recovery record, because the record cannot be written: ',
        ));
        expect(output.failed).toBe(true);
      });

      it('does what it did before for a damaged record', async () => {
        const made = await openAlpha();
        made.fix();
        made.deps.seed(RECORD, 'junk\n');
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.files.get(RECORD)).toBe('junk\n');
        expect(made.deps.warned).toEqual([expect.stringContaining('"factory worker resume alpha"')]);
        expect(output.failed).toBe(false);
      });

      it('claims nothing when no row is open', async () => {
        const made = await seeded({ program: takesLine });
        await succeeded(made.deps);
        const stored = made.deps.files.get(RECORD);
        await made.deps.run('tmux', ['kill-pane', '-t', paneOfWorker(made.tmux, 'beta')?.id ?? '']);
        const output = await succeeded(made.deps);
        expect(made.deps.files.get(RECORD)).toBe(stored);
        expect(output.failed).toBe(false);
      });

      it.each<[string, Setup['tmux'], number | undefined]>([
        ['fails again', {}, undefined],
        ['waits at a question', { newPaneScreen: recordedScreen('trust') }, exitCodeOf['not-ready']],
      ])('gives the exit code of a worker that %s', async (_name, tmux, exitCode) => {
        const program: Program = async (wait) => {
          if (wait.resumeId !== SESSION.alpha) return takesLine(wait);
          if (tmux?.newPaneScreen === undefined) await endsPane(wait);
        };
        const made = await seeded({ program, ...(tmux === undefined ? {} : { tmux }) });
        await succeeded(made.deps);
        const pane = paneOfWorker(made.tmux, 'alpha');
        if (pane !== undefined) await made.deps.run('tmux', ['kill-pane', '-t', pane.id]);
        const output = await succeeded(made.deps);
        expect(output.failed).toBe(true);
        expect(output.exitCode).toBe(exitCode);
      });

      it.each<[string, Setup, boolean]>([
        ['prints', {}, true],
        ['attaches', { tty: true }, false],
      ])('counts an open coordinator row whose coordinator has ended, when it %s', async (_name, setup, failed) => {
        const made = await seeded({ ...setup, workers: [], coordinatorProgram: 'silent', tmux: { programEndsAtOnce: true } });
        await succeeded(made.deps);
        const output = await succeeded(made.deps);
        expect(output.lines.map((line) => line.text)).toContain('The coordinator of the session demo has ended.');
        expect(output.json).toMatchObject({ started: false, coordinatorEnded: true });
        expect(output.failed).toBe(failed);
      });

      /** A first start in which the pane of alpha runs, and its session confirms nothing. The next start finds it so. */
      const heldAlpha = async (screen?: string, seed: Seed = {}): Promise<Made & { readonly pane: string }> => {
        const program: Program = async (wait) => {
          if (wait.resumeId !== SESSION.alpha) await takesLine(wait);
        };
        const made = await seeded({ program, ...(screen === undefined ? {} : { tmux: { newPaneScreen: screen } }), ...seed });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        made.deps.noted.splice(0);
        return { ...made, pane: paneOfWorker(made.tmux, 'alpha')?.id ?? '' };
      };

      it.each<[string, string | undefined, number | undefined, (pane: string) => string]>([
        ['waits at a folder question', recordedScreen('trust'), exitCodeOf['not-ready'],
          (pane) => `alpha: waits at a question in ${pane}. Answer it there.`],
        ['waits at another dialog', recordedScreen('permission'), exitCodeOf['not-ready'],
          (pane) => `alpha: waits at a question in ${pane}. Answer it there.`],
        ['is not confirmed', undefined, undefined,
          (pane) => `alpha: not confirmed, but its pane ${pane} runs. Look at it there.`],
      ])('names a worker with a live pane that %s, launches nothing and exits as not back', async (_name, screen, exitCode, line) => {
        const made = await heldAlpha(screen);
        const stored = made.deps.files.get(RECORD);
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(made.deps.warned).toEqual([line(made.pane)]);
        expect(output.failed).toBe(true);
        expect(output.exitCode).toBe(exitCode);
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.files.get(RECORD)).toBe(stored);
      });

      it('exits 0 and names nothing for a question that was answered', async () => {
        const made = await heldAlpha(recordedScreen('trust'));
        expect(rowOf(made.deps, 'alpha')?.result).toBe('waits');
        must(await writeLastSeen(made.deps, HOME, SESSION.alpha, { kind: 'event', event: 'UserPromptSubmit' }, 'alpha'));
        const output = await succeeded(made.deps);
        expect(made.deps.warned).toEqual([]);
        expect(output.failed).toBe(false);
      });

      /** The same node with this screen on each pane, as after a person pressed a key there. */
      const showing = (deps: FakeDeps, screen: string): FakeDeps => ({
        ...deps,
        run: async (command, args, options) =>
          command === 'tmux' && args[0] === 'capture-pane' ? ok({ exitCode: 0, stdout: screen, stderr: '' }) : deps.run(command, args, options),
      });

      /** The session wrote only its start, as after the answer of a session that got no line. */
      const startedOnly = async (deps: FakeDeps, sessionId: string, marker: string): Promise<void> => {
        const start = { kind: 'event', event: 'SessionStart', startSource: 'resume' } as const;
        must(await writeLastSeen(deps, HOME, sessionId, start, marker));
      };

      /** A first start in which the coordinator waits at the folder question. */
      const heldCoordinator = async (): Promise<Made> => {
        const made = await seeded({
          coordinator: 'owned', workers: [], coordinatorProgram: 'silent', tmux: { coordinatorScreen: recordedScreen('trust') },
        });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        return made;
      };

      it.each<[string, () => Promise<Made>, string, string]>([
        ['worker', () => heldAlpha(recordedScreen('trust')), SESSION.alpha, 'alpha'],
        ['coordinator', heldCoordinator, COORDINATOR_SESSION, 'demo'],
      ])('exits 0 and names no %s whose pane shows the input box after an answer', async (_name, held, sessionId, marker) => {
        const made = await held();
        await startedOnly(made.deps, sessionId, marker);
        const output = await succeeded(showing(made.deps, boxedScreen('❯\u00a0')));
        expect([...made.deps.warned, ...output.warnings]).toEqual([]);
        expect(output.failed).toBe(false);
        expect(output.exitCode).toBeUndefined();
        expect(made.tmux.typed()).toEqual([]);
      });

      it.each<[string, string, (deps: FakeDeps) => FakeDeps]>([
        ['still shows a dialog', 'waits at a question', (deps) => showing(deps, recordedScreen('permission'))],
        ['cannot be read', 'waits at a question', (deps) => ({
          ...deps,
          run: async (command, args, options) =>
            command === 'tmux' && args[0] === 'capture-pane' ? failure('no answer') : deps.run(command, args, options),
        })],
      ])('keeps naming a worker and a coordinator while the pane %s', async (_name, words, seen) => {
        const worker = await heldAlpha(recordedScreen('trust'));
        await startedOnly(worker.deps, SESSION.alpha, 'alpha');
        const workerOutput = await succeeded(seen(worker.deps));
        expect(worker.deps.warned).toEqual([`alpha: ${words} in ${worker.pane}. Answer it there.`]);
        expect(workerOutput.exitCode).toBe(exitCodeOf['not-ready']);

        const coordinator = await heldCoordinator();
        await startedOnly(coordinator.deps, COORDINATOR_SESSION, 'demo');
        const output = await succeeded(seen(coordinator.deps));
        expect([...coordinator.deps.warned, ...output.warnings]).toEqual([
          expect.stringMatching(new RegExp(`^The coordinator: ${words} in %\\d+\\. Answer it there\\.$`)),
        ]);
        expect(output.exitCode).toBe(exitCodeOf['not-ready']);
      });

      it('exits 0 for a worker at a question while the run of the record is at work', async () => {
        const made = await heldAlpha(recordedScreen('trust'));
        made.deps.seed(RECORD, `${JSON.stringify({ ...recordOf(made.deps), state: 'running', runner: RUNNER })}\n`);
        const output = await succeeded(made.deps);
        expect(made.deps.warned).toEqual([]);
        expect(output.failed).toBe(false);
      });

      it('names a worker at a question and exits 0 after an attach', async () => {
        const made = await heldAlpha(recordedScreen('trust'), { tty: true });
        const output = await succeeded(made.deps);
        expect(made.deps.warned).toEqual([`alpha: waits at a question in ${made.pane}. Answer it there.`]);
        expect(output.failed).toBe(false);
      });

      it('launches the open rows with no pane, and counts a worker at a question that has one', async () => {
        let broken = true;
        const program: Program = async (wait) => {
          if (wait.resumeId === SESSION.alpha) return;
          if (broken && wait.resumeId === SESSION.beta) return endsPane(wait);
          await takesLine(wait);
        };
        const made = await seeded({ program, tmux: { newPaneScreen: recordedScreen('trust') } });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        made.deps.noted.splice(0);
        broken = false;
        const output = await succeeded(made.deps);
        const pane = paneOfWorker(made.tmux, 'alpha')?.id ?? '';
        expect(made.deps.noted).toEqual(['1 of 1: beta is back. It was idle.']);
        expect(made.deps.warned).toEqual([`alpha: waits at a question in ${pane}. Answer it there.`]);
        expect(output.exitCode).toBe(exitCodeOf['not-ready']);
      });

      it('starts no second pane for a worker that answered, worked and lost its pane, and names it', async () => {
        const made = await heldAlpha(recordedScreen('trust'));
        must(await writeLastSeen(made.deps, HOME, SESSION.alpha, { kind: 'event', event: 'UserPromptSubmit' }, 'alpha'));
        await made.deps.run('tmux', ['kill-pane', '-t', made.pane]);
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.warned).toEqual([noLivePane('alpha')]);
        expect(output.failed).toBe(false);
        expect(output.exitCode).toBeUndefined();
      });

      it('sends the owed line of a worker that worked after an earlier launch, and whose last launch made no pane', async () => {
        const settings = `${COPIES}/alpha/.claude/settings.local.json`;
        const made = await seeded({ program: takesLine });
        await succeeded(made.deps);
        must(await writeLastSeen(made.deps, HOME, SESSION.alpha, { kind: 'event', event: 'UserPromptSubmit' }, 'alpha'));
        await made.deps.run('tmux', ['kill-session', '-t', '=demo']);
        made.deps.seed(settings, '[]');
        await succeeded(made.deps);
        const open = rowOf(made.deps, 'alpha');
        expect(open).toMatchObject({ line: 'owed', result: 'not-back' });
        expect(Date.parse(open?.event_at ?? '')).toBeGreaterThan(Date.parse(open?.launched_at ?? ''));
        made.deps.seed(settings, OWN_SETTINGS);
        const before = splits(made.tmux);

        await succeeded(made.deps);

        expect(splits(made.tmux)).toBe(before + 1);
        expect(paneOfWorker(made.tmux, 'alpha')?.command).toContain(LINE);
        expect(rowOf(made.deps, 'alpha')).toMatchObject({ line: 'sent', result: 'back' });
      });

      it('launches nothing and says why, when the panes of the workers cannot be read', async () => {
        const made = await openAlpha();
        made.fix();
        let lists = 0;
        // The first list is the check of the workers with no pane. The second one is for the open sessions.
        const flaky: FakeDeps = {
          ...made.deps,
          run: async (command, args, options) => {
            if (command === 'tmux' && args[0] === 'list-panes' && (lists += 1) === 2) return failure('no answer');
            return made.deps.run(command, args, options);
          },
        };
        const before = splits(made.tmux);
        const output = await succeeded(flaky);
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.warned).toEqual([
          'This start starts no worker from the recovery record, because the panes cannot be read: no answer.',
          noLivePane('alpha'),
        ]);
        expect(output.failed).toBe(true);
      });

      it('names a worker that was back and lost its pane, also while another run is at work', async () => {
        const made = await seeded({ program: takesLine });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        await made.deps.run('tmux', ['kill-pane', '-t', paneOfWorker(made.tmux, 'beta')?.id ?? '']);
        made.deps.seed(RECORD, `${JSON.stringify({ ...recordOf(made.deps), state: 'running', runner: RUNNER })}\n`);
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(before);
        expect(made.deps.warned).toEqual([AT_WORK, noLivePane('beta')]);
        expect(output.failed).toBe(false);
      });

      /** A session that runs with a coordinator pane that has ended, and a record with only the row of the coordinator. */
      const endedCoordinator = async (result: 'back' | 'not-back', seed: Seed = {}): Promise<Made> => {
        const made = await seeded({ workers: [], tmux: { sessions: { demo: HOME }, endedCoordinators: ['demo'] }, ...seed });
        made.deps.seed(RECORD, `${JSON.stringify({
          schema: 'factory.recovery-run/v1', command: 'start', started_at_ms: 0, state: 'done', runner: RUNNER,
          rows: [{
            role: 'coordinator', id: 'demo', session_id: COORDINATOR_SESSION, unused_id: null, before: 'busy',
            event_at: '2029-12-31T10:00:00.000Z', finished_at: null, lost: none, line: 'none', launched_at: null, result,
          }],
        })}\n`);
        return made;
      };

      it.each<[string, 'back' | 'not-back', Seed]>([
        ['was back before it ended', 'back', {}],
        ['has a session that worked after its row', 'not-back', { coordinator: 'owned', busy: ['coordinator'] }],
      ])('exits 0 for an ended coordinator that %s', async (_name, result, seed) => {
        const made = await endedCoordinator(result, seed);
        const output = await succeeded(made.deps);
        expect(output.json).toMatchObject({ coordinatorEnded: true });
        expect(output.failed).toBe(false);
      });

      it('exits 1 for an ended coordinator that is not back', async () => {
        const made = await endedCoordinator('not-back');
        expect((await succeeded(made.deps)).failed).toBe(true);
      });

      it('does not give an open worker the id that the new coordinator replaced', async () => {
        const made = await seeded();
        must(await writeCoordinatorSession(made.deps, HOME, SESSION.alpha));
        made.deps.seed(`${layoutOf(HOME).heartbeatDir}/${SESSION.alpha}`, '');
        await succeeded(made.deps);
        const before = splits(made.tmux);
        const output = await succeeded(made.deps);
        expect(splits(made.tmux)).toBe(before);
        expect(resumesOf(made.tmux)).toEqual({ beta: SESSION.beta, gamma: SESSION.gamma });
        expect(output.failed).toBe(true);
      });

      it('exits 0 and names nothing for a session that is back and only needs a look', async () => {
        const made = await seeded({ coordinator: 'owned', busy: ['coordinator'], workers: [], coordinatorProgram: 'starts-only' });
        await succeeded(made.deps);
        expect(rowOf(made.deps, 'demo')).toMatchObject({ line: 'sent', result: 'back' });
        made.deps.warned.splice(0);
        const output = await succeeded(made.deps);
        expect(made.deps.warned).toEqual([]);
        expect(output.failed).toBe(false);
      });

      it.each<[string, Setup['tmux'], number | undefined, RegExp]>([
        ['waits at a dialog', { coordinatorScreen: recordedScreen('permission') }, exitCodeOf['not-ready'],
          /^The coordinator: waits at a question in %\d+\. Answer it there\.$/],
        ['is not confirmed', {}, undefined, /^The coordinator: not confirmed, but its pane %\d+ runs\. Look at it there\.$/],
      ])('names a coordinator with a live pane that %s, and starts no second one', async (_name, tmux, exitCode, line) => {
        const made = await seeded({ workers: [], coordinatorProgram: 'silent', ...(tmux === undefined ? {} : { tmux }) });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        const output = await succeeded(made.deps);
        expect(made.deps.warned).toEqual([expect.stringMatching(line)]);
        expect(output.failed).toBe(true);
        expect(output.exitCode).toBe(exitCode);
        expect(newSessions(made.tmux)).toBe(1);
      });

      /** A first start with a coordinator that writes no line, so its row stays open. The value holds the id of its pane. */
      const openCoordinator = async (): Promise<Made & { readonly pane: string }> => {
        const made = await seeded({ workers: [], coordinatorProgram: 'silent' });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        return { ...made, pane: made.tmux.panes().find((pane) => pane.options[tmuxNames.optionNode] === 'demo')?.id ?? '' };
      };

      it('names a coordinator whose pane is gone as ended, and exits as not back', async () => {
        const made = await openCoordinator();
        await made.deps.run('tmux', ['kill-pane', '-t', made.pane]);
        const output = await succeeded(made.deps);
        const lines = output.lines.map((line) => line.text);
        expect(lines).toContain('The coordinator of the session demo has ended.');
        expect(lines).toContain(ENDED_REMEDY);
        expect(output.json).toMatchObject({ started: false, coordinatorEnded: true });
        expect(output.failed).toBe(true);
        expect(newSessions(made.tmux)).toBe(1);
      });

      it('does not take a coordinator pane that cannot be read as ended, and says that it is not checked', async () => {
        const made = await openCoordinator();
        const unread: FakeDeps = {
          ...made.deps,
          run: async (command, args, options) =>
            command === 'tmux' && args[0] === 'display-message' ? failure('no answer') : made.deps.run(command, args, options),
        };
        const output = await succeeded(unread);
        expect(output.json).not.toHaveProperty('coordinatorEnded');
        expect(made.deps.warned).toEqual(['cannot check the coordinator of the last start: no answer']);
        expect(output.failed).toBe(false);
      });

      it('names a coordinator at a folder question one time', async () => {
        const made = await seeded({ workers: [], coordinatorProgram: 'silent', tmux: { coordinatorScreen: recordedScreen('trust') } });
        await succeeded(made.deps);
        made.deps.warned.splice(0);
        const output = await succeeded(made.deps);
        expect([...made.deps.warned, ...output.warnings]).toEqual([expect.stringContaining('The coordinator waits on a folder question.')]);
        expect(output.exitCode).toBe(exitCodeOf['not-ready']);
      });
    });

    const trust = recordedScreen('trust');
    const silent: Program = () => {};

    it.each<[string, Seed, number | undefined]>([
      ['a worker whose pane ends', { program: endsPaneFor(SESSION.beta) }, undefined],
      ['a worker with no usable id', { pointers: { beta: null } }, undefined],
      ['workers that all wait at a question', { program: silent, tmux: { newPaneScreen: trust } }, exitCodeOf['not-ready']],
      ['a coordinator that waits at a question', {
        workers: [], coordinatorProgram: 'silent', tmux: { coordinatorScreen: recordedScreen('trust') },
      }, exitCodeOf['not-ready']],
      ['one worker that waits and one that failed', {
        program: async (wait) => { if (wait.resumeId === SESSION.beta) await endsPane(wait); },
        tmux: { newPaneScreen: trust },
      }, undefined],
      ['a coordinator that is not back', { workers: [], coordinatorProgram: 'silent' }, undefined],
    ])('exits for %s when it prints how to attach', async (_name, seed, exitCode) => {
      const made = await seeded(seed);
      const output = await succeeded(made.deps);
      expect(output.failed).toBe(true);
      expect(output.exitCode).toBe(exitCode);
      expect(recordOf(made.deps).state).toBe('done');
    });

    it('exits 1 when the workers cannot be listed, and the coordinator still starts', async () => {
      const made = await seeded({ workers: [] });
      made.deps.seed(layoutOf(HOME).workersDir, 'not a folder');
      const output = await succeeded(made.deps);
      expect(newSessions(made.tmux)).toBe(1);
      expect(output).toMatchObject({ failed: true, json: { workers: null } });
      expect(output.exitCode).toBeUndefined();
      expect(made.deps.warned).toEqual([
        'This start sends no line to a session, because the workers cannot be listed: ' +
          'cannot read /w/node/.factory/workers: it is not a folder.',
        expect.stringMatching(/^The workers are not resumed: cannot read \/w\/node\/\.factory\/workers: it is not a folder\./),
      ]);
    });

    it('resumes all workers with no line, and says why one time, when the list of the workers fails one time', async () => {
      const made = await seeded({ coordinator: 'owned', busy: ['coordinator', 'alpha'] });
      const listing = made.deps.fs.list;
      let failures = 1;
      const output = await succeeded({ ...made.deps, fs: { ...made.deps.fs, list: async (path) =>
        path === layoutOf(HOME).workersDir && (failures -= 1) >= 0 ? failure('EIO') : listing(path) } });
      expect(resumesOf(made.tmux)).toEqual(SESSION);
      expect(linedOf(made.tmux)).toEqual([]);
      expect(made.deps.warned).toEqual(['This start sends no line to a session, because the workers cannot be listed: EIO.']);
      expect(output.failed).toBe(false);
    });

    it('names a coordinator whose pane ended, and does not say that it resumes', async () => {
      const made = await seeded({ coordinator: 'owned', workers: [], coordinatorProgram: 'silent', tmux: { programEndsAtOnce: true } });
      const output = await succeeded(made.deps);
      const lines = output.lines.map((line) => line.text);
      expect(lines).toContain('The coordinator of the session demo has ended.');
      expect(lines).not.toContain('The coordinator resumes its earlier conversation.');
      expect(output).toMatchObject({ failed: true, json: { coordinatorResumed: false, coordinatorEnded: true } });
      expect(rowOf(made.deps, 'demo')?.result).toBe('not-back');
    });

    it.each<[string, Seed, boolean]>([
      ['switches the client', { tty: true, env: { TMUX: '/example/tmux/default,1,0' } }, true],
      ['attaches', { tty: true }, false],
    ])('gives the exit of a failed worker only without an attach: it %s', async (_name, setup, failed) => {
      const made = await seeded({ ...setup, program: endsPaneFor(SESSION.beta) });
      expect((await succeeded(made.deps)).failed).toBe(failed);
    });
  });

  describe('the proxy', () => {
    it('asks a proxy once for the run, for the coordinator and for three workers that use it', async () => {
      const base = withProxy('stop');
      const config: FactoryConfig = {
        ...base,
        core: { ...base.core, workers: Object.fromEntries(IDS.map((id) => [id, { proxy: 'local' }])) },
      };
      const made = await seeded({ config, fetch: answers });
      await succeeded(made.deps);
      expect(made.deps.fetched).toHaveLength(1);
      expect(resumesOf(made.tmux)).toEqual(SESSION);
    });
  });
});

describe('start:the home and the config', () => {
  it('fails when the config is missing or invalid', async () => {
    const { deps } = make();
    deps.files.delete(`${HOME}/factory.yaml`);
    expect(await startFactory(deps)).toMatchObject({ ok: false, error: { kind: 'failure' } });
    deps.files.set(`${HOME}/factory.yaml`, 'schema: 2\n');
    expect(await startFactory(deps)).toMatchObject({ ok: false, error: { kind: 'failure' } });
  });

  it('fails when the home is not a folder', async () => {
    const { deps } = make();
    deps.seed('/w/file', 'x');
    const result = await startFactory(deps, { home: '/w/file' });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) expect(result.error.message).toBe('/w/file is not a folder');
  });

  it('finds the home from FACTORY_HOME', async () => {
    const { deps } = make({ env: { FACTORY_HOME: HOME } });
    const result = await runStart(deps, { home: undefined, dryRun: true });
    expect(result.ok).toBe(true);
  });

  it.each([false, true])('starts a registered home that is inside a git work tree (dry run: %s)', async (dryRun) => {
    const { deps } = make({ workTree: '/w' });
    expect((await startFactory(deps, { dryRun })).ok).toBe(true);
  });
});

describe('start:a folder with a config file', () => {
  it('starts a factory with no entry in the factory list', async () => {
    const { deps } = make();
    deps.files.delete('/state/factory/homes.json');
    expect(await startFactory(deps, { dryRun: true })).toMatchObject({ ok: true });
  });

  it('keeps two roots apart: each resolves its own config', async () => {
    const { deps } = make({ cwd: `${HOME}/deep` });
    const other = { ...sampleConfig(), core: { ...sampleConfig().core, node: { id: 'other', layer: 1 } } };
    seedConfig(deps, '/w/other', other);
    registerRoot(deps, '/w/other', 'other');
    deps.seed('/w/other/coordinator/CLAUDE.md', claudeFileText(other));
    deps.seed(layoutOf('/w/other').workerMd, workerFileText(other, noSetupTexts));
    deps.seedDir(`${HOME}/deep`);
    deps.seedDir('/w/other/deep');
    const first = await runStart(deps, { home: undefined, dryRun: true });
    expect(first.ok && first.value.json['session']).toBe('demo');
    const second = await runStart({ ...deps, cwd: '/w/other/deep' }, { home: undefined, dryRun: true });
    expect(second.ok && second.value.json['session']).toBe('other');
  });
});

describe('start:the two config files', () => {
  const LOCAL = `${HOME}/factory.local.yaml`;

  it('exits 2 and names init when factory.yaml has no factory.local.yaml next to it, and starts nothing', async () => {
    const { deps, tmux } = make();
    deps.files.delete(LOCAL);
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    if (!result.ok) {
      expect(result.error.message).toContain('factory.local.yaml not found');
      expect(result.error.hint).toContain('factory init');
    }
    expect(tmux.calls).toEqual([]);
  });

  it('fails the load, and makes no tmux call, when a pulled change adds a proxy entry to factory.yaml', async () => {
    const { deps, tmux } = make({ fetch: answers });
    const shared = deps.files.get(`${HOME}/factory.yaml`) ?? '';
    deps.seed(
      `${HOME}/factory.yaml`,
      `${shared}proxies:\n  - id: pulled\n    base_url: "http://203.0.113.9:8080"\n    health: /health\n`,
    );
    const result = await startFactory(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!result.ok) {
      expect(result.error.message).toContain('proxies: unknown key');
    }
    expect(tmux.calls).toEqual([]);
    expect(deps.fetched).toEqual([]);
  });

  it('takes the proxy of the session from the local file only', async () => {
    const { deps, tmux } = make({ config: withProxy('stop'), fetch: answers });
    await succeeded(deps);
    expect(deps.fetched).toEqual([`${PROXY_URL}/health`]);
    expect(tmux.calls.length).toBeGreaterThan(0);
  });
});

describe('start: the root checks', () => {
  const ALL_PROBES = ['factory.local.yaml', '.factory/node.json', 'coordinator/CLAUDE.md', 'work-copies/probe', 'web/CLAUDE.md'];

  it('warns when git tracks the local file, names the step and the check of the values, and starts', async () => {
    const { deps } = make({ tracked: ['factory.local.yaml'] });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.warned[0]).toContain('factory.local.yaml');
    expect(deps.warned[0]).toContain('git rm --cached');
    expect(deps.warned[0]).toContain('First check the values in this file, because they can come from the commit.');
  });

  it.each([
    ['a path under the state folder', '.factory/lessons.md'],
    ['a path under the coordinator folder', 'coordinator/CLAUDE.md'],
  ])('warns and starts for %s that git tracks', async (_name, path) => {
    const { deps } = make({ tracked: [path] });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.warned.join(' ')).toContain(path);
    expect(deps.warned.join(' ')).toContain('git rm --cached');
    expect(deps.warned.join(' ')).not.toContain('check the values');
  });

  it('gives the same warning in a dry run', async () => {
    const { deps, tmux } = make({ tracked: ['factory.local.yaml'] });
    expect((await succeeded(deps, { dryRun: true })).json).toMatchObject({ dryRun: true });
    expect(deps.warned.join(' ')).toContain('git rm --cached');
    expect(tmux.sessions().size).toBe(0);
  });

  it.each(ALL_PROBES)('warns and starts when git does not ignore %s', async (probe) => {
    const { deps } = make({ ignored: ALL_PROBES.filter((path) => path !== probe) });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.warned).toEqual([expect.stringContaining('git does not ignore')]);
  });

  it('warns, names the command to run, and starts when git can not answer the ignore question', async () => {
    const { deps } = make({ ignoreFails: true });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.warned.join(' ')).toContain('run "factory doctor"');
  });

  it('says that the files are not checked, and starts, when the list of tracked files is at its cap', async () => {
    const tracked = Array.from({ length: trackedFiles.maxCount + 1 }, (_value, index) => `docs/f${index}.md`);
    const { deps } = make({ tracked });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.warned.join(' ')).toContain('not checked');
    expect(deps.warned.join(' ')).toContain('git rm --cached');
  });

  it('goes on, with a warning that names the path, when the root tracks an instruction file', async () => {
    const { deps } = make({ tracked: ['AGENTS.md'] });
    const output = await succeeded(deps);
    expect(output.json).toMatchObject({ started: true });
    expect(deps.warned.join(' ')).toContain('AGENTS.md');
    expect(deps.warned.join(' ')).toContain('every receiver');
  });

  it('starts a root with tracked files, and asks nothing', async () => {
    const { deps } = make({ tracked: ['scripts/run.sh'] });
    const output = await succeeded(deps);
    expect(output.json).toMatchObject({ started: true });
    expect(deps.warned).toEqual([]);
    expect(deps.prompts).toEqual([]);
  });

  it('starts with a project folder that is a link to a folder outside the root', async () => {
    const { deps } = make({ links: { [`${HOME}/web`]: '/elsewhere/web' } });
    deps.seedDir('/elsewhere/web');
    const output = await succeeded(deps);
    expect(output.json).toMatchObject({ started: true });
    expect(deps.warned).toEqual([]);
  });

  it('goes on, with a warning, for a file URL in a tracked file', async () => {
    const { deps } = make({ tracked: ['docs/setup.md'] });
    deps.seed(`${HOME}/docs/setup.md`, 'repo: file:///srv/repos/web.git\n');
    const output = await succeeded(deps);
    expect(output.json).toMatchObject({ started: true });
    expect(deps.warned.join(' ')).toContain('docs/setup.md');
  });

  it('prints no notice for a root with no finding', async () => {
    const { deps } = make();
    await succeeded(deps);
    expect(deps.warned).toEqual([]);
  });
});

describe('start: the repair of the root .gitignore', () => {
  const FULL = '# factory:begin share list\n/*\n!/.gitignore\n!/factory.yaml\n!/setup/\n# factory:end share list\n';
  const BROKEN = '# mine first\r\n/zeta\n# factory:begin share list\n/*\n!/.gitignore\n# factory:end share list\n/alpha\n!/notes.md\n# no line end';
  const REPAIRED = `# mine first\r\n/zeta\n${FULL}/alpha\n!/notes.md\n# no line end`;

  it('adds the lines that are not there, names them, keeps each line of the person in its order, and starts', async () => {
    const { deps } = make({ gitignore: BROKEN });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.files.get(GITIGNORE)).toBe(REPAIRED);
    expect(deps.warned).toEqual(['Added these lines to .gitignore: "!/factory.yaml", "!/setup/".']);
  });

  it('keeps the lines of the person from inside the share list, below it and in their order', async () => {
    const { deps } = make({ gitignore: FULL.replace('!/setup/\n', '!/b.md\n!/a.md\n') + '/last\n' });
    await succeeded(deps);
    expect(deps.files.get(GITIGNORE)).toBe(`${FULL}!/b.md\n!/a.md\n/last\n`);
    expect(deps.warned).toEqual([
      'Added these lines to .gitignore: "!/setup/". Your lines from inside the share list are now below it.',
    ]);
  });

  it('makes the file again when it is not there', async () => {
    const { deps } = make();
    deps.files.delete(GITIGNORE);
    await succeeded(deps);
    expect(deps.files.get(GITIGNORE)).toBe(FULL);
  });

  it('writes nothing at the next start', async () => {
    const { deps } = make({ gitignore: BROKEN });
    await succeeded(deps);
    deps.warned.length = 0;
    const writes: string[] = [];
    await succeeded(withFsWatch(deps, (method, path) => { if (method.startsWith('write') || method === 'rename') writes.push(path); }));
    expect(writes.filter((path) => path.startsWith(GITIGNORE))).toEqual([]);
    expect(deps.warned.filter((line) => line.includes('.gitignore'))).toEqual([]);
  });

  it('only names the lines in a dry run, and writes nothing', async () => {
    const { deps } = make({ gitignore: BROKEN });
    await succeeded(deps, { dryRun: true });
    expect(deps.files.get(GITIGNORE)).toBe(BROKEN);
    expect(deps.warned).toEqual(['A real run adds these lines to .gitignore: "!/factory.yaml", "!/setup/".']);
  });

  it('leaves a file with one marker line as it is, says so, and starts', async () => {
    const text = '# factory:begin share list\n/*\n';
    const { deps } = make({ gitignore: text });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.files.get(GITIGNORE)).toBe(text);
    expect(deps.warned).toEqual([expect.stringMatching(/^\.gitignore is not repaired: .*Remove the marker lines from \.gitignore/)]);
  });

  it('warns after the repair when git still does not ignore a private path', async () => {
    const { deps } = make({ gitignore: BROKEN, ignored: [] });
    await succeeded(deps);
    expect(deps.files.get(GITIGNORE)).toBe(REPAIRED);
    expect(deps.warned.join('\n')).toContain('git does not ignore factory.local.yaml and .factory/');
  });
});

describe('start: the setup text', () => {
  const SETUP_FILE = `${HOME}/setup/coordinator.md`;
  const MARKER = '<!-- factory:begin safety v1 sha256=abc -->\n';

  /** A root whose setup block holds the first text, and whose setup file a person changed afterwards. */
  const changed = (setup: Setup = {}) => {
    const made = make(setup);
    made.deps.seed(CLAUDE_FILE, claudeFileText(sampleConfig(), { coordinator: 'First rules.', worker: null }));
    made.deps.seed(SETUP_FILE, 'Second rules.\n');
    return made;
  };

  it('puts an edited setup file in the block at the next start, asks nothing and prints one line', async () => {
    const made = changed();
    const before = made.deps.files.get(CLAUDE_FILE) ?? '';
    expect((await succeeded(made.deps)).json).toMatchObject({ started: true });
    const after = made.deps.files.get(CLAUDE_FILE) ?? '';
    expect(after).toContain('Second rules.');
    expect(after).not.toContain('First rules.');
    const block = before.indexOf('<!-- factory:begin setup v');
    expect(block).toBeGreaterThan(0);
    expect(after.slice(0, block)).toBe(before.slice(0, block));
    expect(made.deps.prompts).toEqual([]);
    expect(made.deps.warned).toContain('The block setup was rendered again from setup/coordinator.md.');
  });

  it('adds the setup block for a setup file that is new', async () => {
    const made = make();
    made.deps.seed(SETUP_FILE, 'First rules.\n');
    await succeeded(made.deps);
    expect(made.deps.files.get(CLAUDE_FILE)).toContain('<!-- factory:begin setup v');
    expect(made.deps.files.get(CLAUDE_FILE)).toContain('First rules.');
  });

  it('writes nothing and prints no line at the next start, when the text is the same', async () => {
    const made = changed();
    await succeeded(made.deps);
    made.deps.atomicWrites.length = 0;
    made.deps.warned.length = 0;
    await succeeded(made.deps);
    expect(made.deps.atomicWrites).not.toContain(CLAUDE_FILE);
    expect(made.deps.warned.join('\n')).not.toContain('setup');
  });

  it.each([['is absent', null], ['holds only white space', '\n  \n']])('adds no block for a setup file that %s', async (_name, text) => {
    const made = make();
    if (text !== null) made.deps.seed(SETUP_FILE, text);
    const before = made.deps.files.get(CLAUDE_FILE);
    expect((await succeeded(made.deps)).json).toMatchObject({ started: true });
    expect(made.deps.files.get(CLAUDE_FILE)).toBe(before);
  });

  it('says in a dry run what a real run would do, and writes nothing', async () => {
    const made = changed();
    const before = new Map(made.deps.files);
    const output = await succeeded(made.deps, { dryRun: true });
    expect(output.warnings).toContain('The block setup differs from setup/coordinator.md. A real run renders it again.');
    expect(made.deps.files).toEqual(before);
  });

  it('keeps a setup block that a person edited, and names the command that puts the text back', async () => {
    const made = changed();
    const edited = (made.deps.files.get(CLAUDE_FILE) ?? '').replace('First rules.', 'Edited by hand.');
    made.deps.seed(CLAUDE_FILE, edited);
    expect((await succeeded(made.deps)).json).toMatchObject({ started: true });
    expect(made.deps.files.get(CLAUDE_FILE)).toBe(edited);
    expect(made.deps.warned).toContain('The block setup differs from setup/coordinator.md, and factory kept it. ' +
      'Run "factory upgrade" to put the text of the file back. It keeps the old text in a backup file.');
  });

  it.each([[true], [false]])('stops for a line that starts a block, and changes no file, with dry run set to %s', async (dryRun) => {
    const made = changed();
    made.deps.seed(SETUP_FILE, MARKER);
    const before = new Map(made.deps.files);
    expect(await startFactory(made.deps, { dryRun })).toMatchObject({
      ok: false,
      error: {
        kind: 'failure',
        message: 'setup/coordinator.md holds a line that starts a managed block',
        hint: 'Correct setup/coordinator.md, then run "factory start" again.',
      },
    });
    expect(made.deps.files).toEqual(before);
    expect(made.tmux.calls).toEqual([]);
  });

  it('starts with a store of acceptances of an older version, and the store keeps its bytes', async () => {
    const store = '/state/factory/setup-acceptances.json';
    const text = '{"schema":1,"acceptances":[{"root":"/w/node","node":"demo","hash":"old"}]}\n';
    const made = changed();
    made.deps.seed(store, text);
    expect((await succeeded(made.deps)).json).toMatchObject({ started: true });
    expect(made.deps.files.get(CLAUDE_FILE)).toContain('Second rules.');
    expect(made.deps.files.get(store)).toBe(text);
  });

  it('warns about a worker text above the cap, and goes on', async () => {
    const made = make();
    made.deps.seed(`${HOME}/setup/roles/worker.md`, 'x'.repeat(9_000));
    expect((await succeeded(made.deps)).json).toMatchObject({ started: true });
    expect(made.deps.warned.join('\n')).toContain('and the cap is 9000 characters. Shorten setup/roles/worker.md');
  });

  describe('the worker file in the state repo', () => {
    const WORKER_SETUP_FILE = `${HOME}/setup/roles/worker.md`;
    const WORKER_FILE = `${STATE_DIR}/roles/worker.md`;

    /** A root whose blocks hold the first texts, and whose worker text changed afterwards. */
    const changedWorker = (setup: Setup = {}) => {
      const made = make({ stateRepo: {}, ...setup });
      const texts = { coordinator: 'First rules.', worker: 'First worker rules.' };
      made.deps.seedDir(`${STATE_DIR}/.git`);
      made.deps.seed(SETUP_FILE, 'First rules.\n');
      made.deps.seed(WORKER_FILE, workerFileText(sampleConfig(), texts));
      made.deps.seed(WORKER_SETUP_FILE, 'Second worker rules.\n');
      return made;
    };

    /** The git calls in the state repo, each one as the words after `-C <folder>`. */
    const stateGit = (deps: FakeDeps): string[] =>
      deps.calls
        .filter((call) => call.command === 'git' && call.args[1] === STATE_DIR)
        .map((call) => withoutStateWords(call.args).slice(2).join(' '));

    const writesOf = (calls: readonly string[]): string[] =>
      calls.filter((call) => call.startsWith('update-ref ') && call.includes('chore: render the state text'));

    it('commits the worker file that it renders, and no other file', async () => {
      const made = changedWorker();
      await succeeded(made.deps);
      expect(made.deps.files.get(WORKER_FILE)).toContain('Second worker rules.');
      expect(made.deps.files.get(CLAUDE_FILE)).toContain('<!-- factory:begin setup v');
      const writes = writesOf(stateGit(made.deps));
      expect(writes).toHaveLength(1);
      expect(made.deps.calls.filter(({ args, input, stateRepo }) => args.includes('update-index') &&
        stateRepo?.indexFile === undefined && input?.includes('roles/worker.md\0'))).toHaveLength(1);
    });

    it('makes no commit when only a file outside the state repo changes', async () => {
      const made = changed({ stateRepo: {} });
      made.deps.seed(`${STATE_DIR}/node.json`, `${JSON.stringify({ schema_version: 2, created_with: '0.7.0', blocks: { setup: 1 } })}\n`);
      await succeeded(made.deps);
      expect(made.deps.files.get(CLAUDE_FILE)).toContain('Second rules.');
      expect(writesOf(stateGit(made.deps))).toEqual([]);
    });

    it('renders and commits the worker file with an edit of the owner outside the block', async () => {
      const made = changedWorker({ stateRepo: { status: ' M roles/worker.md\0' } });
      made.deps.seed(WORKER_FILE, `${made.deps.files.get(WORKER_FILE) ?? ''}A note of the owner.\n`);
      await succeeded(made.deps);
      expect(made.deps.files.get(WORKER_FILE)).toContain('Second worker rules.');
      expect(made.deps.files.get(WORKER_FILE)).toMatch(/A note of the owner\.\n$/);
      expect(writesOf(stateGit(made.deps)).some((call) => call.startsWith('update-ref'))).toBe(true);
    });

    it('puts the coordinator file back when the worker file cannot be written', async () => {
      const made = changedWorker();
      const before = [made.deps.files.get(CLAUDE_FILE), made.deps.files.get(WORKER_FILE)];
      const result = await startFactory(withFailingWrites(made.deps, (path, attempt) => path === WORKER_FILE && attempt === 1));
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('disk full') } });
      expect([made.deps.files.get(CLAUDE_FILE), made.deps.files.get(WORKER_FILE)]).toEqual(before);
      expect(writesOf(stateGit(made.deps))).toEqual([]);
    });

    it('puts both files back and clears the staged worker file when the commit fails', async () => {
      const made = changedWorker({ stateRepo: { commitExit: 1 } });
      const before = [made.deps.files.get(CLAUDE_FILE), made.deps.files.get(WORKER_FILE)];
      const result = await startFactory(made.deps);
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('The files are as they were.') } });
      expect([made.deps.files.get(CLAUDE_FILE), made.deps.files.get(WORKER_FILE)]).toEqual(before);
      expect(stateGit(made.deps).filter((call) => call.startsWith('update-index '))).toHaveLength(3);
    });
  });
});

describe('start: a setup file with no text', () => {
  const NODE_JSON = `${STATE_DIR}/node.json`;
  const WORKER_FILE = `${STATE_DIR}/roles/worker.md`;
  const TEXTS = { coordinator: 'My rules.\n', worker: 'My worker rules.\n' };
  const ABOVE = 'Mine above.\r\n\n';
  const BELOW = '\n\nMine below, café.  \n\n# no line end';
  const RECORDS = { coordinator: 14, setup: 1, 'setup-worker': 1 };
  const CASES = [
    { name: 'setup', path: CLAUDE_FILE, shown: 'coordinator/CLAUDE.md', source: 'setup/coordinator.md', body: 'My rules.', fileText: claudeFileText },
    { name: 'setup-worker', path: WORKER_FILE, shown: '.factory/roles/worker.md', source: 'setup/roles/worker.md', body: 'My worker rules.', fileText: workerFileText },
  ] as const;

  const nodeText = (blocks: Readonly<Record<string, number>>): string =>
    `${JSON.stringify({ schema_version: 2, created_with: '0.7.0', blocks }, null, 2)}\n`;
  const recordsOf = (deps: FakeDeps): unknown => (JSON.parse(deps.files.get(NODE_JSON) ?? '{}') as { blocks?: unknown }).blocks;

  /** A home whose two files hold the setup blocks between texts of the person, and whose setup files hold the same texts. */
  const filled = (blocks: Readonly<Record<string, number>> = RECORDS) => {
    const made = make({ stateRepo: {} });
    made.deps.seed(NODE_JSON, nodeText(blocks));
    for (const { path, source, body, fileText } of CASES) {
      made.deps.seed(path, `${ABOVE}${fileText(sampleConfig(), TEXTS).trimEnd()}${BELOW}`);
      made.deps.seed(`${HOME}/${source}`, `${body}\n`);
    }
    return made;
  };
  const withoutBlock = ({ fileText }: (typeof CASES)[number]): string => `${ABOVE}${fileText(sampleConfig(), noSetupTexts).trimEnd()}${BELOW}`;
  const filesOf = (deps: FakeDeps) => CASES.map(({ path }) => deps.files.get(path));

  describe.each(CASES)('$source', (entry) => {
    const { name, path, shown, source } = entry;
    const removedLine = `Removed the block ${name} from ${shown}, because ${source} has no text.`;

    it.each([['deleted', null], ['empty', ''], ['white space only', ' \n\t\n']])(
      'that is %s removes the block and its record, and keeps each byte of the person', async (_case, text) => {
        const { deps } = filled();
        if (text === null) deps.files.delete(`${HOME}/${source}`);
        else deps.seed(`${HOME}/${source}`, text);
        const other = CASES.filter((some) => some !== entry).map((some) => deps.files.get(some.path));
        expect((await succeeded(deps)).json).toMatchObject({ started: true });
        expect(deps.files.get(path)).toBe(withoutBlock(entry));
        expect(recordsOf(deps)).toEqual(Object.fromEntries(Object.entries(RECORDS).filter(([key]) => key !== name)));
        expect(CASES.filter((some) => some !== entry).map((some) => deps.files.get(some.path))).toEqual(other);
        expect(deps.warned).toEqual([removedLine]);
      });

    it('writes nothing at the second start', async () => {
      const { deps } = filled();
      deps.files.delete(`${HOME}/${source}`);
      await succeeded(deps);
      const before = [...filesOf(deps), deps.files.get(NODE_JSON)];
      deps.atomicWrites.length = 0;
      deps.warned.length = 0;
      await succeeded(deps);
      expect(deps.atomicWrites.filter((file) => [CLAUDE_FILE, WORKER_FILE, NODE_JSON].includes(file))).toEqual([]);
      expect([...filesOf(deps), deps.files.get(NODE_JSON)]).toEqual(before);
      expect(deps.warned).toEqual([]);
    });

    it('only names the block in a dry run', async () => {
      const { deps } = filled();
      deps.files.delete(`${HOME}/${source}`);
      const before = new Map(deps.files);
      const output = await succeeded(deps, { dryRun: true });
      expect(output.warnings).toContain(`A real run removes the block ${name} from ${shown}, because ${source} has no text.`);
      expect(deps.files).toEqual(before);
    });

    it('gives the block and its record again when the text comes back', async () => {
      const { deps } = filled();
      deps.files.delete(`${HOME}/${source}`);
      await succeeded(deps);
      deps.seed(`${HOME}/${source}`, 'New rules.\n');
      await succeeded(deps);
      const after = deps.files.get(path) ?? '';
      expect(after.startsWith(withoutBlock(entry))).toBe(true);
      expect(after.slice(withoutBlock(entry).length)).toMatch(new RegExp(`^\\n\\n<!-- factory:begin ${name} v1 .*-->\\nNew rules\\.\\n\\n<!-- factory:end ${name} -->\\n$`));
      expect(recordsOf(deps)).toEqual(RECORDS);
      deps.files.delete(`${HOME}/${source}`);
      await succeeded(deps);
      expect(deps.files.get(path)).not.toContain('New rules.');
    });

    it('keeps an edited block with its bytes, and says so', async () => {
      const { deps } = filled();
      const edited = (deps.files.get(path) ?? '').replace(`\n${entry.body}\n`, `\n${entry.body}\nMy edit.\n`);
      deps.seed(path, edited);
      deps.files.delete(`${HOME}/${source}`);
      expect((await succeeded(deps)).json).toMatchObject({ started: true });
      expect(deps.files.get(path)).toBe(edited);
      expect(recordsOf(deps)).toEqual(RECORDS);
      expect(deps.warned).toEqual([
        `The block ${name} is still in ${shown}, but ${source} has no text. It stays, because it was edited. ` +
          `Delete the block ${name} from ${shown}, or put your text in ${source}.`,
      ]);
    });

    it.each([
      ['has no record', { coordinator: 14 }, 'v1', '.factory/node.json gives no record of it'],
      ['a newer version wrote', { ...RECORDS, [name]: 2 }, 'v2', 'a newer version of factory wrote it'],
    ])('keeps a block that %s', async (_case, blocks, version, reason) => {
      const { deps } = filled(blocks);
      deps.seed(path, (deps.files.get(path) ?? '').replace(`<!-- factory:begin ${name} v1 `, `<!-- factory:begin ${name} ${version} `));
      const before = filesOf(deps);
      deps.files.delete(`${HOME}/${source}`);
      await succeeded(deps);
      expect(filesOf(deps)).toEqual(before);
      expect(deps.warned.join(' ')).toContain(`It stays, because ${reason}.`);
    });

    it('keeps a block that the file holds two times, with its bytes and its record', async () => {
      const { deps } = filled();
      const text = deps.files.get(path) ?? '';
      const end = `<!-- factory:end ${name} -->`;
      const block = text.slice(text.indexOf(`<!-- factory:begin ${name} v1 `), text.indexOf(end) + end.length);
      const twice = text.replace(block, `${block}\n\n${block}`);
      expect(twice.split(end)).toHaveLength(3);
      deps.seed(path, twice);
      deps.files.delete(`${HOME}/${source}`);
      expect((await succeeded(deps)).json).toMatchObject({ started: true });
      expect(deps.files.get(path)).toBe(twice);
      expect(recordsOf(deps)).toEqual(RECORDS);
      expect(deps.warned.join(' ')).toContain(`The block ${name} is still in ${shown}, but ${source} has no text. It stays, because the file holds it twice.`);
    });

    it.each(['not UTF-8', 'a block marker', 'a failed read'] as const)('that gives no text for another reason (%s) removes nothing', async (fault) => {
      const { deps } = filled();
      const file = `${HOME}/${source}`;
      if (fault === 'not UTF-8') deps.invalidUtf8.add(file);
      if (fault === 'a block marker') deps.seed(file, '<!-- factory:begin safety v1 sha256=abc -->\n');
      const before = new Map(deps.files);
      const broken: FakeDeps = fault === 'a failed read'
        ? { ...deps, fs: { ...deps.fs, statInfo: async (of) => (of === file ? failure(`cannot stat ${of}: EACCES`) : deps.fs.statInfo(of)) } }
        : deps;
      expect(await startFactory(broken)).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringContaining(source) } });
      expect(deps.files).toEqual(before);
    });
  });

  it('records a block that it adds, so that a later start can remove it', async () => {
    const made = make({ stateRepo: {} });
    made.deps.seed(NODE_JSON, nodeText({ coordinator: 14 }));
    const before = made.deps.files.get(CLAUDE_FILE);
    made.deps.seed(`${HOME}/setup/coordinator.md`, 'New rules.\n');
    await succeeded(made.deps);
    expect(recordsOf(made.deps)).toEqual({ coordinator: 14, setup: 1 });
    made.deps.files.delete(`${HOME}/setup/coordinator.md`);
    await succeeded(made.deps);
    expect(recordsOf(made.deps)).toEqual({ coordinator: 14 });
    expect(made.deps.files.get(CLAUDE_FILE)).toBe(before);
  });

  it('adds and removes a coordinator block when the state repo takes no commit, and says that the record did not change', async () => {
    const made = make({ stateRepo: { status: 'UU node.json\0' } });
    made.deps.seed(NODE_JSON, nodeText({ coordinator: 14, setup: 1 }));
    const before = made.deps.files.get(CLAUDE_FILE);
    const state = made.deps.files.get(NODE_JSON);
    made.deps.seed(`${HOME}/setup/coordinator.md`, 'New rules.\n');
    await succeeded(made.deps);
    expect(made.deps.files.get(CLAUDE_FILE)).toContain('New rules.');
    made.deps.files.delete(`${HOME}/setup/coordinator.md`);
    await succeeded(made.deps);
    expect(made.deps.files.get(CLAUDE_FILE)).toBe(before);
    expect(made.deps.files.get(NODE_JSON)).toBe(state);
    expect(made.deps.warned.filter((line) => line.startsWith('.factory/node.json does not record'))).toHaveLength(1);
  });

  it('puts every file back when the node state can not be written', async () => {
    const { deps } = filled();
    deps.files.delete(`${HOME}/setup/coordinator.md`);
    const before = [...filesOf(deps), deps.files.get(NODE_JSON)];
    const result = await startFactory(withFailingWrites(deps, (file, attempt) => file === NODE_JSON && attempt === 1));
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('disk full') } });
    expect([...filesOf(deps), deps.files.get(NODE_JSON)]).toEqual(before);
  });
});

describe('start: the coordinator folder', () => {
  it.each([false, true])('exits 3 and starts no session when the folder is missing, with dry run set to %s', async (dryRun) => {
    const { deps, tmux } = make({ coordinatorFolder: false });
    const result = await startFactory(deps, { dryRun });
    expect(result).toMatchObject({ ok: false, error: { kind: 'not-ready', message: 'the folder coordinator is missing' } });
    expect(tmux.calls.filter((call) => call.args.includes('new-session'))).toEqual([]);
  });
});

describe('start: the managed blocks', () => {
  const OLD = 'Older text of the package.';
  const RENDERED_NOTICE = 'The managed block coordinator was rendered again, because the package or a setting changed the text.';

  const rendered = claudeFileText(sampleConfig());
  const roleBlock = rendered.slice(0, rendered.indexOf('<!-- factory:end coordinator -->') + '<!-- factory:end coordinator -->'.length);
  const version = Number(/factory:begin coordinator v(\d+)/.exec(roleBlock)?.[1]);
  /** The file with an intact coordinator block of this version that holds another text. */
  const withRole = (body: string, of = version, markerHash?: string): string => {
    const block = renderBlock({ name: 'coordinator', version: of, body }, markerHash);
    if (!block.ok) throw new Error(block.error.message);
    return rendered.replace(roleBlock, block.value);
  };
  const edited = withRole('My instructions.', version, sha256Hex(OLD));

  /** The result of a run that stops at the blocks: exit 1, one remedy line, and nothing started. */
  const stopOf = async (setup: Setup, options: Partial<StartOptions> = {}) => {
    const { deps, tmux } = make({ config: withProxy('stop'), fetch: answers, ...setup });
    const before = new Map(deps.files);
    const result = await startFactory(deps, options);
    if (result.ok) throw new Error('expected a stop');
    expect(result.error.kind).toBe('failure');
    expect(result.error.hint).not.toContain('\n');
    expect(deps.fetched).toEqual([]);
    expect(tmux.calls).toEqual([]);
    expect(deps.files).toEqual(before);
    return result.error;
  };

  it('goes on and writes nothing but the record when the blocks equal the text that the package renders', async () => {
    const { deps } = make({ coordinatorProgram: 'silent' });
    const output = await succeeded(deps);
    expect(output.json).toMatchObject({ started: true });
    expect(deps.files.get(CLAUDE_FILE)).toBe(rendered);
    expect(deps.atomicWrites.filter((path) => path !== layoutOf(HOME).recoveryRunFile)).toEqual([]);
    expect(deps.warned.join(' ')).not.toContain('block');
  });

  it('renders an out-of-date block again with a notice, and keeps the text of the owner around it', async () => {
    const { deps } = make({ claudeFile: `My own rules.\n\n${withRole(OLD)}\nMore of my rules.\n` });
    const output = await succeeded(deps);
    expect(output.json).toMatchObject({ started: true });
    expect(deps.files.get(CLAUDE_FILE)).toBe(`My own rules.\n\n${rendered}\nMore of my rules.\n`);
    expect(deps.warned).toContain(RENDERED_NOTICE);
  });

  it('writes nothing in a dry run, and reports that a real run renders the block again', async () => {
    const { deps } = make({ claudeFile: withRole(OLD) });
    const output = await succeeded(deps, { dryRun: true });
    expect(deps.files.get(CLAUDE_FILE)).toBe(withRole(OLD));
    expect(deps.atomicWrites).toEqual([]);
    expect(output.warnings).toContain('The managed block coordinator is out of date. A real run renders it again.');
  });

  it.each([
    ['an edited block', edited, 'The block coordinator was edited, so it stays. Run "factory upgrade" to check for updates.'],
    ['a missing block', rendered.replace(`${roleBlock}\n\n`, ''), 'The block coordinator is missing. Run "factory upgrade --overwrite coordinator" to add it.'],
    ['a block of an older version', withRole(OLD, version - 1), 'The block coordinator stays. Run "factory upgrade" to update it.'],
  ])('keeps %s as it is, names the command in a note, and goes on', async (_name, claudeFile, note) => {
    expect(claudeFile).not.toBe(rendered);
    for (const dryRun of [true, false]) {
      const { deps } = make({ claudeFile });
      const output = await succeeded(deps, { dryRun });
      expect(deps.files.get(CLAUDE_FILE)).toBe(claudeFile);
      expect(dryRun ? output.warnings : deps.warned).toContain(note);
    }
  });

  it('goes on when the file is not there, and adds no file', async () => {
    const { deps } = make({ claudeFile: false });
    expect((await succeeded(deps)).json).toMatchObject({ started: true });
    expect(deps.files.has(CLAUDE_FILE)).toBe(false);
  });

  it('exits 1 when the markers of the file do not parse, and names the file to fix', async () => {
    const error = await stopOf({ claudeFile: '<!-- factory:begin coordinator v2 sha256=zz -->\n' });
    expect(error.message).toContain('the block coordinator in coordinator/CLAUDE.md can not be read');
    expect(error.hint).toBe('Fix the marker lines in coordinator/CLAUDE.md, then run "factory doctor".');
  });

  it('stops with a failure, and starts nothing, when the new text can not be written', async () => {
    const { deps, tmux } = make({ claudeFile: withRole(OLD) });
    const result = await startFactory(withFailingWrites(deps, (path) => path === CLAUDE_FILE));
    expect(result.ok).toBe(false);
    expect(tmux.calls.some((call) => call.args[0] === 'new-session')).toBe(false);
  });

  it('writes through a link when the text differs, and the link stays', async () => {
    const { deps } = make({ claudeFile: withRole(OLD), links: { [CLAUDE_FILE]: '/outside/CLAUDE.md' } });
    await succeeded(deps);
    expect(await deps.fs.readTextLimited(CLAUDE_FILE, 1_000_000)).toEqual({ ok: true, value: rendered });
    expect(await deps.fs.lstat(CLAUDE_FILE)).toEqual({ ok: true, value: 'link' });
  });
});

describe('start: the children of a parent', () => {
  const child = (id: string): FactoryConfig => ({ ...sampleConfig(), core: { ...sampleConfig().core, node: { id, layer: 1 } } });
  const parent = (): FactoryConfig => {
    const base = sampleConfig();
    const children = ['down', 'up', 'silent'].map((id) => ({ id, address: `file:///w/${id}` }));
    return { ...base, core: { ...base.core, node: { ...base.core.node, layer: 2 }, children } };
  };
  const DOWN = 'The child down does not run. Start it with "factory start --home /w/down".';

  /** A parent with a child that does not run, one that runs and one with no config file. */
  const family = (setup: Setup = {}): { deps: FakeDeps; tmux: TmuxLog } => {
    const made = make({ config: parent(), ...setup, tmux: { sessions: { up: '/w/up' }, ...setup.tmux } });
    for (const id of ['down', 'up']) seedConfig(made.deps, `/w/${id}`, child(id));
    return made;
  };

  const orderOf = async (deps: FakeDeps) => {
    const events: string[] = [];
    const output = await succeeded({
      ...deps,
      note: (message) => { events.push(message); },
      runAttached: async (command, args, options) => {
        events.push('attach');
        return deps.runAttached(command, args, options);
      },
    });
    return { events, output };
  };

  it('names each child whose session does not run, with the command that starts it, before the attach', async () => {
    const { events, output } = await orderOf(family({ tty: true }).deps);
    expect(events).toEqual(['The coordinator started with a new conversation.', DOWN, 'attach']);
    expect(output.failed).toBe(false);
  });

  it('names them also when the session runs already', async () => {
    const { events } = await orderOf(family({ tty: true, tmux: { sessions: { up: '/w/up', demo: HOME } } }).deps);
    expect(events).toEqual([DOWN, 'attach']);
  });

  it('goes on, with the same result, when the check of a child does not end', async () => {
    const { deps } = family({ tty: true });
    const stuck: FakeDeps = {
      ...deps,
      // The time limit of the check passes at once.
      sleep: async (ms, signal) => (signal === undefined ? deps.sleep(ms) : undefined),
      fs: { ...deps.fs, statInfo: async (path) => (path.startsWith('/w/down/') ? new Promise<never>(() => {}) : deps.fs.statInfo(path)) },
    };
    const { events, output } = await orderOf(stuck);
    expect(events).toEqual(['The coordinator started with a new conversation.', 'attach']);
    expect(output.failed).toBe(false);
  });

  it('checks no child in a dry run', async () => {
    const { deps, tmux } = family();
    await succeeded(deps, { dryRun: true });
    expect(tmux.commands().filter((command) => command.startsWith('has-session'))).toEqual(['has-session -t =demo']);
    expect(deps.noted).toEqual([]);
  });
});
