import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { WorkerOptions } from '../../src/commands/worker.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { sha256Hex } from '../../src/blocks/managed.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { launchConfirm, maxFileBytes, maxSetupTextBytes, roleText, schemaIds, stopPoll, type HookEvent, type HookStartSource } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { withUsageMeter, meterTag } from '../helpers/usage-meter.js';
import { tokenmeterSyncRun } from '../helpers/tokenmeter-fake.js';
import { requireWorkerFolder } from '../../src/workers/folder.js';
import { writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { claudeFileText, olderClaudeFileText, noSetupTexts, workerFileText } from '../helpers/blocks.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import {
  createFakeDeps,
  exited,
  missingProgram,
  registerRoot,
  withFsWatch,
  type FakeDeps,
  type FetchHandler,
  type PromptHandler,
  type RunCall,
} from '../helpers/fake-deps.js';
import { CLAUDE_ENV, conversationFile, seedConversations } from '../helpers/conversation.js';
import { runWorker } from '../helpers/package-registry.js';
import { FAULTY_SETUP_MESSAGE, seedFaultySetup, seedSetupText } from '../helpers/role-delivery.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { expectShortOutput, plainText } from '../helpers/short-output.js';
import { psPanes } from '../helpers/ps-fake.js';
import { captureSink } from '../helpers/sink.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';
import { tmuxHandler, type PaneFixture, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { launchWordsOf } from '../helpers/worker-launch-words.js';
import { atWait, endsPane, startsSession, withProgram, type Program } from '../helpers/worker-program.js';

const HOME = '/w/node';
const CLONE = '/w/node/web';
const COPIES = '/w/node/work-copies';
const PROJECT_COPIES = '/w/node/work-copies/web';
const COPY = '/w/node/work-copies/web/alpha';
const SETTINGS_FILE = '/w/node/work-copies/web/alpha/.claude/settings.local.json';
const EXCLUDE = '/w/node/web/.git/info/exclude';
const ENTRY = '/.claude/settings.local.json';
const RECORD = '/w/node/.factory/workers/alpha/worker.json';
const INBOX = '/w/node/.factory/workers/alpha/inbox';
const BRANCH = 'worker/alpha';
const COORDINATOR_SETTINGS = '/w/node/coordinator/.claude/settings.local.json';
const OWN_SETTINGS = `${JSON.stringify(ownSettingsEntries, null, 2)}\n`;
const TEMPLATE = '# exclude patterns for git\n*.log\n';
const FIRST_NEW_PANE = '%3';
const PROXY_URL = 'http://127.0.0.1:8080/secret-path';

const FIXTURES = join(__dirname, '..', 'fixtures', 'machine', 'macos');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

/** One path of the last commit of the clone. A text makes it a file that the checkout puts into the new work copy. */
interface HeadEntry {
  readonly path: string;
  /** The git mode: 100644 for a file (the default) and 120000 for a link. */
  readonly mode?: string;
  readonly text?: string;
}

const LINK_MODE = '120000';
const hex = (index: number): string => index.toString(16).padStart(40, '0');

/** The tracked entries of the last commit below `.claude`, as the setup gives them. */
const headOf = (setup: Setup): readonly HeadEntry[] => [
  ...(setup.checkout === undefined ? [] : [{ path: '.claude/settings.local.json', text: setup.checkout }]),
  ...(setup.head ?? []),
];

/** The answer of `git ls-tree -z -l HEAD -- <path>`: the entry `.claude` itself, or the entries one level below `.claude/`. */
const listHead = (entries: readonly HeadEntry[], path: string): string => {
  const line = (entry: HeadEntry, shown: string): string => {
    const text = entry.text ?? '';
    return `${entry.mode ?? '100644'} blob ${hex(entries.indexOf(entry) + 1)} ${String(text.length).padStart(7)}\t${shown}\0`;
  };
  if (path === '.claude') {
    const own = entries.find((entry) => entry.path === '.claude');
    if (own !== undefined) return line(own, '.claude');
    return entries.some((entry) => entry.path.startsWith('.claude/')) ? `040000 tree ${hex(0)}       -\t.claude\0` : '';
  }
  return entries
    .filter((entry) => entry.path.startsWith('.claude/') && !entry.path.slice('.claude/'.length).includes('/'))
    .map((entry) => line(entry, entry.path))
    .join('');
};

type FactName = 'memory' | 'disk' | 'load' | 'cpus';

interface Setup {
  readonly tty?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly tmux?: TmuxFixture;
  readonly config?: FactoryConfig;
  readonly links?: Record<string, string>;
  /** Files (text) and folders (null) to put in the file system before the run. */
  readonly seed?: Readonly<Record<string, string | null>>;
  readonly prompt?: PromptHandler;
  readonly fetch?: FetchHandler;
  /** The programs on PATH. Default: tmux and claude. */
  readonly tools?: readonly string[];
  /** The paths that git tracks in the home, and the paths that it ignores. */
  readonly tracked?: readonly string[];
  readonly ignored?: readonly string[];
  /** The local branches that the clone has already. */
  readonly branches?: readonly string[];
  /** The exit code of `git worktree add`. Default: 0. */
  readonly worktreeExit?: number;
  /** The text of the file `.claude/settings.local.json` that the last commit of the clone tracks, and the checkout puts into the new work copy. */
  readonly checkout?: string;
  /** More paths that the last commit of the clone tracks at or below `.claude`. */
  readonly head?: readonly HeadEntry[];
  /** True: git can not read the last commit of the clone. */
  readonly headFails?: boolean;
  readonly claudeFile?: string | false;
  /** What a program of the machine check prints. A null text leaves the program out. */
  readonly machine?: Partial<Record<FactName, string | null>>;
  /** The path whose exclusive write fails. */
  readonly failWrite?: string;
  /** True: git says that the project folder is not the top of a work tree. */
  readonly notRepo?: boolean;
  /** After a TERM, a process still runs for this many checks, and then it ends. Default: 0. */
  readonly termEndsAfterChecks?: number;
  /** What the program of a new pane does while the launch waits. Default: nothing, the pane stays alive and writes nothing. */
  readonly program?: Program;
  /** The top folder of the git work tree of the working folder, as `git rev-parse --show-toplevel` prints it. Default: no work tree. */
  readonly tree?: string;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  /** What happened, in order: `git worktree-add`, `tmux <command>`, `warn` and each write of the file system. */
  readonly events: string[];
  readonly files: Map<string, string>;
  readonly dirs: Set<string>;
}

const WRITES = new Set(['writeText', 'writeTextAtomic', 'writeTextExclusive', 'rename', 'mkdir', 'remove', 'chmod']);

const machineAnswers = (given: Setup['machine'] = {}): Record<FactName, string | null> => ({
  memory: fixture('memory_pressure.txt'),
  disk: fixture('df.txt'),
  load: fixture('sysctl-loadavg.txt'),
  cpus: fixture('sysctl-ncpu.txt'),
  ...given,
});

/**
 * The fake of git: the home is a work tree that tracks and ignores what the setup says, the clone is a work tree with a
 * common git folder, and `worktree add` makes the folder of the work copy, as git does.
 */
const gitAnswer = (setup: Setup, made: () => FakeDeps) => (call: RunCall) => {
  const command = call.args.slice(2).join(' ');
  if (call.args[2] === 'worktree') {
    if ((setup.worktreeExit ?? 0) !== 0) return exited(setup.worktreeExit ?? 0, '', 'fatal: cannot make the work copy\n');
    const folder = call.args[call.args.length - 1] ?? '';
    made().seedDir(folder);
    for (const entry of headOf(setup)) {
      if (entry.text !== undefined && entry.mode !== LINK_MODE) made().seed(`${folder}/${entry.path}`, entry.text);
    }
    return exited(0, 'Preparing worktree\n');
  }
  if (call.args[2] === 'ls-tree') {
    if (setup.headFails === true) return exited(128, '', 'fatal: not a valid object name HEAD\n');
    return exited(0, listHead(headOf(setup), call.args[call.args.length - 1] ?? ''));
  }
  if (call.args[2] === 'cat-file') {
    const entries = headOf(setup);
    const entry = entries.find((candidate) => hex(entries.indexOf(candidate) + 1) === call.args[4]);
    return entry?.text === undefined ? exited(128, '', 'fatal: Not a valid object name\n') : exited(0, entry.text);
  }
  if (command.startsWith('rev-parse --verify --quiet refs/heads/')) {
    return (setup.branches ?? []).includes(command.slice('rev-parse --verify --quiet refs/heads/'.length)) ? exited(0, 'abc123\n') : exited(1);
  }
  if (command === 'rev-parse --show-toplevel') {
    return setup.tree === undefined ? exited(128, '', 'fatal: not a git repository\n') : exited(0, `${setup.tree}\n`);
  }
  if (command === 'rev-parse --git-common-dir') return exited(0, '.git\n');
  if (command === 'rev-parse --is-inside-work-tree --show-prefix') {
    return setup.notRepo === true && call.args[1] === CLONE ? exited(128, '', 'fatal: not a git repository\n') : exited(0, 'true\n\n');
  }
  if (command === 'ls-files -z') return exited(0, (setup.tracked ?? []).map((path) => `${path}\0`).join(''));
  if (call.args[2] === 'check-ignore') {
    const asked = call.args.slice(call.args.indexOf('--') + 1);
    return asked.every((path) => setup.ignored === undefined || setup.ignored.includes(path)) ? exited(0) : exited(1);
  }
  return exited(128, '', 'fatal: not a git repository\n');
};

const make = (setup: Setup = {}): Made => {
  const { handler, log } = tmuxHandler({ sessions: { demo: HOME }, ...setup.tmux });
  const events: string[] = [];
  let base: FakeDeps | undefined;
  const git = gitAnswer(setup, () => {
    if (base === undefined) throw new Error('the deps are not made yet');
    return base;
  });
  const answers = machineAnswers(setup.machine);
  const machine = (call: RunCall) => {
    const source: FactName | null =
      call.command === 'memory_pressure'
        ? 'memory'
        : call.command === 'df'
          ? 'disk'
          : call.command === 'sysctl'
            ? call.args.includes('vm.loadavg')
              ? 'load'
              : 'cpus'
            : null;
    const text = source === null ? null : answers[source];
    return text === null ? missingProgram(call.command) : exited(0, text);
  };
  const tty = setup.tty ?? false;
  base = createFakeDeps({
    cwd: '/w',
    os: 'darwin',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state', ...CLAUDE_ENV, ...setup.env },
    run: (call) => {
      if (call.command === 'git') {
        if (call.args[2] === 'worktree') events.push('git worktree-add');
        return git(call);
      }
      if (call.command === 'tmux') {
        events.push(`tmux ${call.args[0]}`);
        return handler(call);
      }
      if (call.command === 'ps') return psPanes()(call);
      events.push(`machine ${call.command}`);
      return machine(call);
    },
    stdinIsTTY: tty,
    stdoutIsTTY: tty,
    ...(setup.termEndsAfterChecks === undefined ? {} : { termEndsAfterChecks: setup.termEndsAfterChecks }),
    ...(setup.prompt === undefined
      ? {}
      : {
          prompt: (question: string) => {
            events.push('prompt');
            return setup.prompt?.(question) ?? failure('no answer');
          },
        }),
    ...(setup.fetch === undefined ? {} : { fetch: setup.fetch }),
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  for (const tool of setup.tools ?? ['tmux', 'claude']) base.seed(`/bin/${tool}`, '');
  const config = setup.config ?? sampleConfig();
  seedConfig(base, HOME, config);
  base.seed(layoutOf(HOME).workerMd, workerFileText(config, noSetupTexts));
  base.seedDir('/w/node/coordinator');
  if (setup.claudeFile !== false) base.seed('/w/node/coordinator/CLAUDE.md', setup.claudeFile ?? claudeFileText(config));
  base.seed(COORDINATOR_SETTINGS, OWN_SETTINGS);
  base.seedDir(CLONE);
  base.seedDir(`${CLONE}/.git`);
  base.seed(EXCLUDE, TEMPLATE);
  registerRoot(base, HOME, config.core.node.id);
  for (const [path, text] of Object.entries(setup.seed ?? {})) {
    if (text === null) base.seedDir(path);
    else base.seed(path, text);
  }
  const watched = withFsWatch(base, (method, path) => {
    if (WRITES.has(method)) events.push(`${method} ${path}`);
  });
  const failing = setup.failWrite;
  const deps: FakeDeps = {
    ...watched,
    fs:
      failing === undefined
        ? watched.fs
        : {
            ...watched.fs,
            writeTextExclusive: async (path, text, mode) =>
              path === failing ? failure(`cannot write ${path}: disk full`) : watched.fs.writeTextExclusive(path, text, mode),
          },
    warn: (message) => {
      events.push(`warn: ${message}`);
      base?.warn(message);
    },
  };
  return {
    deps: setup.program === undefined ? deps : withProgram(deps, log, setup.program),
    tmux: log,
    events,
    files: new Map(base.files),
    dirs: new Set(base.dirs),
  };
};

/** The warning for a block that is out of date: this command renders nothing, and start or reboot outside the session does. */
const OUT_OF_DATE_NOTE =
  'The managed block coordinator is out of date. A command that starts a worker does not render it again. ' +
  '"factory start" does, and so does "factory reboot" outside the session.';

const options = (change: Partial<WorkerOptions> = {}): WorkerOptions => ({
  home: HOME,
  words: ['new', 'alpha'],
  project: 'web',
  duration: undefined,
  ...change,
});

const run = (made: Made, change: Partial<WorkerOptions> = {}) => runWorker(made.deps, options(change));

const succeeded = async (made: Made, change: Partial<WorkerOptions> = {}) => {
  const result = await run(made, change);
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const failed = async (made: Made, change: Partial<WorkerOptions> = {}): Promise<CliError> => {
  const result = await run(made, change);
  if (result.ok) throw new Error('the command should have failed');
  return result.error;
};

/** The command made no change: no file, no folder, no git call that writes and no pane. */
const expectNothingChanged = (made: Made): void => {
  expect(new Map(made.deps.files)).toEqual(made.files);
  expect(new Set(made.deps.dirs)).toEqual(made.dirs);
  expect(made.events).not.toContain('git worktree-add');
  expect(made.events).not.toContain('tmux split-window');
};

const indexOf = (made: Made, fragment: string): number => made.events.findIndex((event) => event.includes(fragment));

const recordOf = (made: Made): Record<string, unknown> => JSON.parse(made.deps.files.get(RECORD) ?? 'null') as Record<string, unknown>;

const RESUME = '"factory worker resume alpha"';
const REMOVE_COPY = `git -C ${CLONE} worktree remove ${COPY}`;
const DELETE_BRANCH = `git -C ${CLONE} branch -D ${BRANCH}`;
const RECORD_DIR = '/w/node/.factory/workers/alpha';

/**
 * The remedy of a step that failed after the work copy, the branch and the record exist: nothing is undone, and the hint names the
 * command that frees the worker once its branch is pushed, and the steps that remove the worker by hand, in the order that works.
 */
const expectKeptCopyHint = (error: CliError): void => {
  const hint = error.hint ?? '';
  expect(hint).toContain('Nothing is undone: the work copy, the branch and the record of the worker stay.');
  expect(hint).toContain('After its branch is pushed, factory can remove it: run "factory dismiss alpha" to see the steps');
  expect(hint).toContain('to see the steps, then add --yes. To remove');
  expect(hint).toContain(`To remove the worker by hand, run "${REMOVE_COPY}" and then "${DELETE_BRANCH}". Then delete the folder ${RECORD_DIR}.`);
};

describe('worker new: the work, in order', () => {
  it('makes the work copy, the record, the exclude entry, the settings file and the pane, in this order', async () => {
    const made = make();
    await succeeded(made);
    const order = [
      indexOf(made, 'git worktree-add'),
      indexOf(made, `writeTextExclusive ${RECORD}`),
      indexOf(made, `writeTextExclusive ${EXCLUDE}.tmp-`),
      indexOf(made, `writeTextExclusive ${SETTINGS_FILE}.tmp-`),
      indexOf(made, 'tmux split-window'),
    ];
    expect(order.every((position) => position >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(indexOf(made, 'tmux set-option')).toBeGreaterThan(order[4] ?? 0);
  });

  it('writes the own entries and no permission rule for a new work copy', async () => {
    const made = make();
    await succeeded(made);
    expect(JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? '')).toEqual(ownSettingsEntries);
    expect(made.deps.warned.join('\n')).toContain(`This changes the settings of Claude Code in ${SETTINGS_FILE}`);
    expect(made.deps.prompts).toEqual([]);
  });

  it('makes the work copy of the listed clone on a new branch, in work-copies/<project>/<id>', async () => {
    const made = make();
    await succeeded(made);
    const git = made.deps.calls.filter((call) => call.command === 'git' && call.args[2] === 'worktree');
    expect(git.map((call) => call.args)).toEqual([['-C', CLONE, 'worktree', 'add', '-b', BRANCH, COPY]]);
  });

  it('writes the record of the worker, with its project, work copy and branch, and makes its inbox', async () => {
    const made = make();
    await succeeded(made);
    expect(recordOf(made)).toEqual({
      schema: 'factory.worker/v1',
      id: 'alpha',
      project: 'web',
      work_copy: COPY,
      branch: BRANCH,
      created_at: '2030-01-02T03:04:05.678Z',
    });
    expect(made.deps.dirs.has(INBOX)).toBe(true);
  });

  it('makes one pane in the workers window, in the work copy, marked with the id of the worker', async () => {
    const made = make();
    await succeeded(made);
    expect(made.tmux.panes().at(-1)).toMatchObject({
      id: FIRST_NEW_PANE,
      window: 'workers',
      cwd: COPY,
      options: { '@worker': 'alpha' },
    });
    const split = made.tmux.calls.find((call) => call.args[0] === 'split-window');
    expect(split?.args).toContain('FACTORY_SESSION=alpha');
    expect(split?.args).toContain(`FACTORY_INBOX=${INBOX}`);
  });

  it('writes the hook settings into the work copy and nowhere else in it', async () => {
    const made = make();
    await succeeded(made);
    expect(made.deps.files.get(SETTINGS_FILE)).toBe(OWN_SETTINGS);
    expect([...made.deps.files.keys()].filter((path) => path.startsWith(`${COPY}/`))).toEqual([SETTINGS_FILE]);
    expect(made.deps.files.get(COORDINATOR_SETTINGS)).toBe(OWN_SETTINGS);
  });

  it('shows the change to the settings file before it writes it', async () => {
    const made = make();
    await succeeded(made);
    expect(made.deps.warned.join('\n')).toContain(`This changes the settings of Claude Code in ${SETTINGS_FILE}`);
    expect(made.deps.prompts).toEqual([]);
  });

  it('makes two workers of one project: two records, two work copies and one exclude entry', async () => {
    const made = make();
    await succeeded(made);
    await succeeded(made, { words: ['new', 'beta'] });
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(made.deps.files.has('/w/node/.factory/workers/beta/worker.json')).toBe(true);
    expect(made.deps.dirs.has('/w/node/work-copies/web/beta')).toBe(true);
    expect((made.deps.files.get(EXCLUDE) ?? '').split('\n').filter((line) => line === ENTRY)).toHaveLength(1);
  });

  it('reports the work in its output and its JSON document', async () => {
    const made = make();
    const output = await succeeded(made);
    expect(plainText(output)).toBe(
      'Made the worker alpha in work-copies/web/alpha on the branch worker/alpha.\nIt runs in the pane %3 of the window workers.\n' +
        'If a folder question appears, the owner answers it once in the pane %3. Then run "factory worker watch --ready alpha". ' +
        `Run "claude" once in ${HOME} and answer yes there if you trust the folder.\n`,
    );
    expect(output.json).toEqual({
      schema: 'factory.worker-new/v1',
      id: 'alpha',
      project: 'web',
      workCopy: COPY,
      branch: BRANCH,
      pane: FIRST_NEW_PANE,
      proxy: null,
      assignment: null,
    });
    expect(output.failed).toBe(false);
  });
});

describe('worker new: a node on a layer of 2 or more holds workers', () => {
  const layerOf = (layer: number): FactoryConfig => {
    const config = sampleConfig();
    return { ...config, core: { ...config.core, node: { ...config.core.node, layer } } };
  };

  it.each([1, 2, 3])('makes a worker on a node on layer %i', async (layer) => {
    const made = make({ config: layerOf(layer) });
    await succeeded(made);
    expect(recordOf(made)).toMatchObject({ project: 'web', branch: BRANCH });
    expect(indexOf(made, 'tmux split-window')).toBeGreaterThanOrEqual(0);
  });
});

describe('worker new: the output is short', () => {
  it('names the home trust step and the watch command', async () => {
    const output = await succeeded(make());
    expect(plainText(output)).toContain(`Run "claude" once in ${HOME} and answer yes there if you trust the folder.`);
    expect(plainText(output)).toContain('Then run "factory worker watch --ready alpha".');
  });

  it('has a short first line and few lines, also with warnings', async () => {
    const made = make({ machine: { memory: 'System-wide memory free percentage: 5%\n', disk: null } });
    const output = await succeeded(made);
    expectShortOutput(plainText(output));
  });

  it('has the size of its output on this fixture in the token budget, row 4', async () => {
    const text = plainText(await succeeded(make()));
    const row = budgetRow(4);
    expect(row.command).toBe('`factory worker new`');
    expect(row.measured).toBe(tokensOf(text));
    expect(tokensOf(text)).toBeLessThanOrEqual(row.budget);
  });
});

describe('worker new --assignment: the source check and the copy', () => {
  const TASK = '# Task\n\nFix the build.\n';
  const TREE = '/w/tree';
  const ASSIGNMENT = `${INBOX}/assignment.md`;
  const SOURCE = `${TREE}/docs/task.md`;
  const WITH_SOURCE = { tree: TREE, seed: { [SOURCE]: TASK } } as const;

  it('copies a file of the git work tree of the working folder to the inbox, after the record and before the exclude entry and the launch', async () => {
    const made = make(WITH_SOURCE);
    await succeeded(made, { assignment: SOURCE });
    expect(made.deps.files.get(ASSIGNMENT)).toBe(TASK);
    const order = [
      indexOf(made, `writeTextExclusive ${RECORD}`),
      indexOf(made, `writeTextExclusive ${ASSIGNMENT}.tmp-`),
      indexOf(made, `writeTextExclusive ${EXCLUDE}.tmp-`),
      indexOf(made, 'tmux split-window'),
    ];
    expect(order.every((position) => position >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('reads a path that starts at the working folder', async () => {
    const made = make(WITH_SOURCE);
    await succeeded(made, { assignment: 'tree/docs/task.md' });
    expect(made.deps.files.get(ASSIGNMENT)).toBe(TASK);
  });

  it('copies a file of the orders folder of the factory folder', async () => {
    const orders = '/w/node/.factory/orders/task.md';
    const made = make({ seed: { [orders]: TASK } });
    await succeeded(made, { assignment: orders });
    expect(made.deps.files.get(ASSIGNMENT)).toBe(TASK);
  });

  it('names the copy in one more line of the output and in the JSON document, and makes no assignment file without the flag', async () => {
    const withFile = await succeeded(make(WITH_SOURCE), { assignment: SOURCE });
    expect(plainText(withFile)).toBe(
      'Made the worker alpha in work-copies/web/alpha on the branch worker/alpha.\n' +
        'It runs in the pane %3 of the window workers.\n' +
        'If a folder question appears, the owner answers it once in the pane %3. Then run "factory worker watch --ready alpha". ' +
        `Run "claude" once in ${HOME} and answer yes there if you trust the folder.\n` +
        'Copied the assignment to .factory/workers/alpha/inbox/assignment.md.\n',
    );
    expect(withFile.json).toMatchObject({ assignment: ASSIGNMENT });
    const without = make(WITH_SOURCE);
    const plain = await succeeded(without);
    expect(plain.json).toMatchObject({ assignment: null });
    expect(without.deps.files.has(ASSIGNMENT)).toBe(false);
  });

  it('the flag --assignment reaches the command through the command line', async () => {
    const made = make(WITH_SOURCE);
    const sink = captureSink();
    const code = await runCli(
      ['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes', '--assignment', SOURCE, '--json'],
      made.deps,
      sink,
    );
    expect(code).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({ assignment: ASSIGNMENT });
    expect(made.deps.files.get(ASSIGNMENT)).toBe(TASK);
  });

  it('refuses a file that does not exist before any write', async () => {
    const made = make({ tree: TREE });
    const error = await failed(made, { assignment: `${TREE}/none.md` });
    expect(exitCodeOf[error.kind], error.message).toBe(2);
    expectNothingChanged(made);
  });

  it('a copy that fails is exit 1, keeps the worker, does not launch it, and names the copy by hand and then worker resume', async () => {
    const made = make({ ...WITH_SOURCE, failWrite: `${ASSIGNMENT}.tmp-4242-0` });
    const error = await failed(made, { assignment: SOURCE });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('disk full');
    expect(error.hint).toContain(`Copy the assignment file by hand to ${ASSIGNMENT}.`);
    expect(error.hint).toContain(`To start the worker, run ${RESUME}.`);
    expect((error.hint ?? '').indexOf('Copy the assignment file by hand')).toBeLessThan((error.hint ?? '').indexOf(RESUME));
    expectKeptCopyHint(error);
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(made.deps.dirs.has(COPY)).toBe(true);
    expect(made.deps.files.has(ASSIGNMENT)).toBe(false);
    expect(indexOf(made, 'tmux split-window')).toBe(-1);
    expect(indexOf(made, `writeTextExclusive ${EXCLUDE}.tmp-`)).toBe(-1);
  });
});

describe('worker new: the root checks come first', () => {
  it('warns about a tracked private file, and goes on', async () => {
    const made = make({ tracked: ['factory.local.yaml'] });
    await succeeded(made);
    const warned = made.deps.warned.join(' ');
    expect(warned).toContain('factory.local.yaml');
    expect(warned).toContain('git rm --cached');
    expect(made.deps.files.has(RECORD)).toBe(true);
  });

  it('prints a root warning and goes on', async () => {
    const all = ['factory.local.yaml', '.factory/node.json', 'coordinator/CLAUDE.md', 'work-copies/probe', 'web/CLAUDE.md'];
    const made = make({ ignored: all.filter((path) => path !== 'coordinator/CLAUDE.md') });
    await succeeded(made);
    expect(made.deps.warned.join(' ')).toContain('coordinator/');
    expect(made.deps.files.has(RECORD)).toBe(true);
  });

  it('stops with exit 4 for a coordinator file with a broken marker line, before any change', async () => {
    const made = make({ claudeFile: '<!-- factory:begin coordinator broken -->\n' });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('the block coordinator in coordinator/CLAUDE.md can not be read');
    expect(error.hint).toBe('Fix the marker lines in coordinator/CLAUDE.md, then run "factory doctor".');
    expectNothingChanged(made);
  });

  it('does not render a block that is out of date, and warns that the next start renders it', async () => {
    const made = make({ claudeFile: olderClaudeFileText(sampleConfig()) });
    await succeeded(made);
    expect(made.deps.files.get('/w/node/coordinator/CLAUDE.md')).toBe(olderClaudeFileText(sampleConfig()));
    expect(made.deps.warned.join(' ')).not.toContain('rendered again, because');
    expect(made.deps.warned).toContain(OUT_OF_DATE_NOTE);
  });

  it('stops for a missing program before any change, and names the check command', async () => {
    const made = make({ tools: ['tmux'] });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('claude is not on PATH');
    expect(error.hint).toContain('factory doctor');
    expectNothingChanged(made);
  });
});

describe('worker new: the tmux session of the factory', () => {
  it('exits 3 and names factory start when no session of the node runs', async () => {
    const made = make({ tmux: { sessions: {} } });
    const error = await failed(made);
    expect(error.kind).toBe('not-ready');
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('demo');
    expect(error.hint).toContain('"factory start"');
    expectNothingChanged(made);
  });

  it('exits 4 for a session of that name that belongs to another factory folder', async () => {
    const made = make({ tmux: { sessions: { demo: '/w/other' } } });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('belongs to another factory folder');
    expectNothingChanged(made);
  });
});

describe('worker new: the command line', () => {
  const usage = async (change: Partial<WorkerOptions>): Promise<CliError> => {
    const made = make();
    const error = await failed(made, change);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(made.deps.calls).toEqual([]);
    return error;
  };

  it('needs a subcommand, and names the subcommands', async () => {
    const error = await usage({ words: [] });
    expect(error.message).toContain('needs a subcommand: new');
    expect(error.hint).toContain('factory worker --help');
  });

  it('refuses a subcommand that it does not know', async () => {
    expect((await usage({ words: ['fly'] })).message).toContain('unknown subcommand "fly"');
  });

  it.each([[[] as string[]], [['alpha', 'beta']]])('needs exactly one id: %j', async (args) => {
    expect((await usage({ words: ['new', ...args] })).message).toContain('takes one argument');
  });

  it('names both location flags when neither is given', async () => {
    const error = await usage({ project: undefined });
    expect(error.message).toContain('exactly one of --project and --in');
  });
});

const FOLDER = '/work/folder with spaces';
const FOLDER_SETTINGS = `${FOLDER}/.claude/settings.local.json`;
const FOLDER_FILES = { [`${FOLDER}/keep.txt`]: 'keep these bytes\n', [`${FOLDER}/.claude/CLAUDE.md`]: 'keep this text\n' };
const FOLDER_ARGS = ['worker', 'new', 'alpha', '--in', FOLDER, '--home', HOME] as const;

const inFolder = (setup: Setup = {}): Made => make({
  ...setup,
  env: { HOME: '/person', ...setup.env },
  seed: { ...FOLDER_FILES, ...setup.seed },
});

const folderFilesExceptSettings = (files: ReadonlyMap<string, string>) =>
  [...files].filter(([path]) => path.startsWith(`${FOLDER}/`) && path !== FOLDER_SETTINGS);

const runNewCli = async (made: Made, args: readonly string[] = FOLDER_ARGS) => {
  const sink = captureSink();
  const code = await runCli(args, made.deps, sink);
  return { code, text: sink.out.join(''), error: sink.errors.join('') };
};

describe('worker new --in', () => {
  it('starts in the folder, keeps its files, and makes no Git changes beside a copy worker', async () => {
    const made = inFolder();
    await succeeded(made, { words: ['new', 'beta'] });
    const before = { git: made.deps.calls.length, events: made.events.length, record: made.deps.files.get(RECORD.replace('/alpha/', '/beta/')) };
    const result = await runNewCli(made);
    expect(result.code, result.error).toBe(0);
    expect(recordOf(made)).toEqual({
      schema: schemaIds.workerRecord, id: 'alpha', folder: FOLDER, created_at: expect.any(String),
      settings_made: 'file', settings_sha256: sha256Hex(OWN_SETTINGS), settings_idle: false,
    });
    expect(made.deps.files.get(RECORD.replace('/alpha/', '/beta/'))).toBe(before.record);
    expect(made.deps.dirs.has(COPY)).toBe(false);
    expect(made.deps.dirs.has(INBOX)).toBe(true);
    expect(made.tmux.panes().at(-1)).toMatchObject({ cwd: FOLDER, options: { '@worker': 'alpha' } });
    expect(made.deps.files.get(FOLDER_SETTINGS)).toBe(OWN_SETTINGS);
    expect(folderFilesExceptSettings(made.deps.files)).toEqual(folderFilesExceptSettings(made.files));
    const gitCalls = made.deps.calls.slice(before.git).filter((call) => call.command === 'git');
    expect(gitCalls.map((call) => call.args[2]).filter((verb) => !['ls-files', 'check-ignore', 'rev-parse'].includes(verb ?? ''))).toEqual([]);
    expect(made.events.slice(before.events).some((event) => event.includes(EXCLUDE))).toBe(false);
    expect(result.text).toContain(`Settings file: ${FOLDER_SETTINGS}.`);
    expect(result.text).toContain(`Run "claude" once in ${FOLDER}`);
    expect(result.text).not.toContain('Replaced');
  });

  it('accepts an assignment and a second worker in the same folder', async () => {
    const source = '/work/task.md';
    const made = inFolder({ seed: { [source]: 'Do the task.\n' } });
    const first = await runNewCli(made, [...FOLDER_ARGS, '--assignment', source]);
    expect(first.code, first.error).toBe(0);
    expect(made.deps.files.get(`${INBOX}/assignment.md`)).toBe('Do the task.\n');
    expect(first.text).toContain('Copied the assignment');
    const second = await runNewCli(made, FOLDER_ARGS.map((word) => word === 'alpha' ? 'beta' : word));
    expect(second.code, second.error).toBe(0);
    expect(made.tmux.panes().filter((pane) => pane.cwd === FOLDER).map((pane) => pane.options['@worker'])).toEqual(['alpha', 'beta']);
    expect(second.text).not.toContain('Replaced');
  });

  it.each([
    ['both flags', [...FOLDER_ARGS, '--project', 'web']],
    ['no flag', ['worker', 'new', 'alpha', '--home', HOME]],
  ])('refuses %s before any write', async (_case, args) => {
    const made = inFolder();
    const result = await runNewCli(made, args);
    expect(result.code, result.error).toBe(2);
    expect(result.error).toContain('exactly one of --project and --in');
    expectNothingChanged(made);
  });

  it.each([
    { path: '/person/.claude', settings: '/person/.claude', moved: false },
    { path: '/work/claude-real', settings: '/person/.claude', moved: false },
    { path: '/work/moved', settings: '/work/moved', moved: true },
    { path: '/work/claude-real', settings: '/work/moved', moved: true },
  ])('refuses $path when the settings folder is $settings', async ({ path, settings, moved }) => {
    const made = inFolder({
      env: { CLAUDE_CONFIG_DIR: moved ? settings : undefined },
      seed: { [settings]: null, [`${path}/keep.txt`]: 'keep these bytes\n' },
      links: path === settings ? {} : { [settings]: path },
    });
    const result = await runNewCli(made, FOLDER_ARGS.map((word) => word === FOLDER ? path : word));
    expect(result.code, result.error).toBe(4);
    expect(result.error).toContain('it uses the settings folder of Claude Code');
    expectNothingChanged(made);
  });

  it.each([
    { path: 'relative-folder', reason: 'absolute path' },
    { path: '/work/folder-link', reason: 'a link leads to it' },
    { path: '/work/missing-folder', reason: 'is not a folder' },
    { path: `${HOME}/setup`, reason: 'a reserved part' },
  ])('refuses $path before any write', async ({ path, reason }) => {
    const made = inFolder({ links: { '/work/folder-link': FOLDER }, seed: { '/work/folder-link': null, [`${HOME}/setup`]: null } });
    const result = await runNewCli(made, FOLDER_ARGS.map((word) => word === FOLDER ? path : word));
    expect(result.code, result.error).toBe(path === '/work/missing-folder' ? 1 : 4);
    expect(result.error).toContain(reason);
    expectNothingChanged(made);
  });

  it.each([`${FOLDER}/`, `${FOLDER}//`])('records the folder with no slash at the end for %s', async (typed) => {
    const made = inFolder();
    const result = await runNewCli(made, FOLDER_ARGS.map((word) => word === FOLDER ? typed : word));
    expect(result.code, result.error).toBe(0);
    expect(recordOf(made)['folder']).toBe(FOLDER);
    expect(made.tmux.panes().at(-1)).toMatchObject({ cwd: FOLDER, options: { '@worker': 'alpha' } });
  });

  it.each([
    { path: '/work/folder-link/', code: 4, reason: 'a link leads to it' },
    { path: '/', code: 4, reason: 'it holds the settings folder of Claude Code' },
    { path: '//', code: 4, reason: 'absolute path' },
    { path: `${FOLDER}/./`, code: 4, reason: 'absolute path' },
    { path: 'relative-folder/', code: 4, reason: 'absolute path' },
  ])('still refuses $path with a slash at the end', async ({ path, code, reason }) => {
    const made = inFolder({ links: { '/work/folder-link': FOLDER }, seed: { '/work/folder-link': null } });
    const result = await runNewCli(made, FOLDER_ARGS.map((word) => word === FOLDER ? path : word));
    expect(result.code, result.error).toBe(code);
    expect(result.error).toContain(reason);
    expectNothingChanged(made);
  });

  it('refuses a settings file that is not JSON before any write', async () => {
    const made = inFolder({ seed: { [FOLDER_SETTINGS]: 'not JSON\n' } });
    const result = await runNewCli(made);
    expect(result.code, result.error).toBe(1);
    expect(result.error).toContain(FOLDER_SETTINGS);
    expect(result.error).toContain(`factory worker new alpha --in '${FOLDER}'`);
    expectNothingChanged(made);
  });

  it.each([true, false])('names the backup of the status line and the idle value %s in text and JSON', async (idle) => {
    const config = sampleConfig();
    const setup = { ...config, core: { ...config.core, session: { ...config.core.session, idle_compaction: !idle } } };
    const old = JSON.stringify({ statusLine: { type: 'command', command: 'my-line' }, idleCompaction: idle, model: 'opus' });
    const made = inFolder({ config: setup, seed: { [FOLDER_SETTINGS]: old } });
    const result = await runNewCli(made);
    expect(result.code, result.error).toBe(0);
    expect(recordOf(made)).toMatchObject({ settings_backup: expect.stringMatching(/claude-settings-worker-alpha\.json$/) });
    const backup = join(layoutOf(HOME).backupsDir, String(recordOf(made)['settings_backup']));
    expect(made.deps.files.get(backup)).toBe(old);
    expect(JSON.parse(made.deps.files.get(FOLDER_SETTINGS) ?? 'null')).toEqual({ ...ownSettingsEntries, idleCompaction: !idle, model: 'opus' });
    expect(result.text).toContain(`Replaced your value of statusLine and idleCompaction in ${FOLDER_SETTINGS}.`);
    expect(result.text).toContain(backup);
    const json = await runNewCli(inFolder({ config: setup, seed: { [FOLDER_SETTINGS]: old } }), [...FOLDER_ARGS, '--json']);
    expect(json.code, json.error).toBe(0);
    expect(JSON.parse(json.text)).toEqual({
      schema: schemaIds.workerNew, id: 'alpha', project: null, folder: FOLDER,
      pane: FIRST_NEW_PANE, proxy: null, assignment: null, settingsFile: FOLDER_SETTINGS, settingsBackup: backup,
    });
  });

  it('does not report an idle value change when that value stays the same', async () => {
    const made = inFolder({ seed: { [FOLDER_SETTINGS]: JSON.stringify({ statusLine: { command: 'my-line' }, idleCompaction: false }) } });
    const result = await runNewCli(made);
    expect(result.code, result.error).toBe(0);
    expect(result.text).toContain(`Replaced your value of statusLine in ${FOLDER_SETTINGS}.`);
    expect(result.text).not.toContain('idleCompaction');
  });

  it('refuses --in on another worker subcommand', async () => {
    const made = inFolder();
    const result = await runNewCli(made, ['worker', 'list', '--in', FOLDER, '--home', HOME]);
    expect(result.code, result.error).toBe(2);
    expect(result.error).toContain('--in belongs to new only');
    expectNothingChanged(made);
  });

  it('shows that --in needs an absolute path without links', async () => {
    const result = await runNewCli(inFolder(), ['worker', '--help']);
    expect(result.code, result.error).toBe(0);
    expect(result.text).toContain('--in FOLDER');
    expect(result.text).toContain('Use an absolute path with no links.');
  });
});

describe('worker new: the checks before any write', () => {
  it('exits 2 for a project that the config does not list, names the listed projects, and changes nothing', async () => {
    const made = make();
    const error = await failed(made, { project: 'nope' });
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('"nope" is not listed');
    expect(error.hint).toContain('web');
    expect(error.hint).toContain('factory worker new');
    expectNothingChanged(made);
  });

  it.each([['Alpha'], ['a b'], ['-a'], ['x'.repeat(41)]])('exits 2 for the id %j, which is not a slug', async (id) => {
    const made = make();
    const error = await failed(made, { words: ['new', id] });
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('is not a slug');
    expectNothingChanged(made);
  });

  it('exits 2 for the id of the node, and changes nothing', async () => {
    const made = make();
    const error = await failed(made, { words: ['new', 'demo'] });
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('the id of this node');
    expectNothingChanged(made);
  });

  it('exits 2 for the id of a child, names a remedy, and changes nothing', async () => {
    const config = sampleConfig();
    const made = make({
      config: {
        ...config,
        core: {
          ...config.core,
          node: { ...config.core.node, layer: 2 },
          children: [{ id: 'alpha', address: 'file:///w/alpha-factory' }],
        },
      },
    });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toBe('the id alpha is the id of a child of this node');
    expect(error.hint).toContain('factory worker new');
    expectNothingChanged(made);
  });

  it('exits 2 for an id that has a record, and changes nothing more', async () => {
    const made = make();
    await succeeded(made);
    const before = { files: new Map(made.deps.files), dirs: new Set(made.deps.dirs), splits: made.events.filter((e) => e === 'tmux split-window').length };
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('has a record already');
    expect(error.hint).toContain('factory worker new');
    expect(new Map(made.deps.files)).toEqual(before.files);
    expect(new Set(made.deps.dirs)).toEqual(before.dirs);
    expect(made.events.filter((e) => e === 'git worktree-add')).toHaveLength(1);
    expect(made.events.filter((e) => e === 'tmux split-window')).toHaveLength(before.splits);
  });

  it('exits 2 for an id whose work copy folder exists', async () => {
    const made = make({ seed: { [COPY]: null } });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('work-copies/web/alpha exists already');
    expectNothingChanged(made);
  });

  it('exits 2 for an id whose branch exists in the clone', async () => {
    const made = make({ branches: [BRANCH] });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(`the branch ${BRANCH} exists already in the project web`);
    expectNothingChanged(made);
  });

  it('exits 2 for an id whose record is not valid, and does not write over it', async () => {
    const made = make({ seed: { [RECORD]: '{"broken"' } });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('record that is not valid');
    expect(made.deps.files.get(RECORD)).toBe('{"broken"');
    expectNothingChanged(made);
  });

  it.each([
    ['work-copies is a link', { links: { [COPIES]: '/elsewhere' } }, 'work-copies is a link'],
    ['work-copies/web is a link', { seed: { [COPIES]: null }, links: { [PROJECT_COPIES]: '/elsewhere' } }, 'work-copies/web is a link'],
    ['work-copies is a file', { seed: { [COPIES]: 'text' } }, 'work-copies is not a folder'],
    ['work-copies/web is a file', { seed: { [PROJECT_COPIES]: 'text' } }, 'work-copies/web is not a folder'],
  ] as const)('exits 4 when %s, and changes nothing', async (_name, setup, message) => {
    const made = make(setup);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(message);
    expect(error.hint).toContain('factory');
    expectNothingChanged(made);
  });

  it('exits 4 for a project clone that is a link, and for a record folder that is a link', async () => {
    for (const links of [{ [CLONE]: '/elsewhere' }, { '/w/node/.factory/workers/alpha': '/elsewhere' }]) {
      const made = make({ links, seed: { '/w/node/.factory/workers': null } });
      const error = await failed(made);
      expect(exitCodeOf[error.kind]).toBe(4);
      expectNothingChanged(made);
    }
  });

  it('fails for a project folder that is not the top of a git work tree, before any change', async () => {
    const made = make({ notRepo: true });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('the clone of the project web');
    expect(error.message).toContain('is not a git work tree');
    expect(error.hint).toContain('factory worker new');
    expectNothingChanged(made);
  });
});

describe('worker new: the hook settings', () => {
  const configFor = (idle: boolean): FactoryConfig => {
    const base = sampleConfig();
    return { ...base, core: { ...base.core, session: { ...base.core.session, idle_compaction: idle } } };
  };

  it.each([false, true])('writes the config value %s over the other boolean of the checkout, and shows the old value', async (idle) => {
    const original = { model: 'opus', ...ownSettingsEntries, idleCompaction: !idle };
    const made = make({ config: configFor(idle), checkout: JSON.stringify(original) });
    await succeeded(made);
    expect(made.deps.warned).toContain(
      `This changes the settings of Claude Code in ${SETTINGS_FILE}:\n` +
      `  idleCompaction: set to ${idle} (session.idle_compaction in factory.yaml), and replace the value ${!idle}`,
    );
    expect(JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? 'null')).toEqual({ ...original, idleCompaction: idle });
  });

  it('rejects an idle value that is not a boolean before any work copy or settings write', async () => {
    const made = make();
    const shared = made.deps.files.get(`${HOME}/factory.yaml`) ?? '';
    made.deps.seed(`${HOME}/factory.yaml`, shared.replace('idle_compaction: false', 'idle_compaction: "false"'));
    const before = new Map(made.deps.files);
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('session.idle_compaction');
    expect(new Map(made.deps.files)).toEqual(before);
    expect(made.events).not.toContain('git worktree-add');
    expect(made.events).not.toContain('tmux split-window');
  });

  it.each([
    ['with no terminal window', {}],
    ['on a terminal window', { tty: true }],
    ['inside a factory session', { env: { FACTORY_SESSION: 'demo' } }],
    ['inside a factory session for a checkout with a settings file', { env: { FACTORY_SESSION: 'demo' }, checkout: '{"model":"opus"}\n' }],
  ])('writes only the settings file in the work copy, and asks nothing %s', async (_name, setup) => {
    const made = make(setup);
    await succeeded(made);
    expect([...made.deps.files.keys()].filter((path) => path.startsWith(`${COPY}/`))).toEqual([SETTINGS_FILE]);
    expect(JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? '')).toMatchObject(ownSettingsEntries);
    expect(made.deps.prompts).toEqual([]);
  });

  it('keeps the permission rules and the other keys of a settings file that the checkout gave', async () => {
    const permissions = { allow: ['Read'], deny: ['Bash(rm *)'], defaultMode: 'plan' };
    const made = make({ checkout: JSON.stringify({ permissions, disableAllHooks: true }) });
    await succeeded(made);
    expect(JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? '')).toEqual({ permissions, disableAllHooks: true, ...ownSettingsEntries });
  });

  it('keeps the bytes of a checkout file with another status line in the backups folder, and one line names the backup', async () => {
    const old = '{ "statusLine": { "type": "command", "command": "my-line" } }\n';
    const made = make({ checkout: old });
    await succeeded(made);
    const { backupsDir } = layoutOf(HOME);
    const backups = [...made.deps.files.keys()].filter((path) => path.startsWith(`${backupsDir}/`));
    expect(backups).toHaveLength(1);
    expect(made.deps.files.get(backups[0] ?? '')).toBe(old);
    expect(made.deps.warned.filter((line) => line.includes((backups[0] ?? '').slice(HOME.length + 1)))).toHaveLength(1);
  });

  it('writes nothing to the settings file when the checkout gave the own entries', async () => {
    const made = make({ checkout: OWN_SETTINGS });
    await succeeded(made);
    expect(made.deps.files.get(SETTINGS_FILE)).toBe(OWN_SETTINGS);
    expect(made.events.filter((event) => event.includes(`${SETTINGS_FILE}.tmp-`))).toEqual([]);
  });
});

describe('worker new: a tracked settings file that can not get the hooks stops the command before the work copy exists', () => {
  it.each([
    ['.claude that is a link', { path: '.claude', mode: LINK_MODE, text: '../elsewhere' }, 4, '.claude in the last commit'],
    ['.claude that is a file', { path: '.claude', text: 'not a folder\n' }, 1, 'is not a folder'],
    ['settings file that is a link', { path: '.claude/settings.local.json', mode: LINK_MODE, text: '../../elsewhere.json' }, 4, 'is a link'],
    ['settings file that is not JSON', { path: '.claude/settings.local.json', text: 'not json\n' }, 1, 'is not a JSON object'],
    ['settings file with a wrong hooks shape', { path: '.claude/settings.local.json', text: '{"hooks":{"Stop":"x"}}' }, 1, 'hooks.Stop that is not a list'],
  ])('stops for a tracked %s, and makes no work copy, record or branch', async (_name, entry, code, text) => {
    const made = make({ head: [entry] });
    const error = await failed(made);
    expect(exitCodeOf[error.kind], error.message).toBe(code);
    expect(error.message).toContain(text);
    expect(error.hint).toContain('Fix it in the repo of the project, and commit the change.');
    expect(error.hint).toContain('factory worker new');
    expectNothingChanged(made);
  });

  it('stops with exit 1 for a tracked settings file that is too large, and does not read it', async () => {
    const made = make({ head: [{ path: '.claude/settings.local.json', text: ' '.repeat(maxFileBytes + 1) }] });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`has more than ${maxFileBytes} bytes`);
    expect(made.deps.calls.filter((call) => call.command === 'git' && call.args[2] === 'cat-file')).toEqual([]);
    // No diff of the file maps here: a run that fails would print the large file.
    expect(made.events).not.toContain('git worktree-add');
    expect(made.deps.dirs.has(COPY)).toBe(false);
    expect(made.deps.files.has(RECORD)).toBe(false);
  });

  it('fails when git can not read the last commit of the clone, and makes no work copy', async () => {
    const made = make({ headFails: true });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('cannot read');
    expectNothingChanged(made);
  });

  it('goes on for another tracked settings file, and leaves it as it is', async () => {
    const text = '{"env":{"FACTORY_ANYTHING":"1"}}\n';
    const made = make({ head: [{ path: '.claude/settings.json', text }] });
    const output = await succeeded(made);
    expect(output.json).toMatchObject({ pane: FIRST_NEW_PANE });
    expect(made.deps.files.get(`${COPY}/.claude/settings.json`)).toBe(text);
  });
});

describe('worker new: the link stop of the exclude file', () => {
  it('stops with exit 4 for an exclude file that is a link', async () => {
    const made = make({ links: { [EXCLUDE]: '/elsewhere/exclude' }, seed: { '/elsewhere/exclude': TEMPLATE } });
    const sink = captureSink();
    expect(await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes'], made.deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain(`cannot use ${EXCLUDE}: it is a link`);
    expect(made.events).not.toContain('tmux split-window');
  });
});

describe('worker new: the assignment file', () => {
  const TREE = '/w/tree';
  const TASK_FILE = `${TREE}/drafts/task.md`;
  const TASK = '# Task\n\nFix the build.\n';

  /** A node with a task file in the work tree. */
  const taskMake = (task = TASK, path = TASK_FILE): Made =>
    make({ tree: TREE, seed: { [path]: task } });

  it.each([
    ['below a folder that starts with a dot', `${TREE}/.drafts/task.md`],
    ['outside the factory folder and the work tree', '/w/other/task.md'],
  ])('copies an assignment %s', async (_name, path) => {
    const made = taskMake(TASK, path);
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes', '--assignment', path], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(made.deps.files.get(`${INBOX}/assignment.md`)).toBe(TASK);
  });

  it('copies the text of an assignment that is a link', async () => {
    const made = taskMake();
    const fs: FakeDeps['fs'] = {
      ...made.deps.fs,
      lstat: async (path) => path === TASK_FILE ? ok('link') : made.deps.fs.lstat(path),
      realpath: async (path) => path === TASK_FILE ? ok('/w/other/task.md') : made.deps.fs.realpath(path),
    };
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes', '--assignment', TASK_FILE], { ...made.deps, fs }, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(made.deps.files.get(`${INBOX}/assignment.md`)).toBe(TASK);
  });

  it('takes an assignment with any text in it, and never shows the text', async () => {
    const made = taskMake(`${TASK}\n${FAKE_GITHUB_TOKEN}\n`);
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes', '--assignment', TASK_FILE], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(made.deps.files.get(`${INBOX}/assignment.md`)).toContain(FAKE_GITHUB_TOKEN);
    expect([...sink.out, ...sink.errors].join('')).not.toContain(FAKE_GITHUB_TOKEN);
  });
});

describe('worker new: the hook settings', () => {
  it.each([[[]], [['--yes']]])('writes the hooks and asks nothing with the flags %j', async (flags) => {
    const made = make();
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, ...flags], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(made.deps.files.get(SETTINGS_FILE)).toBe(OWN_SETTINGS);
    expect(made.deps.prompts).toEqual([]);
  });
});

describe('worker new: the role text of the new worker stops the command before the work copy exists', () => {
  it('stops with exit 1 for a setup file with a fault, and makes no work copy, record or branch', async () => {
    const made = make();
    seedFaultySetup(made.deps, HOME);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(FAULTY_SETUP_MESSAGE);
    expect(error.hint).toContain('"factory worker new alpha --project web"');
    expect(new Map(made.deps.files).has(RECORD)).toBe(false);
    expect(made.events).not.toContain('git worktree-add');
    expect(made.events).not.toContain('tmux split-window');
    expect(made.deps.dirs.has(COPY)).toBe(false);
  });

  it('stops with exit 1 for a text above the cap, names its size and the cap, and makes no work copy, record or branch', async () => {
    const made = make();
    seedSetupText(made.deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toMatch(/^the role text has \d+ characters, and the cap is 9000 characters$/);
    expect(made.deps.files.has(RECORD)).toBe(false);
    expect(made.events).not.toContain('git worktree-add');
    expect(made.deps.dirs.has(COPY)).toBe(false);
  });

  it.each([
    ['holds a block marker', '<!-- factory:begin worker v1 sha256=00 -->\n'],
    ['is above the bound of the setup text', 'x'.repeat(maxSetupTextBytes + 1)],
  ])('stops with exit 1 for a setup text that %s, and makes no work copy, record or branch', async (_fault, text) => {
    const made = make();
    seedSetupText(made.deps, HOME, text);
    expect(exitCodeOf[(await failed(made)).kind]).toBe(1);
    expect(made.events).not.toContain('git worktree-add');
    expect(made.events).not.toContain('tmux split-window');
    expect(made.deps.files.has(RECORD)).toBe(false);
    expect(made.deps.dirs.has(COPY)).toBe(false);
  });

  it('writes no settings file for a setup file with a fault', async () => {
    const made = make();
    seedFaultySetup(made.deps, HOME);
    await failed(made);
    expect(made.deps.files.has(SETTINGS_FILE)).toBe(false);
  });

  it('prints no text of the setup file', async () => {
    const made = make();
    seedFaultySetup(made.deps, HOME, 'SECRET-LINE');
    expect(JSON.stringify(await failed(made))).not.toContain('SECRET-LINE');
  });

  it('starts the worker for a setup text with no fault', async () => {
    const made = make();
    seedSetupText(made.deps, HOME, 'Write tests first.\n');
    await succeeded(made);
    expect(made.events).toContain('tmux split-window');
  });
});

describe('worker new: the exclude entry of the clone', () => {
  it('keeps every line of the exclude file and adds the entry once', async () => {
    const made = make();
    await succeeded(made);
    expect(made.deps.files.get(EXCLUDE)).toBe(`${TEMPLATE}${ENTRY}\n`);
  });

  it('writes nothing to the exclude file when it has the entry, also for a second worker', async () => {
    const made = make({ seed: { [EXCLUDE]: `${TEMPLATE}${ENTRY}\n` } });
    await succeeded(made);
    expect(made.events.filter((event) => event.includes(EXCLUDE))).toEqual([]);
    expect(made.deps.files.get(EXCLUDE)).toBe(`${TEMPLATE}${ENTRY}\n`);
  });

  it('writes the exclude file for the first worker of a clone only: the second worker finds the entry', async () => {
    const made = make();
    await succeeded(made);
    await succeeded(made, { words: ['new', 'beta'] });
    expect(made.events.filter((event) => event.startsWith(`writeTextExclusive ${EXCLUDE}.tmp-`))).toHaveLength(1);
  });

  it('stops with exit 4 and keeps the copy and the record for an exclude file that is a link, and the remedy names factory dismiss', async () => {
    const made = make({ links: { [EXCLUDE]: '/elsewhere/exclude' }, seed: { '/elsewhere/exclude': TEMPLATE } });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expectKeptCopyHint(error);
    expect(error.hint).toContain(`To start the worker, run ${RESUME}. That command does not make the exclude entry again.`);
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(made.deps.dirs.has(COPY)).toBe(true);
    expect(made.deps.files.has(SETTINGS_FILE)).toBe(false);
    expect(made.events).not.toContain('tmux split-window');
  });
});

describe('worker new: the machine warning', () => {
  it('prints nothing about the machine when every limit holds', async () => {
    const made = make();
    await succeeded(made);
    expect(made.deps.warned.filter((line) => line.startsWith('machine '))).toEqual([]);
  });

  it('warns for a failed limit, goes on, and warns before the pane starts', async () => {
    const made = make({ machine: { memory: 'System-wide memory free percentage: 5%\n' } });
    const output = await succeeded(made);
    expect(made.deps.warned).toContain('machine memory: 5% free, at least 20% needed');
    expect(output.failed).toBe(false);
    expect(indexOf(made, 'warn: machine memory')).toBeGreaterThanOrEqual(0);
    expect(indexOf(made, 'tmux split-window')).toBeGreaterThan(indexOf(made, 'warn: machine memory'));
    expect(made.deps.files.has(RECORD)).toBe(true);
  });

  it('warns for each fact that it can not read, and goes on', async () => {
    const made = make({ machine: { memory: null, disk: null, load: null, cpus: null } });
    await succeeded(made);
    const lines = made.deps.warned.filter((line) => line.startsWith('machine '));
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line.includes('unknown'))).toBe(true);
    expect(made.events).toContain('tmux split-window');
  });

  it('runs the programs of the facts and no program that reads the power', async () => {
    const made = make();
    await succeeded(made);
    expect(made.events).toContain('machine memory_pressure');
    expect(made.events).not.toContain('machine pmset');
  });

  it('checks the machine after the record and the exclude entry, and writes the settings file before the pane', async () => {
    const made = make({ machine: { memory: 'System-wide memory free percentage: 5%\n' } });
    await succeeded(made);
    const order = [
      indexOf(made, `writeTextExclusive ${RECORD}`),
      indexOf(made, `writeTextExclusive ${EXCLUDE}.tmp-`),
      indexOf(made, 'machine memory_pressure'),
      indexOf(made, 'warn: machine memory'),
      indexOf(made, `writeTextExclusive ${SETTINGS_FILE}.tmp-`),
      indexOf(made, 'tmux split-window'),
    ];
    expect(order.every((position) => position >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe('worker new: the machine limits', () => {
  it('reads the machine and warns for a failed limit, and starts the worker', async () => {
    const made = make({ machine: { memory: 'System-wide memory free percentage: 5%\n' } });
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes'], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(made.deps.warned.includes('machine memory: 5% free, at least 20% needed')).toBe(true);
    expect(made.events.includes('machine memory_pressure')).toBe(true);
    expect(made.events).toContain('tmux split-window');
  });
});

describe('worker new: the plan checks of a new worker', () => {
  it('refuses the id of the node and an id that has a record with exit 2', async () => {
    const made = make();
    const runNew = async (id: string): Promise<readonly [number, string]> => {
      const sink = captureSink();
      const code = await runCli(['worker', 'new', id, '--project', 'web', '--home', HOME, '--yes'], made.deps, sink);
      return [code, sink.errors.join('')];
    };
    expect(await runNew('demo')).toEqual([2, expect.stringContaining('the id of this node')]);
    expect((await runNew('alpha'))[0]).toBe(0);
    expect(await runNew('alpha')).toEqual([2, expect.stringContaining('has a record already')]);
    expect(made.events.filter((event) => event === 'git worktree-add')).toHaveLength(1);
  });
});

/** The sample config with a session proxy that stops the launch when it does not answer. */
const withSessionProxy = (config: FactoryConfig): FactoryConfig => ({
  ...config,
  core: {
    ...config.core,
    proxies: [{ id: 'local', base_url: PROXY_URL, health: '/health', on_fail: 'stop' }],
    session: { ...config.core.session, proxy: 'local' },
  },
});

describe('worker new: a proxy that does not answer', () => {
  it('stops for a named proxy that does not answer', async () => {
    const made = make({
      config: withSessionProxy(sampleConfig()), fetch: () => failure('no answer'),
    });
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--project', 'web', '--home', HOME, '--yes'], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(1);
    expect(sink.errors.join('').includes('does not answer')).toBe(true);
    expect(made.deps.fetched).toHaveLength(1);
    const split = made.tmux.calls.find((call) => call.args[0] === 'split-window')?.args ?? [];
    expect(split.some((arg) => arg.includes(`ANTHROPIC_BASE_URL=${PROXY_URL}`))).toBe(false);
  });
});

describe('worker new --in: a folder that holds the settings folder of Claude Code', () => {
  const PROJECTS = '/work/projects';
  const APART = '/work/apart';
  const newIn = async (setup: Setup) => {
    const made = inFolder({ ...setup, seed: { [`${PROJECTS}/keep.txt`]: 'keep these bytes\n', ...setup.seed } });
    return { made, result: await runNewCli(made, FOLDER_ARGS.map((word) => word === FOLDER ? PROJECTS : word)) };
  };
  /** A settings folder at or behind a path below `base`. */
  const settingsAt: readonly (readonly [string, (base: string) => Setup])[] = [
    ['the default settings folder', (base) => ({ env: { HOME: `${base}/person` }, seed: { [`${base}/person/.claude`]: null } })],
    ['a moved settings folder', (base) => ({ env: { CLAUDE_CONFIG_DIR: `${base}/moved` }, seed: { [`${base}/moved`]: null } })],
    ['the target of a linked default settings folder', (base) => ({
      links: { '/person/.claude': `${base}/real` }, seed: { '/person/.claude': null, [`${base}/real`]: null },
    })],
    ['the target of a linked moved settings folder', (base) => ({
      env: { CLAUDE_CONFIG_DIR: '/moved' }, links: { '/moved': `${base}/real` }, seed: { '/moved': null, [`${base}/real`]: null },
    })],
  ];

  it.each(settingsAt)('accepts a folder that is apart from %s', async (_name, setupAt) => {
    const { result } = await newIn(setupAt(APART));
    expect(result.code, result.error).toBe(0);
  });

  it.each(settingsAt)('refuses a folder that holds %s before any write', async (_name, setupAt) => {
    const { made, result } = await newIn(setupAt(PROJECTS));
    expect(result.code, result.error).toBe(4);
    expect(result.error).toContain('it holds the settings folder of Claude Code');
    expect(result.error).toContain('factory worker new alpha --in');
    expectNothingChanged(made);
  });
});

describe('the folder check: a refusal for a settings folder says the command to run again one time', () => {
  const AGAIN = 'worker resume alpha';
  const RERUN = `Then run "factory ${AGAIN}" again.`;
  const APART = '/work/own';
  interface Refusal {
    readonly name: string;
    readonly env: Readonly<Record<string, string>>;
    readonly folder?: string;
    readonly unresolved?: string;
    readonly remedy: string;
  }

  it.each<Refusal>([
    { name: 'HOME is not absolute', env: { HOME: 'person' }, remedy: 'Set HOME to an absolute path.' },
    {
      name: 'CLAUDE_CONFIG_DIR is not absolute', env: { HOME: '/person', CLAUDE_CONFIG_DIR: 'moved' },
      remedy: 'Set CLAUDE_CONFIG_DIR to an absolute path.',
    },
    {
      name: 'the folder holds a settings folder', env: { HOME: '/work/person' }, folder: '/work',
      remedy: 'Use a folder that keeps its settings separate from the settings of Claude Code.',
    },
    { name: 'a settings folder cannot be resolved', env: { HOME: '/person' }, unresolved: '/person/.claude', remedy: 'Restore /person/.claude.' },
    {
      name: 'the moved settings folder cannot be resolved', env: { HOME: '/person', CLAUDE_CONFIG_DIR: '/moved' }, unresolved: '/moved',
      remedy: 'Check CLAUDE_CONFIG_DIR.',
    },
  ])('when $name', async ({ env, folder = APART, unresolved, remedy }) => {
    const base = createFakeDeps({ env });
    base.seedDir(folder);
    base.seedDir('/person/.claude');
    base.seedDir('/moved');
    const realpath = async (path: string) => (path === unresolved ? failure(`cannot resolve ${path}`) : base.fs.realpath(path));
    const result = await requireWorkerFolder({ ...base, fs: { ...base.fs, realpath } }, HOME, { id: 'alpha', folder }, AGAIN);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety', hint: `${remedy} ${RERUN}` } });
  });

  it('names the two ways out and then the command one time for a reboot', async () => {
    const deps = createFakeDeps({ env: { HOME: 'person' } });
    const result = await requireWorkerFolder(deps, HOME, { id: 'alpha', folder: APART }, 'reboot');
    expect(result).toMatchObject({ ok: false, error: {
      hint: 'Set HOME to an absolute path. Or run "factory dismiss alpha". Then run "factory reboot" again.',
    } });
  });
});

describe('worker new --in: a folder name that holds a hash sign', () => {
  const argsFor = (folder: string): string[] => FOLDER_ARGS.map((word) => (word === FOLDER ? folder : word));
  const ODD = '/work/a##[b';
  const hold = (folder: string): Made => inFolder({ seed: { [`${folder}/keep.txt`]: 'keep these bytes\n' } });
  const oddRecord = async (): Promise<Made> => {
    const made = hold(ODD);
    expect((await writeWorkerRecord(made.deps, HOME, { id: 'alpha', folder: ODD })).ok).toBe(true);
    return made;
  };

  it.each(['/work/C#Stuff', '/work/#S', '/work/#(x)', '/work/a#', '/work/a##b', '/work/a#[b', '/work/x;'])(
    'starts the pane in exactly the folder %s', async (folder) => {
      const made = hold(folder);
      const result = await runNewCli(made, argsFor(folder));
      expect(result.code, result.error).toBe(0);
      expect(made.tmux.panes().at(-1)).toMatchObject({ cwd: folder, options: { '@worker': 'alpha' } });
    },
  );

  it('refuses a folder with two hash signs before [ before any write', async () => {
    const made = hold(ODD);
    const before = { files: new Map(made.deps.files), dirs: new Set(made.deps.dirs) };
    const result = await runNewCli(made, argsFor(ODD));
    expect(result.code, result.error).toBe(4);
    expect(result.error).toContain(`cannot use the folder ${ODD} of the worker alpha: the session would start in another folder`);
    expect(result.error).toContain('factory worker new alpha --in');
    expect(new Map(made.deps.files)).toEqual(before.files);
    expect(new Set(made.deps.dirs)).toEqual(before.dirs);
    expect(made.events).not.toContain('tmux split-window');
  });

  it('refuses the resume of a record with such a folder, and starts no pane', async () => {
    const made = await oddRecord();
    const result = await runNewCli(made, ['worker', 'resume', 'alpha', '--home', HOME]);
    expect(result.code, result.error).toBe(4);
    expect(result.error).toContain('the session would start in another folder');
    expect(made.events).not.toContain('tmux split-window');
  });

  it('stops a worker of such a folder', async () => {
    const made = await oddRecord();
    const result = await runNewCli(made, ['worker', 'stop', 'alpha', '--home', HOME]);
    expect(result.code, result.error).toBe(0);
  });

  it('dismisses a worker of such a folder and leaves the folder as it is', async () => {
    const made = await oddRecord();
    const before = [...made.deps.files].filter(([path]) => path.startsWith(`${ODD}/`));
    const result = await runNewCli(made, ['dismiss', 'alpha', '--yes', '--home', HOME]);
    expect(result.code, result.error).toBe(0);
    expect(made.deps.files.has(RECORD)).toBe(false);
    expect([...made.deps.files].filter(([path]) => path.startsWith(`${ODD}/`))).toEqual(before);
  });
});

describe('worker new --in: a failure after the record exists', () => {
  const config = sampleConfig();
  const badModel = { ...config, core: { ...config.core, session: { ...config.core.session, model: 'not valid' } } };

  it.each([
    { fault: 'inbox', setup: { seed: { [INBOX]: 'in the way\n' } }, message: `cannot write in ${INBOX}`, pane: false },
    { fault: 'assignment', setup: { seed: { '/work/task.md': 'Do the task.' }, failWrite: `${INBOX}/assignment.md.tmp-4242-0` }, message: 'disk full', pane: false },
    { fault: 'launch arguments', setup: { config: badModel }, message: 'a model name with a space', pane: false },
    { fault: 'settings write', setup: { failWrite: `${FOLDER_SETTINGS}.tmp-4242-0` }, message: 'disk full', pane: false },
    { fault: 'proxy', setup: { config: withSessionProxy(sampleConfig()), fetch: () => failure('no answer') }, message: 'does not answer', pane: false },
    { fault: 'split', setup: { tmux: { failing: 'split-window' } }, message: 'split-window failed', pane: true },
    { fault: 'mark', setup: { tmux: { failing: 'set-option' } }, message: `the pane ${FIRST_NEW_PANE} was closed`, pane: true },
    { fault: 'pane gone before its mark', setup: { tmux: { newPanesGoneAtOnce: true } }, message: 'is gone after the start', pane: true },
    { fault: 'pane ended', setup: { tmux: { newPanesEndAtOnce: true } }, message: 'ended after the start', pane: true },
    { fault: 'pane gone during the check', setup: { program: atWait(1, endsPane) }, message: 'is gone after the start', pane: true },
  ] satisfies readonly { fault: string; setup: Setup; message: string; pane: boolean }[])(
    'keeps the folder and gives a command instead of manual removal on $fault failure', async ({ fault, setup, message, pane }) => {
      const made = inFolder(setup);
      const args = fault === 'assignment' ? [...FOLDER_ARGS, '--assignment', '/work/task.md'] : FOLDER_ARGS;
      const result = await runNewCli(made, args);
      expect(result.code, result.error).toBe(1);
      expect(result.error).toContain(message);
      expect(result.error).toContain(`The record of the worker alpha and its folder ${FOLDER} stay.`);
      expect(result.error).toContain('factory dismiss alpha');
      expect(result.error).not.toMatch(/worktree remove|branch -D|delete the (?:file|folder)/i);
      expect(made.deps.files.has(RECORD)).toBe(true);
      expect(made.events.includes('tmux split-window')).toBe(pane);
      expect(made.tmux.panes().some((entry) => entry.cwd === FOLDER && !entry.dead)).toBe(false);
      expect(folderFilesExceptSettings(made.deps.files)).toEqual(folderFilesExceptSettings(made.files));
    },
  );

  it.each([
    { fault: 'folder', change: (deps: FakeDeps) => deps.seed(FOLDER, 'not a folder anymore'), message: `the folder ${FOLDER} of the worker alpha is not a folder` },
    { fault: 'role text', change: (deps: FakeDeps) => seedFaultySetup(deps, HOME), message: FAULTY_SETUP_MESSAGE },
  ])('does not start when the $fault becomes unusable at the record write', async ({ change, message }) => {
    const made = inFolder();
    const deps = withFsWatch(made.deps, (method, path) => {
      if (method === 'writeTextExclusive' && path === RECORD) change(made.deps);
    });
    const result = await runNewCli({ ...made, deps });
    expect(result.code, result.error).toBe(1);
    expect(result.error).toContain(message);
    expect(result.error).toContain('factory dismiss alpha');
    expect(result.error).not.toMatch(/worktree remove|branch -D|delete the (?:file|folder)/i);
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(made.deps.files.has(FOLDER_SETTINGS)).toBe(false);
    expect(made.events).not.toContain('tmux split-window');
  });
});

describe('worker new: a failure after the work copy exists', () => {
  it('keeps the copy and the record when the pane does not start, and names the steps that remove the worker by hand', async () => {
    const made = make({ tmux: { failing: 'split-window' } });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expectKeptCopyHint(error);
    expect(error.hint).not.toContain('does not make the exclude entry');
    expect(made.deps.dirs.has(COPY)).toBe(true);
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(made.deps.files.get(SETTINGS_FILE)).toBe(OWN_SETTINGS);
    expect(made.deps.files.get(EXCLUDE)).toBe(`${TEMPLATE}${ENTRY}\n`);
  });

  it('fails when the new pane ends after the start, and names the steps that remove the worker by hand', async () => {
    const made = make({ program: atWait(1, endsPane) });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha is gone`);
    expectKeptCopyHint(error);
    expect(error.hint).toContain(RESUME);
    expect(made.deps.dirs.has(COPY)).toBe(true);
    expect(made.deps.files.has(RECORD)).toBe(true);
  });

  it('fails when the program of the new pane ended at once and tmux keeps the pane', async () => {
    const made = make({ tmux: { newPanesEndAtOnce: true } });
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha ended`);
    expectKeptCopyHint(error);
  });

  it('checks the new pane once, after one wait, and then reports the worker', async () => {
    const made = make();
    const output = await succeeded(made);
    expect(plainText(output)).toContain(`It runs in the pane ${FIRST_NEW_PANE}`);
    expect(made.deps.sleeps.filter((ms) => ms === launchConfirm.intervalMs)).toEqual([launchConfirm.intervalMs]);
  });

  it('undoes nothing: it runs no remove call and no git call besides the first one', async () => {
    const made = make({ tmux: { failing: 'split-window' } });
    await failed(made);
    expect(made.events.filter((event) => event.startsWith('remove ') && !event.endsWith('.lock'))).toEqual([]);
    expect(made.deps.calls.filter((call) => call.command === 'git' && call.args[2] === 'worktree')).toHaveLength(1);
  });

  it('names the resume command and the steps that remove the worker by hand when the proxy does not answer', async () => {
    const config = sampleConfig();
    const made = make({
      config: {
        ...config,
        core: {
          ...config.core,
          proxies: [{ id: 'local', base_url: PROXY_URL, health: '/health', on_fail: 'stop' }],
          session: { ...config.core.session, proxy: 'local' },
        },
      },
      fetch: () => failure('no answer'),
    });
    const error = await failed(made);
    expect(error.message).toContain('does not answer');
    expect(error.hint).toContain(RESUME);
    expectKeptCopyHint(error);
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(JSON.stringify(error)).not.toContain('secret-path');
  });

  it('puts a path with a brace and a comma in quotes in the steps that remove the worker by hand', async () => {
    const config = sampleConfig();
    const made = make({ tmux: { failing: 'split-window' }, config: { ...config, recipe: { ...config.recipe, projects: [{ ...config.recipe.projects[0]!, path: 'we{b,c}' }] } } });
    made.deps.seedDir('/w/node/we{b,c}');
    made.deps.seedDir('/w/node/we{b,c}/.git');
    const error = await failed(made);
    expect(error.hint).toContain("git -C '/w/node/we{b,c}' worktree remove");
  });

  it('fails before it writes anything when git can not make the work copy, and says what git can keep and how to remove it', async () => {
    const made = make({ worktreeExit: 128 });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('cannot make the work copy');
    expect(error.hint).toContain(`Git can keep the branch ${BRANCH} and the folder ${COPY} after a failure.`);
    expect(error.hint).toContain(`"${REMOVE_COPY}"`);
    expect(error.hint).toContain(`"${DELETE_BRANCH}"`);
    expect(error.hint).toContain('"factory worker new alpha --project web" again');
    expectNothingChanged({ ...made, events: made.events.filter((event) => event !== 'git worktree-add') });
  });

  it('names the git commands that remove the copy and the branch when the record can not be written', async () => {
    const made = make({ failWrite: RECORD });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.hint).toContain(`The work copy ${COPY} and the branch ${BRANCH} stay, and the worker has no record.`);
    expect(error.hint).toContain(`"${REMOVE_COPY}"`);
    expect(error.hint).toContain(`"${DELETE_BRANCH}"`);
    expect(error.hint).toContain('"factory worker new alpha --project web" again');
    expect(error.hint).not.toContain('dismiss');
    expect(made.deps.files.has(RECORD)).toBe(false);
    expect(made.events).not.toContain('tmux split-window');
  });

  it('says that the record stays when only the inbox folder can not be made, and names the steps that remove the worker by hand', async () => {
    const made = make({ seed: { [INBOX]: 'in the way\n' } });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain(`cannot write in ${INBOX}`);
    expectKeptCopyHint(error);
    expect(error.hint).not.toContain('has no record');
    expect(error.hint).not.toContain('does not make the exclude entry');
    expect(made.deps.files.has(RECORD)).toBe(true);
    expect(made.events).not.toContain('tmux split-window');
  });
});

const ALPHA_PANE = '%3';
const ALPHA_PID = 4777;
/** The id of a pane that a resume makes while the fixture holds the pane %3: the three panes that start with the session take %4 to %6. */
const NEW_PANE = '%7';
/** The coordinator pane of the session in that fixture. */
const COORDINATOR_PANE = '%4';
const ALPHA_SESSION = 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const NEW_SESSION = 'd6c4f5a7-4e5f-4081-9c23-4567890abcde';
const BETA_SESSION = 'b4a2d3e5-2c3d-4e6f-9a01-23456789abcd';
const COORDINATOR_SESSION = '0b6c1f9e-2d3a-4b5c-8d7e-9f0a1b2c3d4e';
const SEEN_AT = '2030-01-02T03:04:05.678Z';

/** The pane of alpha: the launch of alpha made it, so its start command is the launch words. */
const alphaPane = (change: Partial<PaneFixture> = {}): PaneFixture => ({
  id: ALPHA_PANE,
  session: 'demo',
  options: { '@worker': 'alpha' },
  pid: ALPHA_PID,
  command: launchWordsOf(HOME, 'alpha'),
  ...change,
});

/** One last-seen line in the heartbeat folder. */
interface SeedLine {
  readonly session: string;
  /** The last hook event. Null: the line holds only a context percent. Default: Stop. */
  readonly event?: HookEvent | null;
  /** The source of a session start. Default: the line has none. */
  readonly source?: HookStartSource;
  /** The session marker of the line. Null: the line has none. Default: alpha. */
  readonly marker?: string | null;
  /** The time of the event. Default: `SEEN_AT`, which is the time of the fake clock at the start of a run. */
  readonly at?: string;
}

interface Seeded {
  /** False: the worker alpha has no record. */
  readonly record?: boolean;
  /** The session that the pointer of alpha names. Null: alpha has no pointer. Default: the session of alpha. */
  readonly pointer?: string | null;
  /** The session that the pointer of the worker beta names. Default: beta has no pointer. */
  readonly betaPointer?: string;
  /** False: the conversation of the session of alpha is not on disk. */
  readonly saved?: boolean;
  /** The lines of the heartbeat folder. Default: one idle line of the session of alpha, with the marker alpha. */
  readonly lines?: readonly SeedLine[];
}

const lineText = (line: SeedLine): string => {
  const event = line.event === undefined ? 'Stop' : line.event;
  const marker = line.marker === undefined ? 'alpha' : line.marker;
  return `${JSON.stringify({
    schema: schemaIds.lastSeen,
    session_id: line.session,
    event,
    event_at: event === null ? null : (line.at ?? SEEN_AT),
    context_pct: event === null ? 40 : null,
    pct_at: event === null ? SEEN_AT : null,
    ...(line.source === undefined ? {} : { start_source: line.source }),
    ...(marker === null ? {} : { session_marker: marker }),
  })}\n`;
};

/**
 * The made fake, with the records of the workers alpha (unless the setup says no) and beta, the work copy of alpha with its
 * settings file, and the pointers and lines of the setup. The files and the events of the setup do not count as changes.
 * The program of a pane that resumes a session starts that session, unless the setup gives another program.
 */
const withWorkers = async (setup: Setup = {}, change: Seeded = {}): Promise<Made> => {
  const made = make({ program: startsSession(HOME, 'alpha'), ...setup });
  const { deps } = made;
  const must = (result: { readonly ok: boolean; readonly error?: { readonly message: string } }): void => {
    if (!result.ok) throw new Error(result.error?.message ?? 'the seed failed');
  };
  for (const id of change.record === false ? ['beta'] : ['alpha', 'beta']) {
    must(await writeWorkerRecord(deps, HOME, { id, project: 'web', workCopy: `${PROJECT_COPIES}/${id}`, branch: `worker/${id}` }));
  }
  deps.seedDir(COPY);
  deps.seed(SETTINGS_FILE, OWN_SETTINGS);
  if (change.saved !== false) seedConversations(deps, ALPHA_SESSION);
  const pointer = change.pointer === undefined ? ALPHA_SESSION : change.pointer;
  if (pointer !== null) must(await writeWorkerSession(deps, HOME, 'alpha', pointer));
  if (change.betaPointer !== undefined) must(await writeWorkerSession(deps, HOME, 'beta', change.betaPointer));
  for (const line of change.lines ?? [{ session: ALPHA_SESSION }]) {
    deps.seed(`${layoutOf(HOME).heartbeatDir}/${line.session}`, lineText(line));
  }
  made.events.splice(0);
  return { ...made, files: new Map(deps.files), dirs: new Set(deps.dirs) };
};

const stopOf = (made: Made) => run(made, { words: ['stop', 'alpha'] });
const resumeOf = (made: Made) => run(made, { words: ['resume', 'alpha'] });

describe('usage sync after worker changes', () => {
  it('refuses a relative data folder before a worker launch', async () => {
    const made = make();
    const sink = captureSink();
    const code = await runCli(['worker', 'new', 'alpha', '--home', HOME, '--project', 'web', '--yes', '--usage-data-dir', 'data'], made.deps, sink);
    expect(code).toBe(2);
    expect(sink.errors.join('')).toContain('Invalid usage option.');
    expect(sink.errors.join('')).toContain('Set --usage-data-dir to an absolute folder path.');
    expectNothingChanged(made);
  });

  const data = join('/', 'custom data');
  const meterFor = (made: Made, onSync?: () => void) => {
    const state = layoutOf(HOME).stateDir;
    const board = '{"merge":[],"items":[{"id":"B-1","title":"Example item","status":"open"}]}';
    const meter = withUsageMeter({ ...made.deps, run: (command, args, given) => {
      if (args.includes(state) && args.includes('ls-tree') && args.includes('board.json')) {
        return Promise.resolve(exited(0, `100644 blob ${'a'.repeat(40)} ${Buffer.byteLength(board)}\tboard.json\0`));
      }
      if (args.includes(state) && args.includes('--git-dir')) return Promise.resolve(exited(0, '.git\n'));
      if (args.includes(state) && args.includes('cat-file')) return Promise.resolve(exited(0, board));
      return made.deps.run(command, args, given);
    } }, HOME, () => {
      onSync?.();
      return tokenmeterSyncRun();
    });
    return { ...meter, runtime: { ...meter.runtime, env: { ...meter.runtime.env, PATH: '/bin' } } };
  };

  it.each(['new', 'stop'] as const)('sends the full source once after worker %s', async (action) => {
    const made = action === 'new' ? make() : await withWorkers({ tmux: { panes: [alphaPane()] } });
    const order: boolean[] = [];
    const meter = meterFor(made, () => {
      order.push(action === 'new' ? made.deps.files.has(RECORD) && indexOf(made, 'tmux split-window') >= 0 : killed(made).length === 1);
    });
    const result = await runWorker(meter.runtime, options({
      words: [action, 'alpha'], tokenmeter: meter.program, usageDataDir: data,
    }));
    expect(result.ok).toBe(true);
    if (action === 'stop') expect(result).toMatchObject({ value: { json: { outcome: 'stopped' } } });
    expect(order, made.deps.warned.join('\n')).toEqual([true]);
    expect(meter.calls.map(({ args }) => args)).toEqual([['tasks', 'sync-source', `factory-${meterTag}`, '--data-dir', data]]);
    expect(meter.calls[0]?.options?.input).toBe(JSON.stringify({ windows: [], open: [{ key: `factory:${meterTag}:B-1`, tags: {} }] }));
  });

  it('does not sync when the worker has no pane to stop', async () => {
    const made = await withWorkers({ tmux: { panes: [] } });
    const meter = meterFor(made);
    const result = await runWorker(meter.runtime, options({
      words: ['stop', 'alpha'], tokenmeter: meter.program, usageDataDir: data,
    }));
    expect(result).toMatchObject({ ok: true, value: { json: { outcome: 'no-pane' } } });
    expect(meter.calls).toEqual([]);
  });
});

const stopped = async (made: Made) => {
  const result = await stopOf(made);
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const stopFailed = async (made: Made): Promise<CliError> => {
  const result = await stopOf(made);
  if (result.ok) throw new Error('the stop should have failed');
  return result.error;
};

const resumed = async (made: Made) => {
  const result = await resumeOf(made);
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const resumeFailed = async (made: Made): Promise<CliError> => {
  const result = await resumeOf(made);
  if (result.ok) throw new Error('the resume should have failed');
  return result.error;
};

const killed = (made: Made): string[] => made.tmux.commands().filter((command) => command.startsWith('kill-pane'));

/** The program words of the newest pane: the words after `--` in the call that made it. */
const launchWords = (made: Made): readonly string[] => made.tmux.panes().at(-1)?.command ?? [];

const SESSION_STATES: readonly (readonly [HookEvent, string])[] = [
  ['Stop', 'idle'],
  ['UserPromptSubmit', 'busy'],
];

describe('worker stop: the stop of one worker', () => {
  for (const [event, state] of SESSION_STATES) {
    it(`sends TERM to the process of the pane for a session that is ${state}, then closes the pane`, async () => {
      const made = await withWorkers({ tmux: { panes: [alphaPane()] } }, { lines: [{ session: ALPHA_SESSION, event }] });
      const output = await stopped(made);
      expect(made.deps.terminated).toEqual([ALPHA_PID]);
      expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
      expect(output.failed).toBe(false);
      expect(output.json).toEqual({
        schema: schemaIds.workerStop,
        id: 'alpha',
        outcome: 'stopped',
        pane: ALPHA_PANE,
        pid: ALPHA_PID,
        way: 'kill -TERM',
        state,
      });
    });
  }

  it('sends TERM before it closes the pane, and writes no file', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } });
    await stopped(made);
    expect(new Map(made.deps.files)).toEqual(made.files);
    expect(made.deps.terminated).toEqual([ALPHA_PID]);
    expect(indexOf(made, 'tmux kill-pane')).toBeGreaterThan(indexOf(made, 'tmux display-message'));
  });

  it('says in a short output what it ended', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } });
    const text = plainText(await stopped(made));
    expect(text).toContain('Stopped the worker alpha.');
    expect(text).toContain(`${ALPHA_PID}`);
    expect(text).toContain(ALPHA_PANE);
    expectShortOutput(text);
  });

  it('says that a worker with no pane has nothing to stop, and sends and changes nothing', async () => {
    const made = await withWorkers();
    const output = await stopped(made);
    expect(plainText(output)).toContain('has no pane');
    expect(output.json).toEqual({ schema: schemaIds.workerStop, id: 'alpha', outcome: 'no-pane' });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('says the same when no tmux session of the node runs', async () => {
    const made = await withWorkers({ tmux: { sessions: {} } });
    expect((await stopped(made)).json).toEqual({ schema: schemaIds.workerStop, id: 'alpha', outcome: 'no-pane' });
    expect(made.deps.terminated).toEqual([]);
  });

  it('closes a pane whose program ended already, and sends no signal', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane({ dead: true })] } });
    const output = await stopped(made);
    expect(output.json).toEqual({ schema: schemaIds.workerStop, id: 'alpha', outcome: 'closed-dead', panes: [ALPHA_PANE] });
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
  });

  it('exits 2 for a worker that has no record, and sends nothing', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } }, { record: false });
    const error = await stopFailed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('alpha');
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it.each([[[] as string[]], [['alpha', 'beta']]])('needs exactly one id: %j', async (args) => {
    const made = await withWorkers();
    const error = await failed(made, { words: ['stop', ...args] });
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('takes one argument');
    expect(made.tmux.calls).toEqual([]);
  });

  it('refuses to end the pane that it runs in (exit 2), and sends nothing', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] }, env: { TMUX_PANE: ALPHA_PANE } });
    const error = await stopFailed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('own pane');
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('stops a worker from another pane of the same session', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] }, env: { TMUX_PANE: COORDINATOR_PANE } });
    await stopped(made);
    expect(made.deps.terminated).toEqual([ALPHA_PID]);
  });
});

