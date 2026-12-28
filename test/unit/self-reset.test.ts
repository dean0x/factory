import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSelfReset, selfReset, selfResetOutput, type SelfResetOutcome } from '../../src/commands/self.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { hookSettingsPlaceOf, ownSettingsEntries } from '../../src/core/claude-settings.js';
import { launchArgv } from '../../src/launch/argv.js';
import { maxFileBytes, schemaIds, type HookEvent } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { writeCoordinatorSession, writeLastSeen } from '../../src/workers/last-seen.js';
import { createFakeDeps, exited, withFsWatch, type FakeDeps, type RunCall, type RunHandler } from '../helpers/fake-deps.js';
import { seedListedNode } from '../helpers/listed-node.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { expectShortOutput, plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';
import { COORDINATOR_PANE, HOME, NODE, workerPane } from '../helpers/slot-fixture.js';
import { tmuxHandler, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';

const SESSION = 'a3f1c2d4-1b2c-4d5e-8f90-123456789abc';
const WORKER = 'alpha';
const IDLE_SCREEN = 'The task is done.\n\n> \n';
const DIALOG_SCREEN = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n';
const LIST_ENDING_SCREEN = 'The steps:\n1. first\n2. second\n\n> \n';
const MINUTE = 60_000;

const RESUME_DIR = join(layoutOf(HOME).stateDir, 'resume');
const RESUME_FILE = join(RESUME_DIR, `${NODE}.md`);
const SETTINGS_FILE = hookSettingsPlaceOf(layoutOf(HOME).coordinatorDir).file;

const session = { effort: 'high', model: 'default', proxyBaseUrl: null, path: '/bin', agent: 'claude' } as const;

/** The program words of the coordinator pane, as the launch of the coordinator gives them. */
const coordinatorWords = (): readonly string[] => {
  const argv = launchArgv({
    ...session,
    home: HOME,
    stateDir: layoutOf(HOME).stateDir,
    sessionId: NODE,
    projects: [],
  });
  if (!argv.ok) throw new Error(argv.error);
  return argv.value;
};

/** The last-seen line of the session of the coordinator: an event, or none (a line that holds only a context percent). */
type Line = { readonly event: HookEvent | null; readonly marker?: string };

interface Setup {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly tmux?: TmuxFixture;
  /** What `capture-pane` prints for the coordinator pane. Default: an idle prompt. */
  readonly screen?: string;
  readonly links?: Readonly<Record<string, string>>;
  /** The line of the session. `null`: no pointer at all. Default: `Stop`, a session that waits at its prompt. */
  readonly line?: Line | null;
  /** The text of the hook settings of the coordinator. `null`: no file. Default: the entries of the program. */
  readonly settings?: string | null;
  /** The text of the resume file. `null`: no file. Default: some notes. */
  readonly resume?: string | null;
  /** Gets the first word of each tmux call, `coordinator` for each read of the coordinator pane, and `resume` for the read of that file. */
  readonly watch?: (event: string) => void;
}

interface World {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  readonly run: () => Promise<CliResult<SelfResetOutcome>>;
}

const isCoordinatorRead = (call: RunCall): boolean => call.args[0] === 'display-message' && call.args.some((arg) => arg.includes('{left}'));

/** A node with a running tmux session and a coordinator pane, a session with a line, and every file that `self reset` needs. */
const make = async (setup: Setup = {}): Promise<World> => {
  const tmux = tmuxHandler({
    sessions: { [NODE]: HOME },
    coordinatorCommands: { [NODE]: coordinatorWords() },
    ...setup.tmux,
  });
  let running = false;
  const run: RunHandler = (call) => {
    setup.watch?.(isCoordinatorRead(call) ? 'coordinator' : (call.args[0] ?? ''));
    const result = tmux.handler(call);
    // The fake tmux holds no screen for the coordinator pane that it makes itself, so the capture of that pane prints the screen of the setup.
    if (call.args[0] === 'capture-pane' && call.args.includes(COORDINATOR_PANE) && result.ok && result.value.exitCode === 0) {
      return exited(0, setup.screen ?? IDLE_SCREEN);
    }
    return result;
  };
  const created = createFakeDeps({
    cwd: '/w',
    os: 'darwin',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state', TMUX_PANE: COORDINATOR_PANE, FACTORY_SESSION: NODE, ...setup.env },
    run,
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  const deps =
    setup.watch === undefined
      ? created
      : withFsWatch(created, (method, path) => {
          if (method !== 'readTextLimited' || !running) return;
          if (path === RESUME_FILE) setup.watch?.('resume');
        });
  const settings = setup.settings === undefined ? JSON.stringify(ownSettingsEntries) : setup.settings;
  if (settings !== null) deps.seed(SETTINGS_FILE, settings);
  const resume = setup.resume === undefined ? 'what is done and what is next' : setup.resume;
  if (resume !== null) deps.seed(RESUME_FILE, resume);
  const line = setup.line === undefined ? { event: 'Stop' as const } : setup.line;
  if (line !== null) {
    const change = line.event === null ? ({ kind: 'percent', percent: 40 } as const) : ({ kind: 'event', event: line.event } as const);
    const written = await writeLastSeen(deps, HOME, SESSION, change, line.marker ?? NODE);
    if (!written.ok) throw new Error(written.error.message);
    const pointer = await writeCoordinatorSession(deps, HOME, SESSION);
    if (!pointer.ok) throw new Error(pointer.error.message);
  }
  deps.mtimes.set(RESUME_FILE, deps.now().getTime() - 5 * MINUTE);
  return {
    deps,
    tmux: tmux.log,
    run: () => {
      running = true;
      return selfReset(deps, { home: HOME, config: sampleConfig() });
    },
  };
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected a refusal, but self reset passed');
  return result.error;
};

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`self reset failed: ${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const codeOf = (error: CliError): number => exitCodeOf[error.kind];
const textOf = (error: CliError): string => `${error.message} ${error.hint ?? ''}`;

/** No key reached any pane: no send-keys call ran, and the fake tmux typed nothing. */
const expectNothingTyped = (world: World): void => {
  expect(world.tmux.typed()).toEqual([]);
  expect(world.tmux.commands().filter((command) => command.includes('send-keys'))).toEqual([]);
};

/** Self reset is refused before any key. */
const refused = async (world: World): Promise<CliError> => {
  const error = errorOf(await world.run());
  expectNothingTyped(world);
  return error;
};

const COMPACT_KEYS = [
  { pane: COORDINATOR_PANE, literal: false, text: 'C-u' },
  { pane: COORDINATOR_PANE, literal: true, text: '/compact' },
  { pane: COORDINATOR_PANE, literal: false, text: 'Enter' },
];

describe('self reset types the compact line into its own pane', () => {
  it.each<[string, HookEvent]>([
    ['busy', 'UserPromptSubmit'],
    ['prompt', 'Stop'],
  ])('types /compact in the coordinator pane when the state is %s: there is no idle gate', async (_state, event) => {
    const world = await make({ line: { event } });
    const outcome = valueOf(await world.run());
    expect(outcome.paneId).toBe(COORDINATOR_PANE);
    expect(world.tmux.typed()).toEqual(COMPACT_KEYS);
  });

  it('types the compact line once, with the three keys in one tmux run', async () => {
    const world = await make();
    valueOf(await world.run());
    expect(world.tmux.commands().filter((command) => command.includes('send-keys'))).toHaveLength(1);
  });

  it('types no hint after the compact line', async () => {
    const world = await make();
    valueOf(await world.run());
    expect(world.tmux.typed().filter((item) => item.literal).map((item) => item.text)).toEqual(['/compact']);
  });

  it('a screen that ends with a numbered list but has no pointer line still types', async () => {
    const world = await make({ screen: LIST_ENDING_SCREEN });
    valueOf(await world.run());
    expect(world.tmux.typed()).toEqual(COMPACT_KEYS);
  });

  it('a missing resume file is exit 3, names the file of the node in the resume folder, and types nothing', async () => {
    const world = await make({ resume: null });
    const error = await refused(world);
    expect(codeOf(error)).toBe(3);
    expect(textOf(error)).toContain(RESUME_FILE);
    expect(error.hint).toContain('factory self reset');
  });

  it.each([
    ['empty', ''],
    ['only white space', ' \n\t\n'],
    ['over the size limit', 'x'.repeat(maxFileBytes + 1)],
  ])('a resume file that is %s is exit 3 and names the file', async (_name, resume) => {
    const world = await make({ resume });
    const error = await refused(world);
    expect(codeOf(error)).toBe(3);
    expect(textOf(error)).toContain(RESUME_FILE);
  });

  it('a screen that shows a permission question is exit 3, after the capture, and types nothing', async () => {
    const world = await make({ screen: recordedScreen('permission') });
    const error = await refused(world);
    expect(codeOf(error)).toBe(3);
    expect(error.message).toContain('shows a dialog');
    expect(world.tmux.commands().some((command) => command.startsWith('capture-pane'))).toBe(true);
    expect(error.hint).toBe(`Look at pane ${COORDINATOR_PANE} and answer the dialog there. Then run "factory self reset" again.`);
  });

  it('a coordinator pane in a mode of tmux is exit 3, nothing is typed, and the remedy names the command to run again', async () => {
    const world = await make({ tmux: { panesInMode: [COORDINATOR_PANE] } });
    const error = await refused(world);
    expect(codeOf(error)).toBe(3);
    expect(error.message).toBe(`the pane ${COORDINATOR_PANE} is in a mode of tmux, so the keys would not reach the session`);
    expect(error.hint).toBe(`Press q in pane ${COORDINATOR_PANE} to leave the mode. Then run "factory self reset" again.`);
    expect(world.tmux.commands().some((command) => command.startsWith('capture-pane'))).toBe(false);
  });

  it('a capture that fails is exit 1, and nothing is typed', async () => {
    const world = await make({ tmux: { failing: 'capture-pane' } });
    expect(codeOf(await refused(world))).toBe(1);
  });
});

describe('self reset refuses a session that waits and a coordinator without the hook events', () => {
  it('coordinator settings without the event Notification are exit 3, and the remedy is upgrade, then reboot', async () => {
    const hooks = Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== 'Notification'));
    const world = await make({ settings: JSON.stringify({ hooks }) });
    const error = await refused(world);
    expect(codeOf(error)).toBe(3);
    expect(error.message).toContain('Notification');
    expect(error.hint).toContain('factory upgrade');
    expect(error.hint).toContain('factory reboot');
  });

  it('coordinator settings that are missing are exit 3', async () => {
    expect(codeOf(await refused(await make({ settings: null })))).toBe(3);
  });

  it('the output has the QUEUED verdict, and the JSON object is the self-reset object, version 1', async () => {
    const world = await make();
    const output = selfResetOutput(valueOf(await world.run()));
    expect(output.failed).toBe(false);
    expect(output.lines.map((line) => line.text)).toEqual(['QUEUED: the compact runs after the current turn']);
    expect(output.json).toEqual({ schema: schemaIds.selfReset, pane: COORDINATOR_PANE, queued: true });
    expect(schemaIds.selfReset).toBe('factory.self-reset/v1');
  });
});

describe('the output of a self reset is short, and its size is in the token budget (row 17)', () => {
  it('the output passes the short-output check', async () => {
    const world = await make();
    expectShortOutput(plainText(selfResetOutput(valueOf(await world.run()))));
  });

  it('the size of the output on this fixture is the value of the row 17', async () => {
    const world = await make();
    const text = plainText(selfResetOutput(valueOf(await world.run())));
    const row = budgetRow(17);
    expect(row.command).toBe('`factory self reset`');
    expect(row.measured).toBe(tokensOf(text));
    expect(tokensOf(text)).toBeLessThanOrEqual(row.budget);
  });
});

describe('the last-seen line of the coordinator', () => {
  it.each<[string, Setup]>([
    ['no line', { line: null }],
    ['a line with no event', { line: { event: null } }],
    ['a line that says that a dialog waits', { line: { event: 'Notification' } }],
  ])('is not needed: with %s, the line goes in when the screen shows no dialog', async (_name, setup) => {
    const world = await make(setup);
    valueOf(await world.run());
    expect(world.tmux.typed()).toEqual(COMPACT_KEYS);
  });
});

describe('the pane that gets the keys', () => {
  it.each([
    ['outside tmux', { TMUX_PANE: undefined, FACTORY_SESSION: undefined }],
    ['in a worker pane', { TMUX_PANE: '%3', FACTORY_SESSION: WORKER }],
  ])('a caller %s queues the line in the coordinator pane', async (_name, env) => {
    const world = await make({ env, tmux: { panes: [workerPane(WORKER)] } });
    expect(valueOf(await world.run())).toEqual({ paneId: COORDINATOR_PANE });
    expect(world.tmux.typed()).toEqual(COMPACT_KEYS);
  });

  it('a tmux session that does not run is exit 3, and the remedy is the start command', async () => {
    const world = await make({ tmux: { sessions: {} } });
    const error = await refused(world);
    expect(codeOf(error)).toBe(3);
    expect(error.hint).toContain('factory start');
  });

  it('a tmux session of another factory folder is exit 3', async () => {
    expect(codeOf(await refused(await make({ tmux: { sessions: { [NODE]: '/other/node' } } })))).toBe(3);
  });

  it('a coordinator pane that ended is exit 3, and the remedy is the start command', async () => {
    const error = await refused(await make({ tmux: { endedCoordinators: [NODE] } }));
    expect(codeOf(error)).toBe(3);
    expect(error.hint).toContain('factory start');
  });

});

describe('the state of the pane', () => {
  const withoutNotification = JSON.stringify({ hooks: Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== 'Notification')) });

  it('stops for a numbered list of choices on the screen and types no keys', async () => {
    const world = await make({ screen: DIALOG_SCREEN });
    const error = errorOf(await world.run());
    expectNothingTyped(world);
    expect(codeOf(error)).toBe(3);
    expect(error.message).toContain('shows a dialog');
    expect(error.hint).toContain('Then run "factory self reset" again.');
  });

  it.each([
    ['no resume notes', { resume: null }],
    ['settings without a hook event', { settings: withoutNotification }],
    ['a pane in a mode of tmux', { tmux: { panesInMode: [COORDINATOR_PANE] } }],
  ] as const)('stops for %s', async (_name, setup: Setup) => {
    expect(codeOf(await refused(await make(setup)))).toBe(3);
  });

  it('requires the tmux session to name this folder', async () => {
    const world = await make({ tmux: { sessions: { [NODE]: '/other' } } });
    expect(codeOf(errorOf(await world.run()))).toBe(3);
    expectNothingTyped(world);
  });

});

describe('self reset: a pane in a mode of tmux', () => {
  it('exits 3 and types no key for a pane in a mode of tmux', async () => {
    const world = await make({ tmux: { panesInMode: [COORDINATOR_PANE] } });
    seedListedNode(world.deps, HOME);
    const sink = captureSink();
    const code = await runCli(['self', 'reset', '--home', HOME], world.deps, sink);
    expect(code, sink.errors.join('')).toBe(3);
    expect(sink.errors.join('').includes(`the pane ${COORDINATOR_PANE} is in a mode of tmux`)).toBe(true);
    expect(world.tmux.typed()).toEqual([]);
  });
});

describe('the order of the reads', () => {
  it('one read of the pane, then the resume file, then the capture, then the keys', async () => {
    const seen: string[] = [];
    const world = await make({ watch: (event) => seen.push(event) });
    valueOf(await world.run());
    expect(seen.filter((event) => ['resume', 'coordinator', 'capture-pane', 'send-keys'].includes(event)))
      .toEqual(['coordinator', 'resume', 'capture-pane', 'send-keys']);
  });

  it('the capture is the last call before the keys', async () => {
    const seen: string[] = [];
    const world = await make({ watch: (event) => seen.push(event) });
    valueOf(await world.run());
    expect(seen[seen.indexOf('send-keys') - 1]).toBe('capture-pane');
  });

  it('the pane process is not read: self reset has no process start check', async () => {
    const world = await make();
    valueOf(await world.run());
    expect(world.deps.calls.filter((call) => call.command === 'ps')).toEqual([]);
  });
});

describe('the words of the command line', () => {
  it('reads no argument', () => {
    expect(parseSelfReset([]).ok).toBe(true);
  });

  it('an argument is exit 2, and the remedy names the command', () => {
    const error = errorOf(parseSelfReset(['alpha']));
    expect(codeOf(error)).toBe(2);
    expect(error.hint).toContain('factory self reset');
  });
});