describe('worker stop: a state that is not known is exit 3', () => {
  it('exits 3 and names the pane and the process when the worker has no last-seen line', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } }, { pointer: null, lines: [] });
    const error = await stopFailed(made);
    expect(error.kind).toBe('not-ready');
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(ALPHA_PANE);
    expect(error.message).toContain(`${ALPHA_PID}`);
    expect(error.hint).toContain(`kill -TERM ${ALPHA_PID}`);
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('exits 3 for a last-seen line with no event', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } }, { lines: [{ session: ALPHA_SESSION, event: null }] });
    expect(exitCodeOf[(await stopFailed(made)).kind]).toBe(3);
    expect(made.deps.terminated).toEqual([]);
  });

  it('exits 3 for a pointer that names the session of the coordinator', async () => {
    const made = await withWorkers(
      { tmux: { panes: [alphaPane()] } },
      { pointer: COORDINATOR_SESSION, lines: [{ session: COORDINATOR_SESSION, marker: 'demo' }] },
    );
    expect(exitCodeOf[(await stopFailed(made)).kind]).toBe(3);
    expect(made.deps.terminated).toEqual([]);
  });

  it('exits 3 for a pointer that names the session of another worker', async () => {
    const made = await withWorkers(
      { tmux: { panes: [alphaPane()] } },
      { pointer: BETA_SESSION, betaPointer: BETA_SESSION, lines: [{ session: BETA_SESSION, marker: 'beta' }] },
    );
    expect(exitCodeOf[(await stopFailed(made)).kind]).toBe(3);
    expect(made.deps.terminated).toEqual([]);
  });
});

describe('worker stop: a process that does not end is exit 1', () => {
  it('names the process, sends no KILL, and keeps the pane', async () => {
    const made = await withWorkers(
      { tmux: { panes: [alphaPane()] }, termEndsAfterChecks: stopPoll.attempts + 10 },
    );
    const error = await stopFailed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain(`${ALPHA_PID}`);
    expect(error.hint).toContain('never sends KILL');
    expect(made.deps.terminated).toEqual([ALPHA_PID]);
    expect(made.deps.sleeps).toHaveLength(stopPoll.attempts);
    expect(killed(made)).toEqual([]);
  });

  it('closes the pane when the process ends in the last check', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] }, termEndsAfterChecks: stopPoll.attempts - 1 });
    await stopped(made);
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
  });
});

describe('worker resume: the root checks and the session come first', () => {
  it('warns about a tracked private file, and goes on', async () => {
    const made = await withWorkers({ tracked: ['factory.local.yaml'] });
    await resumed(made);
    expect(made.deps.warned.join(' ')).toContain('factory.local.yaml');
  });

  it('exits 3 and names factory start when no session of the node runs', async () => {
    const made = await withWorkers({ tmux: { sessions: {} } });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.hint).toContain('"factory start"');
    expect(error.hint).toContain('"factory worker resume alpha"');
    expectNothingChanged(made);
  });

  it('exits 2 for a worker that has no record, and starts nothing', async () => {
    const made = await withWorkers({}, { record: false });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('alpha');
    expectNothingChanged(made);
  });

  it.each([[[] as string[]], [['alpha', 'beta']]])('needs exactly one id: %j', async (args) => {
    const made = await withWorkers();
    const error = await failed(made, { words: ['resume', ...args] });
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('takes one argument');
    expect(made.tmux.calls).toEqual([]);
  });

  it('exits 2 for a worker that runs in a live pane, and starts nothing', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(`runs already in the pane ${ALPHA_PANE}`);
    expect(error.hint).toContain('"factory worker stop alpha"');
    expect(made.events).not.toContain('tmux split-window');
    expect(killed(made)).toEqual([]);
  });
});

describe('worker resume: the hook settings', () => {
  it('writes the hooks into a work copy with no settings file, and starts the worker', async () => {
    const made = await withWorkers();
    made.deps.files.delete(SETTINGS_FILE);
    const sink = captureSink();
    const code = await runCli(['worker', 'resume', 'alpha', '--home', HOME], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(made.deps.files.get(SETTINGS_FILE)).toBe(OWN_SETTINGS);
    expect(made.events).toContain('tmux split-window');
  });
});

describe('worker resume: a conversation that is not on disk', () => {
  const POINTER_FILE = `${layoutOf(HOME).stateDir}/workers/alpha/last-session`;

  it('starts a new conversation, says so in one line and saves the id of the new session', async () => {
    const program: Program = async ({ deps }) => {
      await writeWorkerSession(deps, HOME, 'alpha', NEW_SESSION);
    };
    const made = await withWorkers({ program }, { saved: false, lines: [{ session: ALPHA_SESSION, event: 'SessionStart', source: 'startup' }] });
    const output = await resumed(made);
    expect(launchWords(made)).not.toContain('--resume');
    expect(output.json).toMatchObject({ resumed: false, sessionId: null });
    expect(plainText(output)).toContain('It starts a new conversation.');
    expect(output.warnings).toEqual([expect.stringMatching(/^A new conversation starts for the worker alpha: [^\n]*$/)]);
    expect(output.warnings[0]).toContain(ALPHA_SESSION);
    expect(made.deps.files.get(POINTER_FILE)?.trim()).toBe(NEW_SESSION);
  });

  it('still resumes a session that had a prompt, for example when the pane uses another Claude Code folder', async () => {
    const made = await withWorkers({}, { saved: false });
    const output = await resumed(made);
    const words = launchWords(made);
    expect(words[words.indexOf('--resume') + 1]).toBe(ALPHA_SESSION);
    expect(output.json).toMatchObject({ resumed: true, sessionId: ALPHA_SESSION });
    expect(output.warnings).toEqual([expect.stringContaining(`does not find the conversation ${ALPHA_SESSION} of the worker alpha`)]);
  });

  it('still resumes a conversation that can not be read, and names it', async () => {
    const made = await withWorkers(
      { links: { [conversationFile(ALPHA_SESSION)]: '/elsewhere' }, seed: { [conversationFile(NEW_SESSION)]: '{}\n' } },
      { saved: false },
    );
    const output = await resumed(made);
    const words = launchWords(made);
    expect(words[words.indexOf('--resume') + 1]).toBe(ALPHA_SESSION);
    expect(output.warnings).toEqual([expect.stringContaining(`can not read the conversation ${ALPHA_SESSION} of the worker alpha`)]);
    expect(made.deps.files.get(POINTER_FILE)?.trim()).toBe(ALPHA_SESSION);
  });
});

describe('worker resume: a live pane of the worker', () => {
  const launches = (made: Made): number => made.tmux.commands().filter((command) => /^(split-window|new-window|new-session)\b/.test(command)).length;

  it('refuses a worker that runs in a live pane', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } }, { pointer: null });
    const sink = captureSink();
    const code = await runCli(['worker', 'resume', 'alpha', '--home', HOME], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(2);
    expect(launches(made)).toBe(0);
  });

  it('stops a second resume of the session that a live pane of the worker holds with exit 2 and starts nothing', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } });
    const sink = captureSink();
    const code = await runCli(['worker', 'resume', 'alpha', '--home', HOME], made.deps, sink);
    expect(code, sink.errors.join('')).toBe(2);
    expect(sink.errors.join('')).toContain(`runs already in the pane ${ALPHA_PANE}`);
    expect(launches(made)).toBe(0);
  });

  it('refuses a pane with the mark of the worker that its launch did not make', async () => {
    const made = await withWorkers({
      tmux: { panes: [alphaPane({ command: ['claude'] })] },
    });
    const sink = captureSink();
    expect(await runCli(['worker', 'resume', 'alpha', '--home', HOME], made.deps, sink)).toBe(4);
    expect(launches(made)).toBe(0);
  });
});

describe('worker resume: the session of the worker', () => {
  it('starts the program with --resume and the session id of the last-seen line, in a marked pane', async () => {
    const made = await withWorkers();
    const output = await resumed(made);
    const words = launchWords(made);
    expect(words).toContain('--resume');
    expect(words[words.indexOf('--resume') + 1]).toBe(ALPHA_SESSION);
    expect(made.tmux.panes().at(-1)).toMatchObject({ id: FIRST_NEW_PANE, window: 'workers', cwd: COPY, options: { '@worker': 'alpha' } });
    expect(output.warnings).toEqual([]);
    expect(output.failed).toBe(false);
  });

  it('reports the resume in a short output and a JSON document', async () => {
    const made = await withWorkers();
    const output = await resumed(made);
    expect(plainText(output)).toContain('Resumed the worker alpha in the pane %3 of the window workers.');
    expectShortOutput(plainText(output));
    expect(output.json).toEqual({
      schema: schemaIds.workerResume,
      id: 'alpha',
      pane: FIRST_NEW_PANE,
      resumed: true,
      sessionId: ALPHA_SESSION,
      proxy: null,
    });
  });

  it('makes no work copy, no record and no file, besides the line that the hook of the new session writes', async () => {
    const made = await withWorkers();
    await resumed(made);
    const heartbeat = `${layoutOf(HOME).heartbeatDir}/`;
    const withoutLines = (files: ReadonlyMap<string, string>): Map<string, string> =>
      new Map([...files].filter(([path]) => !path.startsWith(heartbeat)));
    expect(withoutLines(made.deps.files)).toEqual(withoutLines(made.files));
    expect(made.events).not.toContain('git worktree-add');
  });

  it('removes an old pane of the worker whose program ended, by its id, before it starts the new pane', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane({ dead: true })] } });
    const output = await resumed(made);
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
    expect(indexOf(made, 'tmux kill-pane')).toBeLessThan(indexOf(made, 'tmux split-window'));
    expect(output.json).toMatchObject({ pane: NEW_PANE });
    expect(made.tmux.panes().filter((pane) => pane.options['@worker'] === 'alpha').map((pane) => pane.id)).toEqual([NEW_PANE]);
  });

  it('leaves the panes of another worker alone', async () => {
    const other = alphaPane({ id: '%9', options: { '@worker': 'beta' }, pid: 4888 });
    const made = await withWorkers({ tmux: { panes: [alphaPane({ dead: true }), other] } });
    await resumed(made);
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
    expect(made.tmux.panes().some((pane) => pane.id === '%9')).toBe(true);
  });

  it('brings the board back into the slot before it removes an old pane that a summon left there', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane({ dead: true })] } });
    // The board pane of the fixture is %5. A summon swapped it with the pane of alpha, whose program then ended in the slot.
    const board = '%5';
    await made.deps.run('tmux', ['swap-pane', '-s', ALPHA_PANE, '-t', board]);
    await made.deps.run('tmux', ['set-option', '-p', '-t', board, '@slot_summon', `${ALPHA_PANE}:${'ab'.repeat(16)}`]);
    made.events.splice(0);
    await resumed(made);
    const boardPane = made.tmux.panes().find((pane) => pane.id === board);
    expect(boardPane).toMatchObject({ window: 'view', options: { '@slot': 'board' } });
    expect(boardPane?.options['@slot_summon']).toBeUndefined();
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
    expect(indexOf(made, 'tmux swap-pane')).toBeLessThan(indexOf(made, 'tmux kill-pane'));
  });

  it('warns that a block that is out of date is not rendered by this command, and goes on', async () => {
    const made = await withWorkers({ claudeFile: olderClaudeFileText(sampleConfig()) });
    const output = await resumed(made);
    expect(made.deps.warned).toContain(OUT_OF_DATE_NOTE);
    expect(made.deps.files.get('/w/node/coordinator/CLAUDE.md')).toBe(olderClaudeFileText(sampleConfig()));
    expect(output.failed).toBe(false);
    expect(made.events).toContain('tmux split-window');
  });

  it('names the resume command when the proxy does not answer', async () => {
    const config = sampleConfig();
    const made = await withWorkers({
      config: {
        ...config,
        core: {
          ...config.core,
          proxies: [{ id: 'local', base_url: PROXY_URL, health: '/health', on_fail: 'stop' }],
          session: { ...config.core.session, proxy: 'local' },
        },
      },
      fetch: () => failure('no answer'),
    });
    const error = await resumeFailed(made);
    expect(error.message).toContain('does not answer');
    expect(error.hint).toContain('"factory worker resume alpha"');
    expect(made.events).not.toContain('tmux split-window');
  });
});

describe('worker resume: the command says Resumed only when the session wrote its SessionStart line (bounded wait)', () => {
  const POINTER_FILE = `${RECORD_DIR}/last-session`;
  const LINE_FILE = `${layoutOf(HOME).heartbeatDir}/${ALPHA_SESSION}`;
  /** A time after the start of the run: the fake clock starts at `SEEN_AT`. */
  const LATER = '2030-01-02T03:04:07.000Z';
  const EARLIER = '2030-01-02T03:04:04.000Z';

  /** The program writes this text as the line of the session at the first wait. */
  const writesLine = (text: string): Program =>
    atWait(1, ({ deps }) => {
      deps.seed(LINE_FILE, text);
    });

  /** The resume must stop as "not confirmed": exit 3, the pane stays, and the text never says Resumed. */
  const notConfirmed = async (made: Made): Promise<CliError> => {
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain('resume not confirmed');
    expect(error.message).toContain(FIRST_NEW_PANE);
    expect(`${error.message} ${error.hint ?? ''}`).not.toContain('Resumed');
    expect(made.tmux.panes().some((pane) => pane.id === FIRST_NEW_PANE)).toBe(true);
    expect(killed(made)).toEqual([]);
    return error;
  };

  it('says Resumed at the wait where the line appears, and not before', async () => {
    const made = await withWorkers({ program: atWait(3, startsSession(HOME, 'alpha')) });
    const output = await resumed(made);
    expect(plainText(output)).toContain('Resumed the worker alpha');
    expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs, launchConfirm.intervalMs, launchConfirm.intervalMs]);
  });

  it('waits before the first check, so that the program has time to start', async () => {
    const made = await withWorkers();
    await resumed(made);
    expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs]);
  });

  it('says "resume not confirmed" with the pane id and a manual step, and no Resumed, when the line never appears', async () => {
    const made = await withWorkers({ program: () => undefined });
    const error = await notConfirmed(made);
    expect(error.message).toContain(`${(launchConfirm.attempts * launchConfirm.intervalMs) / 1000} seconds`);
    expect(error.hint).toContain('"factory worker summon alpha"');
    expect(error.hint).toContain('"factory worker stop alpha"');
    expect(error.hint).toContain(POINTER_FILE);
    expect(error.hint).toContain(RESUME);
    expect(error.hint).not.toContain('dismiss');
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
  });

  it('keeps the old line when the pointer names a session that the program did not start again', async () => {
    const made = await withWorkers({ program: () => undefined });
    await notConfirmed(made);
    expect(made.deps.files.get(LINE_FILE)).toBe(lineText({ session: ALPHA_SESSION }));
  });

  it('counts a line that is not valid as not confirmed', async () => {
    const error = await notConfirmed(await withWorkers({ program: writesLine('not json\n') }));
    expect(error.message).toContain('not valid');
  });

  it('counts a line of another session marker as not confirmed, also with the right event and a later time', async () => {
    const other = lineText({ session: ALPHA_SESSION, event: 'SessionStart', marker: 'beta', at: LATER });
    const error = await notConfirmed(await withWorkers({ program: writesLine(other) }));
    expect(error.message).toContain('beta');
  });

  it('counts a line with no session marker as not confirmed', async () => {
    const bare = lineText({ session: ALPHA_SESSION, event: 'SessionStart', marker: null, at: LATER });
    await notConfirmed(await withWorkers({ program: writesLine(bare) }));
  });

  it.each([[EARLIER], [SEEN_AT]])('counts a SessionStart line of the time %s, which is not after the launch, as not confirmed', async (at) => {
    const made = await withWorkers({ program: () => undefined }, { lines: [{ session: ALPHA_SESSION, event: 'SessionStart', at }] });
    await notConfirmed(made);
  });

  it('counts a line of a later time with another event as not confirmed', async () => {
    const stop = lineText({ session: ALPHA_SESSION, event: 'Stop', at: LATER });
    const error = await notConfirmed(await withWorkers({ program: writesLine(stop) }));
    expect(error.message).toContain('Stop');
  });

  it('fails the resume when the pane is gone at the second wait, and names the pointer file that starts a new conversation', async () => {
    const made = await withWorkers({ program: atWait(2, endsPane) });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('resume failed');
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha is gone`);
    expect(error.hint).toContain(`delete the file ${POINTER_FILE}`);
    expect(error.hint).toContain(RESUME);
    expect(error.hint).not.toContain('dismiss');
    expect(`${error.message} ${error.hint ?? ''}`).not.toContain('Resumed');
    expect(made.deps.sleeps).toHaveLength(2);
  });

  it('fails the resume when the program ended at once and tmux keeps the pane', async () => {
    const made = await withWorkers({ tmux: { newPanesEndAtOnce: true } });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha ended`);
    expect(error.hint).toContain(POINTER_FILE);
    expect(killed(made)).toEqual([]);
  });

  it('counts a pane that tmux can not read as gone, and fails the resume', async () => {
    const made = await withWorkers();
    const run: FakeDeps['run'] = (...args) =>
      args[1][0] === 'display-message' ? Promise.resolve(exited(1, '', 'no pane\n')) : made.deps.run(...args);
    const error = await resumeFailed({ ...made, deps: { ...made.deps, run } });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('is gone');
  });

  it('checks the pane only, after one wait, for a new conversation, because no line of an earlier session can confirm it', async () => {
    const made = await withWorkers({}, { pointer: null, lines: [] });
    const output = await resumed(made);
    expect(plainText(output)).toContain('Started the worker alpha again');
    expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs]);
  });

  it('fails a new conversation when its pane ends, and does not name the pointer file', async () => {
    const made = await withWorkers({ program: atWait(1, endsPane) }, { pointer: null, lines: [] });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha is gone`);
    expect(error.hint).toBe('Run "factory worker resume alpha" to try again.');
  });

  it('names the folder of the worker in the trust remedy', async () => {
    const screen = 'Quick safety check: Is this a project you created or one you trust?\n> 1. Yes, I trust this folder\n  2. No, exit\n';
    const made = await withWorkers({ env: { HOME: '/person' }, tmux: { newPaneScreen: screen }, program: () => undefined,
      seed: { [FOLDER]: null } }, { record: false });
    expect((await writeWorkerRecord(made.deps, HOME, { id: 'alpha', folder: FOLDER })).ok).toBe(true);
    const error = await notConfirmed(made);
    expect(error.hint).toContain(`Run "claude" once in ${FOLDER}`);
    expect(made.tmux.typed()).toEqual([]);
  });

  it(
    'says "resume not confirmed" (exit 3) when the pane shows a folder trust question, names the pane and worker watch --ready, and types nothing',
    async () => {
      const screen = 'Quick safety check: Is this a project you created or one you trust?\n> 1. Yes, I trust this folder\n  2. No, exit\n';
      const made = await withWorkers({ program: () => undefined, tmux: { newPaneScreen: screen } });
      const error = await notConfirmed(made);
      expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha waits on a folder trust question`);
      expect(error.hint).toContain(`The owner answers each folder trust question in the pane ${FIRST_NEW_PANE}. Then run "factory worker watch --ready alpha".`);
      expect(made.tmux.typed()).toEqual([]);
    },
  );
});

describe('worker resume: a conversation that does not belong to the worker is not resumed', () => {
  const expectNewConversation = (made: Made, warning: readonly string[], forbidden: readonly string[] = []): void => {
    const words = launchWords(made);
    expect(words.length).toBeGreaterThan(0);
    expect(words).not.toContain('--resume');
    for (const session of forbidden) expect(words).not.toContain(session);
    expect(warning.join('\n')).toContain('NOT resumed');
    expect(warning.join('\n')).toContain('A new conversation starts');
  };

  it('starts with no --resume and says why, when the worker has no valid last-seen line', async () => {
    const made = await withWorkers({}, { pointer: null, lines: [] });
    const output = await resumed(made);
    expectNewConversation(made, output.warnings);
    expect(output.warnings.join('\n')).toContain('no valid last-seen line');
    expect(output.json).toMatchObject({ resumed: false, sessionId: null });
    expect(plainText(output)).toContain('starts a new conversation');
  });

  it('starts with no --resume when the pointer names a file that holds no valid line', async () => {
    const made = await withWorkers({}, { lines: [] });
    made.deps.seed(`${layoutOf(HOME).heartbeatDir}/${ALPHA_SESSION}`, 'not json\n');
    const output = await resumed(made);
    expectNewConversation(made, output.warnings);
    expect(output.warnings.join('\n')).toContain('no valid last-seen line');
  });

  it('does not resume the session of the coordinator that a pointer names, and says that the line does not belong to the worker', async () => {
    const made = await withWorkers(
      {},
      { pointer: COORDINATOR_SESSION, lines: [{ session: COORDINATOR_SESSION, marker: 'demo' }] },
    );
    const output = await resumed(made);
    expectNewConversation(made, output.warnings, [COORDINATOR_SESSION]);
    expect(output.warnings.join('\n')).toContain('does not belong to this worker');
    expect(output.json).toMatchObject({ resumed: false, sessionId: null });
  });

  it('does not resume a session of the coordinator whose line has no session marker', async () => {
    const made = await withWorkers({}, { pointer: COORDINATOR_SESSION, lines: [{ session: COORDINATOR_SESSION, marker: null }] });
    const output = await resumed(made);
    expectNewConversation(made, output.warnings, [COORDINATOR_SESSION]);
    expect(output.warnings.join('\n')).toContain('does not belong to this worker');
  });

  it('does not resume the session of another worker that a pointer names', async () => {
    const made = await withWorkers(
      {},
      { pointer: BETA_SESSION, betaPointer: BETA_SESSION, lines: [{ session: BETA_SESSION, marker: 'beta' }] },
    );
    const output = await resumed(made);
    expectNewConversation(made, output.warnings, [BETA_SESSION]);
    expect(output.warnings.join('\n')).toContain('does not belong to this worker');
  });

  it('does not resume a session that the pointer of another worker names too, also when the line has the mark of this worker', async () => {
    const made = await withWorkers({}, { betaPointer: ALPHA_SESSION });
    const output = await resumed(made);
    expectNewConversation(made, output.warnings, [ALPHA_SESSION]);
    expect(output.warnings.join('\n')).toContain('does not belong to this worker');
    expect(output.warnings.join('\n')).toContain('beta');
  });

  it('says once that the earlier conversation is not resumed', async () => {
    const made = await withWorkers({}, { pointer: null, lines: [] });
    expect((await resumed(made)).warnings).toHaveLength(1);
  });
});

describe('worker resume: a pane that the launch of the worker did not make', () => {
  /** The coordinator pane after a program in a worker pane set the mark of alpha on it: it has the node mark, and it was not launched for alpha. */
  const coordinatorWithMark = (change: Partial<PaneFixture> = {}): PaneFixture => ({
    id: '%8',
    session: 'demo',
    window: 'view',
    options: { '@worker': 'alpha', '@node': 'demo' },
    pid: 4999,
    command: ['claude'],
    ...change,
  });

  /** The resume must stop with exit 4, close no pane and start no pane. */
  const refused = async (made: Made): Promise<CliError> => {
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(killed(made)).toEqual([]);
    expect(made.events).not.toContain('tmux split-window');
    expect(made.deps.terminated).toEqual([]);
    return error;
  };

  it('refuses a pane that carries the mark of the worker and the node mark, and names the pane', async () => {
    const error = await refused(await withWorkers({ tmux: { panes: [coordinatorWithMark()] } }));
    expect(error.message).toContain('%8');
  });

  it('refuses the mark on a pane whose program ended, and does not close it', async () => {
    await refused(await withWorkers({ tmux: { panes: [coordinatorWithMark({ dead: true })] } }));
  });

  it('refuses a pane of the shell that carries the mark of the worker', async () => {
    await refused(await withWorkers({ tmux: { panes: [alphaPane({ command: [] })] } }));
  });

  it('refuses the forged pane as exit 4, and not as a worker that runs already (exit 2), when the pane of the worker runs too', async () => {
    const error = await refused(await withWorkers({ tmux: { panes: [alphaPane(), coordinatorWithMark()] } }));
    expect(error.message).not.toContain('runs already');
    expect(error.hint).not.toContain('worker stop');
  });

  it('names the tmux command that clears the mark, and the command to run again', async () => {
    const error = await refused(await withWorkers({ tmux: { panes: [coordinatorWithMark()] } }));
    expect(error.hint).toContain('set-option -p -u -t %8 @worker');
    expect(error.hint).toContain('worker resume alpha');
  });

  it('still says that the worker runs already, with exit 2, for a pane that the launch made', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('runs already');
    expect(made.events).not.toContain('tmux split-window');
  });

  it('closes a pane that the launch made and that ended, and starts the worker again', async () => {
    const made = await withWorkers({ tmux: { panes: [alphaPane({ dead: true })] } });
    await resumed(made);
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
    expect(made.tmux.panes().at(-1)).toMatchObject({ id: NEW_PANE });
  });
});

describe('worker stop and resume: a record that is not the record of its worker is exit 4', () => {
  /** The record of alpha as the file holds it, with the fields of the change. A program with write access to the state folder can do this. */
  const forge = (made: Made, fields: Record<string, unknown>): void => {
    const record = JSON.parse(made.deps.files.get(RECORD) ?? 'null') as Record<string, unknown>;
    made.deps.seed(RECORD, `${JSON.stringify({ ...record, ...fields })}\n`);
  };

  const FORGED: readonly (readonly [string, Record<string, unknown>])[] = [
    ['the home folder of the user', { work_copy: '/Users/someone' }],
    ['the factory folder', { work_copy: HOME }],
    ['the coordinator folder', { work_copy: `${HOME}/coordinator` }],
    ['a folder of another project', { work_copy: `${COPIES}/api/alpha` }],
    ['a path with a dot-dot part', { work_copy: `${PROJECT_COPIES}/../web/alpha` }],
    ['a branch of another worker', { branch: 'worker/beta' }],
  ];

  it.each(FORGED)('refuses to resume a worker whose record has %s, names the file, and starts nothing', async (_name, fields) => {
    const made = await withWorkers();
    forge(made, fields);
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(RECORD);
    expect(error.message).toMatch(/work copy|branch/);
    expect(made.events).not.toContain('tmux split-window');
    expect(made.tmux.panes()).toHaveLength(3);
  });

  it.each(FORGED)('refuses to stop a worker whose record has %s, and sends nothing', async (_name, fields) => {
    const made = await withWorkers({ tmux: { panes: [alphaPane()] } });
    forge(made, fields);
    const error = await stopFailed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(RECORD);
    expect(made.deps.terminated).toEqual([]);
    expect(killed(made)).toEqual([]);
  });

  it('resumes the worker whose record has the work copy and the branch that its project and id give', async () => {
    const made = await withWorkers();
    expect(await resumed(made)).toMatchObject({ failed: false });
    expect(made.tmux.panes().at(-1)).toMatchObject({ cwd: COPY });
  });
});

describe('worker stop and resume: a worker with a folder', () => {
  it('ends the session and starts it again in the folder with the saved conversation, and leaves the copy worker', async () => {
    const betaPane = alphaPane({ id: '%11', options: { '@worker': 'beta' }, pid: 4102, command: launchWordsOf(HOME, 'beta') });
    const made = await withWorkers(
      { env: { HOME: '/person' }, seed: { [FOLDER]: null, [FOLDER_SETTINGS]: OWN_SETTINGS }, tmux: { panes: [alphaPane(), betaPane] } },
      { record: false },
    );
    expect((await writeWorkerRecord(made.deps, HOME, { id: 'alpha', folder: FOLDER })).ok).toBe(true);
    expect(await stopped(made)).toMatchObject({ failed: false, json: { id: 'alpha', outcome: 'stopped' } });
    expect(await resumed(made)).toMatchObject({ failed: false });
    const pane = made.tmux.panes().find(({ options }) => options['@worker'] === 'alpha');
    expect(pane?.cwd).toBe(FOLDER);
    expect(pane?.command[pane.command.indexOf('--resume') + 1]).toBe(ALPHA_SESSION);
    expect(made.deps.terminated).toEqual([ALPHA_PID]);
    expect(killed(made)).toEqual([`kill-pane -t ${ALPHA_PANE}`]);
    expect(made.tmux.panes().find(({ options }) => options['@worker'] === 'beta')).toMatchObject({ id: '%11', pid: 4102 });
  });
});

describe('worker resume: linked folders', () => {
  it('exits 4 for a linked work copy, shows the current remedy, and starts no pane', async () => {
    const made = await withWorkers({ links: { [COPY]: '/elsewhere/folder' }, seed: { '/elsewhere/folder': null } });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toBe('work-copies/web/alpha is a link, so factory does not use it');
    expect(error.hint).toBe('Replace the link with a plain file inside the factory folder, then run "factory doctor".');
    expect(made.events).not.toContain('tmux split-window');
    expect(made.events).not.toContain('tmux new-window');
    expect(made.events).not.toContain('tmux new-session');
  });

  it('exits 4 for a linked .claude folder, names a real folder, and starts no pane', async () => {
    const made = await withWorkers({ links: { [`${COPY}/.claude`]: '/elsewhere/folder' }, seed: { '/elsewhere/folder': null } });
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(`the .claude folder ${COPY}/.claude is a link`);
    expect(error.hint).toContain('Replace the link with a real folder.');
    expect(made.events).not.toContain('tmux split-window');
    expect(made.events).not.toContain('tmux new-window');
    expect(made.events).not.toContain('tmux new-session');
  });
});

describe('worker resume: the code of a setup file with a fault', () => {
  it('exits 1 for a text above the cap, and starts no pane', async () => {
    const made = await withWorkers();
    seedSetupText(made.deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
    const error = await resumeFailed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toMatch(/^the role text has \d+ characters, and the cap is 9000 characters$/);
    expect(made.events).not.toContain('tmux split-window');
  });

  it('exits 1 for a setup text that holds a block marker, and starts no pane', async () => {
    const made = await withWorkers();
    seedFaultySetup(made.deps, HOME);
    expect(exitCodeOf[(await resumeFailed(made)).kind]).toBe(1);
    expect(made.events).not.toContain('tmux split-window');
  });

  it('exits 1 for a setup text above the bound of the setup text, and starts no pane', async () => {
    const made = await withWorkers();
    seedSetupText(made.deps, HOME, 'x'.repeat(maxSetupTextBytes + 1));
    expect(exitCodeOf[(await resumeFailed(made)).kind]).toBe(1);
    expect(made.events).not.toContain('tmux split-window');
  });
});

describe('worker new --in: the dismiss of a worker of the folder', () => {
  const MINE = { type: 'command', command: 'my-line' };
  const OLD = { statusLine: MINE, idleCompaction: true, model: 'opus' };
  const NEW_BETA = FOLDER_ARGS.map((word) => word === 'alpha' ? 'beta' : word);
  const BETA_INBOX = `${HOME}/.factory/workers/beta/inbox`;

  const userFolder = (old: Readonly<Record<string, unknown>> = OLD): Made =>
    inFolder({ seed: { [FOLDER_SETTINGS]: JSON.stringify(old) }, program: startsSession(HOME, 'alpha') });
  const settingsOf = (made: Made): Record<string, unknown> => JSON.parse(made.deps.files.get(FOLDER_SETTINGS) ?? 'null') as Record<string, unknown>;
  const recordFor = (made: Made, id: string): Record<string, unknown> =>
    JSON.parse(made.deps.files.get(RECORD.replace('/alpha/', `/${id}/`)) ?? 'null') as Record<string, unknown>;
  const backupOf = (made: Made, id: string): unknown => {
    const name = recordFor(made, id)['settings_backup'];
    return name === undefined ? undefined : JSON.parse(made.deps.files.get(join(layoutOf(HOME).backupsDir, String(name))) ?? 'null');
  };
  const ran = async (made: Made, args: readonly string[] = FOLDER_ARGS): Promise<void> => {
    const result = await runNewCli(made, args);
    expect(result.code, result.error).toBe(0);
  };
  const endPane = async (made: Made, id: string): Promise<void> => {
    for (const pane of made.tmux.panes().filter((candidate) => candidate.options['@worker'] === id)) {
      expect((await made.deps.run('tmux', ['kill-pane', '-t', pane.id])).ok).toBe(true);
    }
  };
  let sessions = 0;
  /** One hook event of the session of a worker, so that it waits at its prompt. */
  const waits = async (made: Made, id: string): Promise<void> => {
    sessions += 1;
    const session = `00000000-0000-4000-8000-${String(sessions).padStart(12, '0')}`;
    expect((await writeWorkerSession(made.deps, HOME, id, session)).ok).toBe(true);
    expect((await writeLastSeen(made.deps, HOME, session, { kind: 'event', event: 'Stop' }, id)).ok).toBe(true);
  };
  const dismissed = async (made: Made, id = 'alpha'): Promise<string> => {
    await waits(made, id);
    const result = await runNewCli(made, ['dismiss', id, '--yes', '--home', HOME]);
    expect(result.code, result.error).toBe(0);
    return result.text;
  };
  /** The deps in which `act` runs once, to its end, before the first matching file call. */
  const during = (made: Made, method: 'mkdir' | 'writeTextExclusive', match: (path: string) => boolean, act: () => Promise<void>): Made => {
    let done = false;
    const original = made.deps.fs[method] as (path: string, ...rest: readonly unknown[]) => Promise<unknown>;
    const fs = {
      ...made.deps.fs,
      [method]: async (path: string, ...rest: readonly unknown[]) => {
        if (!done && match(path)) {
          done = true;
          await act();
        }
        return original(path, ...rest);
      },
    };
    return { ...made, deps: { ...made.deps, fs } as FakeDeps };
  };

  it.each([
    ['a status line and an idle value', OLD],
    ['only an idle value', { idleCompaction: true, model: 'opus' }],
  ])('gives %s of the user back after each dismiss, also in a second use of the folder', async (_name, old) => {
    const made = userFolder(old);
    for (const use of [1, 2]) {
      made.deps.advance(1000);
      await ran(made);
      expect(settingsOf(made), `use ${use}`).toMatchObject({ statusLine: ownSettingsEntries.statusLine, idleCompaction: false });
      expect(backupOf(made, 'alpha'), `use ${use}`).toMatchObject(old);
      await dismissed(made);
      expect(settingsOf(made), `use ${use}`).toMatchObject(old);
    }
  });

  it('keeps the whole old file, also when it holds the hooks of Factory and another worker holds no facts', async () => {
    const made = userFolder({ ...ownSettingsEntries, idleCompaction: true });
    expect((await writeWorkerRecord(made.deps, HOME, { id: 'gamma', folder: FOLDER })).ok).toBe(true);
    await ran(made);
    expect(backupOf(made, 'alpha')).toMatchObject({ idleCompaction: true });
  });

  it.each([
    ['this worker', 'alpha', ['worker', 'resume', 'alpha', '--home', HOME]],
    ['another worker of the folder', 'alpha', NEW_BETA],
  ])('keeps an idle value of Factory out of the values of the user after a session of %s', async (_name, id, next) => {
    const made = userFolder({ model: 'opus' });
    // A worker with a work copy keeps the tmux session up.
    await succeeded(made, { words: ['new', 'keep'] });
    await ran(made);
    await waits(made, id);
    if (next[1] === 'resume') await endPane(made, 'alpha');
    const config = sampleConfig();
    seedConfig(made.deps, HOME, { ...config, core: { ...config.core, session: { ...config.core.session, idle_compaction: true } } });
    made.deps.advance(1000);
    await ran(made, next);
    expect(settingsOf(made)['idleCompaction']).toBe(true);
    expect(backupOf(made, 'alpha')).toEqual({ model: 'opus' });
    expect(recordFor(made, 'alpha')['settings_idle']).toBe(true);
    if (next[1] === 'new') expect(recordFor(made, 'beta')).not.toHaveProperty('settings_idle');
  });

  it('loses no value when the first worker is dismissed between the record and the settings of the second', async () => {
    const made = userFolder();
    const later = { type: 'command', command: 'later-line' };
    await ran(made);
    let text = '';
    const racing = during(made, 'mkdir', (path) => path === BETA_INBOX, async () => {
      text = await dismissed(made);
      made.deps.advance(1000);
      // A later change of the user, which the second worker replaces in its turn.
      made.deps.seed(FOLDER_SETTINGS, JSON.stringify({ ...settingsOf(made), statusLine: later }));
    });
    await ran(racing, NEW_BETA);
    expect(text).toContain('No value is given back: the worker beta uses this folder too.');
    expect(backupOf(made, 'beta')).toEqual({ ...OLD, statusLine: later });
    await dismissed(made, 'beta');
    expect(settingsOf(made)).toEqual({ ...OLD, statusLine: later });
  });

  it('writes no settings of a second worker while the first gives the values back', async () => {
    const made = userFolder();
    await succeeded(made, { words: ['new', 'keep'] });
    await ran(made);
    let second = { code: -1, error: '' };
    const racing = during(made, 'writeTextExclusive', (path) => path.startsWith(`${FOLDER_SETTINGS}.tmp-`), async () => {
      second = await runNewCli(made, NEW_BETA);
    });
    await dismissed(racing);
    expect(second.code).not.toBe(0);
    expect(second.error).toContain('lock');
    expect(settingsOf(made)).toMatchObject(OLD);
    made.deps.advance(1000);
    await ran(made, ['worker', 'resume', 'beta', '--home', HOME]);
    expect(backupOf(made, 'beta')).toMatchObject(OLD);
    await dismissed(made, 'beta');
    expect(settingsOf(made)).toMatchObject(OLD);
  });
});

describe('worker new --in: the folder after the last dismiss of its workers', () => {
  const CLAUDE = `${FOLDER}/.claude`;
  const KEEP = { [`${FOLDER}/keep.txt`]: 'keep these bytes\n' };
  const NOTES = { [`${CLAUDE}/CLAUDE.md`]: 'keep this text\n' };
  const MINE = '{"statusLine":{"type":"command","command":"my-line"},"model":"opus","idleCompaction":true}';
  const argsOf = (id: string): readonly string[] => FOLDER_ARGS.map((word) => (word === 'alpha' ? id : word));

  /** A folder of the user with this settings file, or with none, and the given other files. */
  const folderWith = async (settings: string | null, others: Readonly<Record<string, string>> = KEEP, setup: Setup = {}): Promise<Made> => {
    const made = make({
      program: startsSession(HOME, 'alpha'), ...setup, env: { HOME: '/person' },
      seed: { ...others, ...(settings === null ? {} : { [FOLDER_SETTINGS]: settings }) },
    });
    if (settings !== null) expect((await made.deps.fs.chmod(FOLDER_SETTINGS, 0o640)).ok).toBe(true);
    return made;
  };
  /** Each path below the folder with its bytes and its mode, so a new folder or a lost one shows too. */
  const snapshotOf = async ({ deps }: Made): Promise<readonly unknown[]> =>
    Promise.all([...deps.dirs, ...deps.files.keys()].filter((path) => path.startsWith(`${FOLDER}/`)).sort().map(async (path) => {
      const info = await deps.fs.statInfo(path);
      return [path, deps.files.get(path) ?? null, info.ok ? info.value?.mode : null];
    }));
  const start = async (made: Made, id: string): Promise<void> => {
    made.deps.advance(1000);
    const result = await runNewCli(made, argsOf(id));
    expect(result.code, result.error).toBe(0);
  };
  const dismiss = async (made: Made, id: string): Promise<string> => {
    const session = `00000000-0000-4000-8000-${id.padStart(12, '0').replace(/[^0-9]/g, '1')}`;
    expect((await writeWorkerSession(made.deps, HOME, id, session)).ok).toBe(true);
    expect((await writeLastSeen(made.deps, HOME, session, { kind: 'event', event: 'Stop' }, id)).ok).toBe(true);
    made.deps.advance(1000);
    const result = await runNewCli(made, ['dismiss', id, '--yes', '--home', HOME]);
    expect(result.code, result.error).toBe(0);
    return result.text;
  };
  const setIdle = (made: Made, idle: boolean): void => {
    const config = sampleConfig();
    seedConfig(made.deps, HOME, { ...config, core: { ...config.core, session: { ...config.core.session, idle_compaction: idle } } });
  };

  it.each<[string, string | null, Readonly<Record<string, string>>]>([
    ['a compact file', MINE, KEEP],
    ['a file with CRLF line ends', '{\r\n  "model": "opus",\r\n  "idleCompaction": true\r\n}\r\n', KEEP],
    ['a file with no final new line', '{\n\t"statusLine": {"type":"command","command":"my-line"}\n}', KEEP],
    ['a file with escapes and large numbers', '{"s":"\\u00e9 a\\/b","n":9007199254740993,"f":1.0,"idleCompaction":false}', KEEP],
    ['a file with other keys only', '{ "permissions": { "allow": [ "Read" ] } }\n', KEEP],
    ['a file with hooks of the user', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"my-hook"}]}],"PreCompact":[]}}', KEEP],
    ['no settings file and no folder .claude', null, KEEP],
    ['no settings file and another file in .claude', null, { ...KEEP, ...NOTES }],
  ])('has the same bytes, list and modes as before the start, for %s', async (_name, settings, others) => {
    const made = await folderWith(settings, others);
    const before = await snapshotOf(made);
    await start(made, 'alpha');
    expect(await snapshotOf(made)).not.toEqual(before);
    await dismiss(made, 'alpha');
    expect(await snapshotOf(made)).toEqual(before);
  });

  it.each<[string, readonly string[], readonly string[]]>([
    ['two workers, first one first', ['alpha', 'beta'], ['alpha', 'beta']],
    ['two workers, last one first', ['alpha', 'beta'], ['beta', 'alpha']],
    ['three workers', ['alpha', 'beta', 'gamma'], ['alpha', 'gamma', 'beta']],
    ['three workers, the holder last', ['alpha', 'beta', 'gamma'], ['gamma', 'beta', 'alpha']],
  ])('has the same bytes after the last dismiss of %s', async (_name, started, ended) => {
    for (const settings of [MINE, null]) {
      const made = await folderWith(settings);
      const before = await snapshotOf(made);
      for (const id of started) await start(made, id);
      for (const id of ended) await dismiss(made, id);
      expect(await snapshotOf(made), String(settings)).toEqual(before);
    }
  });

  it('keeps a later status line of the user after a restart and a dismiss', async () => {
    const made = await folderWith(MINE);
    const later = { type: 'command', command: 'later-line' };
    await succeeded(made, { words: ['new', 'keep'] });
    await start(made, 'alpha');
    const launched = JSON.parse(made.deps.files.get(FOLDER_SETTINGS) ?? 'null') as Record<string, unknown>;
    made.deps.seed(FOLDER_SETTINGS, JSON.stringify({ ...launched, statusLine: later }));
    for (const pane of made.tmux.panes().filter((candidate) => candidate.options['@worker'] === 'alpha')) {
      expect((await made.deps.run('tmux', ['kill-pane', '-t', pane.id])).ok).toBe(true);
    }
    made.deps.advance(1000);
    const resumed = await runNewCli(made, ['worker', 'resume', 'alpha', '--home', HOME]);
    expect(resumed.code, resumed.error).toBe(0);
    await dismiss(made, 'alpha');
    expect(JSON.parse(made.deps.files.get(FOLDER_SETTINGS) ?? 'null')).toEqual({ ...(JSON.parse(MINE) as object), statusLine: later });
  });

  it('gives the idle value of the user back after a change of the config before the dismiss', async () => {
    const made = await folderWith(MINE);
    const before = await snapshotOf(made);
    await start(made, 'alpha');
    setIdle(made, true);
    await dismiss(made, 'alpha');
    expect(await snapshotOf(made)).toEqual(before);
  });

  it('gives the idle value of the user back after a change of the config, also when the user changed the file', async () => {
    const made = await folderWith(MINE);
    await start(made, 'alpha');
    const launched = JSON.parse(made.deps.files.get(FOLDER_SETTINGS) ?? 'null') as Record<string, unknown>;
    made.deps.seed(FOLDER_SETTINGS, JSON.stringify({ ...launched, theme: 'dark' }));
    setIdle(made, true);
    await dismiss(made, 'alpha');
    expect(JSON.parse(made.deps.files.get(FOLDER_SETTINGS) ?? 'null')).toEqual({ ...(JSON.parse(MINE) as object), theme: 'dark' });
  });

  it('leaves no folder .claude after a start that failed at the settings write', async () => {
    const made = await folderWith(null, KEEP, { failWrite: `${FOLDER_SETTINGS}.tmp-4242-0` });
    const before = await snapshotOf(made);
    const failed = await runNewCli(made, argsOf('alpha'));
    expect(failed.error).toContain('disk full');
    expect(await made.deps.fs.lstat(CLAUDE)).toEqual(ok('dir'));
    await dismiss(made, 'alpha');
    expect(await snapshotOf(made)).toEqual(before);
  });
});
