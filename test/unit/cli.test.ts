import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { localErrorDetails, withErrorFacts } from '../../src/cli/errors.js';
import { foundHomeOption } from '../../src/cli/home-option.js';
import type { Deps } from '../../src/core/deps.js';
import { guardOn } from '../../src/guards/effective.js';
import {
  GUARD_STORE, GUARDED_HOME, guardedNode, guardStoreText, OFF_GUARD, OTHER_HOME, OTHER_NODE_ID, PRE_READ_FAULTS, withFirstConfigReadFault,
} from '../helpers/guarded-node.js';
import {
  createStyle,
  detectStyle,
  renderError,
  renderInternalError,
  renderJson,
  renderText,
  renderWarnings,
} from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { recipeHostFor } from '../../src/cli/recipe-host.js';
import { commandTable, commandTableFor, globalOptions, parseFlags, type Command } from '../../src/cli/table.js';
import { ok } from '../../src/core/result.js';
import {
  commands,
  files,
  flags,
  itemCommands,
  queueCommands,
  relayedMarker,
  requestCommands,
  selfCommands,
  trackCommands,
  workerCommands,
} from '../../src/names.js';
import { recipes, type RecipeEntry, type RecipeHost, type RecipeRegistry } from '../../src/recipes/index.js';
import { FACTORY_VERSION } from '../../src/version.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { createFakeDeps, registerRoot, withFsWatch, type FakeDeps, type FakeOptions } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { procStatPath, procStatText } from '../helpers/ps-fake.js';
import { publishRecipe, publishRegistry } from '../helpers/publish-recipe.js';
import { HOME as BOARD_HOME } from '../helpers/guard-fixture.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { HOME, NODE } from '../helpers/slot-fixture.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

/**
 * A test-only hook event: the hook prints the guard value that its deps give for the install rules guard of the guarded node. An
 * init with the test-only node name prints that value for the home of the init, then for the guarded node.
 */
const guardProbe = vi.hoisted(() => ({ event: 'GuardProbe', home: '/h/guarded', initName: 'guard-probe' }));

vi.mock('../../src/commands/init.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/init.js')>();
  const effective = await import('../../src/guards/effective.js');
  const { guardIds } = await import('../../src/names.js');
  const { ok: okOf } = await import('../../src/core/result.js');
  const { resolve } = await import('node:path');
  return {
    ...actual,
    runInit: async (...args: Parameters<typeof actual.runInit>) => {
      const [deps, options] = args;
      if (options.name !== guardProbe.initName) return actual.runInit(...args);
      const homes = [resolve(deps.cwd, options.home ?? '.'), guardProbe.home];
      const text = (await Promise.all(homes.map((home) => effective.guardOn(deps, guardIds.installRules, home)))).join(' ');
      return okOf({ lines: [{ level: 'text' as const, text }], json: { schema: 'test/v1' }, warnings: [], failed: false });
    },
  };
});

vi.mock('../../src/hooks/hook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/hook.js')>();
  const effective = await import('../../src/guards/effective.js');
  const { guardIds } = await import('../../src/names.js');
  return {
    ...actual,
    runHook: async (...args: Parameters<typeof actual.runHook>) => {
      const [deps, words] = args;
      if (words[0] !== guardProbe.event) return actual.runHook(...args);
      return { ok: true as const, value: { context: String(await effective.guardOn(deps, guardIds.installRules, guardProbe.home)), problems: [] } };
    },
  };
});

const run = async (argv: string[]) => {
  const sink = captureSink();
  const code = await runCli(argv, createFakeDeps(), sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

describe('runCli', () => {
  it('prints help and exits 0 with no arguments', async () => {
    const result = await run([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory <command>');
    expect(result.out).toContain('version');
  });

  it.each([['help'], ['--help'], ['-h']])('prints help for %s', async (word) => {
    const result = await run([word]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Commands:');
  });

  it('prints the help of one command for "help <command>"', async () => {
    const result = await run(['help', 'version']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory version');
  });

  it('prints the version for "version" and "--version"', async () => {
    for (const argv of [['version'], ['--version']]) {
      const result = await run(argv);
      expect(result.code).toBe(0);
      expect(result.out).toBe(`${FACTORY_VERSION}\ncommit unknown\n`);
    }
  });

  it('prints a JSON document with a schema field for --json', async () => {
    const result = await run(['version', '--json']);
    expect(JSON.parse(result.out)).toEqual({ schema: 'factory.version/v1', version: FACTORY_VERSION, commit: null, modified: null });
  });

  it('exits 2 and prints help to stderr for an unknown command', async () => {
    const result = await run(['frobnicate']);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err).toContain('unknown command "frobnicate"');
    expect(result.err).toContain('Commands:');
  });

  it('exits 2 for an unknown flag and points to the command help', async () => {
    const result = await run(['version', '--bogus']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--bogus');
    expect(result.err).toContain('factory version --help');
  });

  it('exits 2 for a stray positional argument', async () => {
    const result = await run(['version', 'extra']);
    expect(result.code).toBe(2);
  });

  it('prints the help of a command for --help', async () => {
    const result = await run(['version', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory version');
    expect(result.out).toContain('--json');
  });
});

describe('the owner request form of dismiss', () => {
  it('shows the form and says it frees nothing', async () => {
    const result = await run(['dismiss', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory dismiss ID --closed --ask-owner [--home DIR]');
    expect(result.out).toMatch(/^\s+--ask-owner\s+.*Free nothing\./m);
  });

  it.each([
    [['alpha', '--ask-owner'], 'requires the form --closed --ask-owner'],
    [['alpha', '--closed', '--ask-owner', '--yes'], 'takes no other mode flag'],
    [['alpha', '--closed', '--ask-owner', '--idle'], 'takes no other mode flag'],
    [['--closed', '--ask-owner'], 'takes one argument'],
    [['alpha', 'beta', '--closed', '--ask-owner'], 'takes one argument'],
  ])('refuses %j before any read', async (argv, message) => {
    const calls: string[] = [];
    const deps = withFsWatch(createFakeDeps(), (method) => calls.push(method));
    const sink = captureSink();
    expect(await runCli(['dismiss', ...argv], deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain(message);
    expect(sink.errors.join('')).not.toMatch(/--yes|--closed(?! --ask-owner)|run .+ again/i);
    expect(calls).toEqual([]);
  });
});

describe('the guard command in the command line', () => {
  it('lists guard in the main help', async () => {
    const result = await run(['--help']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^ {2}guard\s+\S/m);
  });

  it.each([['help', 'guard'], ['guard', '--help']])('shows the list command and its flags for %s %s', async (...argv) => {
    const result = await run(argv);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory guard list [--all] [--family NAME] [--home DIR]');
    expect(result.out).toContain('The list omits integrity checks and guards that are not built yet.');
    for (const flag of ['--all', '--family NAME', '--home DIR', '--json']) expect(result.out).toContain(flag);
    expect(result.out).toContain('factory guard set ID on|off');
    expect(result.out).toContain('factory guard set --all on|off');
    expect(result.out).toContain('factory guard confirm');
    expect(result.out).toContain('--family and --json apply to list only.');
  });

  it.each([[[]], [['set']], [['list', 'extra']]])('refuses invalid guard arguments %j before any file read', async (words) => {
    const calls: string[] = [];
    const deps = withFsWatch(createFakeDeps(), (method) => { calls.push(method); });
    const sink = captureSink();
    const code = await runCli(['guard', ...words], deps, sink);
    expect(code).toBe(2);
    expect(sink.out.join('')).toBe('');
    expect(sink.errors.join('')).toContain('factory guard list');
    expect(calls).toEqual([]);
  });
});

describe('the refusal on Windows', () => {
  const runOn = async (os: string, argv: readonly string[]) => {
    const sink = captureSink();
    const code = await runCli(argv, createFakeDeps({ os }), sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  const argvOfEachCommand: readonly (readonly string[])[] = [
    [],
    ['--help'],
    ['--version'],
    ['help'],
    ['bogus'],
    // The hook of Claude Code exits 0 on every platform, so the tests of the hook cover it (test/unit/hook.test.ts).
    ...commandTable
      .filter((command) => command.name !== 'hook')
      .flatMap((command) => [[command.name], [command.name, '--help'], [command.name, '--json']]),
  ];

  it.each(argvOfEachCommand.map((argv) => [argv.join(' ') || '(no arguments)', argv] as const))(
    'exits 1 with the remedy line for "%s" on win32, and prints nothing else',
    async (_name, argv) => {
      const result = await runOn('win32', argv);
      expect(result.code).toBe(1);
      expect(result.out).toBe('');
      const typed = commandTable.some((command) => command.name === argv[0]) ? argv[0] : 'help';
      expect(result.err).toBe(`error: factory runs on macOS and Linux\nUse WSL, then run "factory ${typed}" there.\n`);
    },
  );

  it.each([['linux'], ['darwin']])('does not refuse on %s', async (os) => {
    const result = await runOn(os, ['--version']);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${FACTORY_VERSION}\ncommit unknown\n`);
  });
});

describe('parseFlags', () => {
  const options = {
    home: { type: 'string', description: 'x' },
    project: { type: 'string', multiple: true, description: 'x' },
    dry: { type: 'boolean', description: 'x' },
  } as const;

  it('reads strings, repeated strings and booleans', () => {
    const parsed = parseFlags(['--home', '/a', '--project', 'p1', '--project', 'p2', '--dry'], options);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.string('home')).toBe('/a');
    expect(parsed.value.strings('project')).toEqual(['p1', 'p2']);
    expect(parsed.value.bool('dry')).toBe(true);
    expect(parsed.value.string('missing')).toBeUndefined();
    expect(parsed.value.strings('missing')).toEqual([]);
    expect(parsed.value.bool('missing')).toBe(false);
  });

  it('returns a usage error for an unknown flag', () => {
    const parsed = parseFlags(['--nope'], options);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.kind).toBe('usage');
  });

  it('returns a usage error for a word that is not a flag, unless the command takes words', () => {
    const refused = parseFlags(['add-child', 'x'], options);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.kind).toBe('usage');

    const allowed = parseFlags(['add-child', '--home', '/a', 'x'], options, true);
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.value.positionals()).toEqual(['add-child', 'x']);
    expect(allowed.value.string('home')).toBe('/a');
  });

  it('still refuses a flag that the command does not know, when it takes words', () => {
    expect(parseFlags(['children', '--nope'], options, true).ok).toBe(false);
  });
});

describe('the double dash rule of parseFlags', () => {
  const options = { ...globalOptions, wait: { type: 'boolean', description: 'x' } } as const;
  const withRule = (args: readonly string[]) => parseFlags(args, options, true, 'required');

  it('keeps every word after the double dash as a child word, also a word that looks like a flag', () => {
    const parsed = withRule(['run', '--wait', '--', 'npm', 'test', '--json', '--help', '--wait', '-h', '--', 'x']);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.positionals()).toEqual(['run']);
    expect(parsed.value.afterTerminator()).toEqual(['npm', 'test', '--json', '--help', '--wait', '-h', '--', 'x']);
    expect(parsed.value.bool('wait')).toBe(true);
    expect(parsed.value.bool(flags.json)).toBe(false);
    expect(parsed.value.bool(flags.help)).toBe(false);
  });

  it('gives no child word when the double dash is absent or last', () => {
    for (const args of [['run'], ['run', '--']]) {
      const parsed = withRule(args);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.afterTerminator()).toEqual([]);
    }
  });

  it.each([
    [['run', 'x', '--', 'npm']],
    [['run', 'x']],
    [['run', 'x', '--help']],
    [['x', 'y', '-h']],
  ])('returns a usage error for a second word before the double dash: %j', (args) => {
    const parsed = withRule(args);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.kind).toBe('usage');
  });

  it.each([[['--help']], [['run', '--help']], [['run', '-h']]])(
    'reads the help flag when no double dash and no other word follows: %j',
    (args) => {
      const parsed = withRule(args);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.bool(flags.help)).toBe(true);
    },
  );

  it.each([
    [['run', '--help', '--', 'npm', 'test']],
    [['run', '--help', '--']],
    [['--help', '--']],
    [['run', '-h', '--', 'npm']],
  ])('returns a usage error for the help flag with a double dash: %j', (args) => {
    const parsed = withRule(args);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.kind).toBe('usage');
  });

  it('leaves a command without the rule as it was', () => {
    const parsed = parseFlags(['a', '--', 'b'], options, true);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.positionals()).toEqual(['a', 'b']);
    expect(parsed.value.afterTerminator()).toEqual([]);
  });
});

describe('the lock command in the command line', () => {
  const lockLine = async (argv: string[]) => {
    const deps = createFakeDeps({ env: { HOME: '/h' } });
    deps.seed(procStatPath(4242), procStatText(4242, 'node', 5));
    const sink = captureSink();
    const code = await runCli(argv, deps, sink);
    return { deps, code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it('lists the command in the help of the program', async () => {
    expect((await run(['help'])).out).toMatch(/\n {2}lock {6}Run one heavy command/);
  });

  it.each([[['lock', '--help']], [['lock', 'run', '--help']], [['help', 'lock']]])(
    'prints the help and exits 0 for %j, and runs nothing',
    async (argv) => {
      const result = await lockLine(argv);
      expect(result.code).toBe(0);
      expect(result.out).toContain('Usage: factory lock run [--priority] -- COMMAND [ARG]...');
      expect(result.out).toContain('--priority');
      expect(result.deps.attached).toEqual([]);
    },
  );

  it.each([
    [['lock', 'run', 'npm', 'test', '--help']],
    [['lock', 'run', '--help', '--', 'npm']],
    [['lock', 'run', '--help', '--']],
  ])('exits 2 with the usage line, prints no help and runs nothing for %j', async (argv) => {
    const result = await lockLine(argv);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err.split('\n')[0]).toMatch(/^error: factory lock run: USAGE\. /);
    expect(result.deps.attached).toEqual([]);
  });

  it('gives every word after the double dash to the child, also a word that looks like a flag', async () => {
    const words = ['test', '--json', '--help', '-h', '--priority', '--', 'x'];
    const result = await lockLine(['lock', 'run', '--', 'npm', ...words]);
    expect(result.code).toBe(0);
    expect(result.deps.attached).toHaveLength(1);
    expect(result.deps.attached[0]).toMatchObject({ command: 'npm', args: words });
    expect(result.deps.files.has('/h/.local/state/factory/heavy-test.priority')).toBe(false);
  });
});

describe('the node command in the command line', () => {
  it('shows one usage line for each subcommand', async () => {
    const result = await run(['node', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory node children [--home DIR]');
    expect(result.out).toContain('       factory node tree [--home DIR]');
    expect(result.out).toContain('       factory node add-child PATH [--home DIR]');
    expect(result.out).toContain('       factory node remove-child ID [--home DIR]');
    expect(result.out).toContain('       factory node send ID --file FILE [--home DIR]');
  });

  it('describes the --file flag of send in the help', async () => {
    const result = await run(['node', '--help']);
    expect(result.out).toMatch(/--file FILE\s+With send: /);
  });

  it('exits 2 for send with no --file, and for --file with another subcommand', async () => {
    const missing = await run(['node', 'send', 'web']);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('send takes one argument');
    const stray = await run(['node', 'children', '--file', 'task.md']);
    expect(stray.code).toBe(2);
    expect(stray.err).toContain('--file belongs to send only');
  });

  it('lists the command and the start command in the help', async () => {
    const result = await run(['help']);
    expect(result.out).toMatch(/\n {2}start {5}Start the session/);
    expect(result.out).toMatch(/\n {2}node {6}Show or change the children[^\n]*the tree below them/);
  });

  it('exits 2 for the command up, which has no alias for start', async () => {
    const result = await run(['up', '--dry-run']);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err).toContain('unknown command "up"');
    expect(result.err).not.toMatch(/^ {2}up /m);
  });

  it('shows the usage of start with the home and dry-run flags', async () => {
    const result = await run(['start', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory start [--home DIR] [--dry-run]');
  });

  it('exits 2 for a node command without a subcommand', async () => {
    const result = await run(['node']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('needs a subcommand');
  });
});

describe('the folder of a factory in the help text', () => {
  const NAMES_WITH_FOLDER = commandTable.map((command) => [command.name]);

  it.each(NAMES_WITH_FOLDER)('says factory folder, and not node folder, in the help of %s', async (name) => {
    const result = await run([name, '--help']);
    expect(result.code).toBe(0);
    expect(result.out).not.toMatch(/node folder/i);
    expect(result.out).not.toMatch(/\bhome\b(?! DIR)/i);
  });

  it('names the folder of the --home flag with the plain word', async () => {
    for (const name of ['init', 'start', 'doctor', 'upgrade', 'node']) {
      const result = await run([name, '--help']);
      expect(result.out, name).toMatch(/--home DIR +The factory folder\./);
    }
  });

  it('names the proposed folder of --yes with the plain word', async () => {
    const result = await run(['init', '--help']);
    expect(result.out).toContain('Use the proposed factory folder.');
  });
});

describe('the approval flag of init in the command line', () => {
  const init = commandTable.find((command) => command.name === 'init');
  const STATE_ENV = { XDG_STATE_HOME: '/state', HOME: '/users/me' };

  /** The command runs in a fake folder with a place for the factory list and a fake git. */
  const runInit = async (argv: readonly string[], extra: FakeOptions = {}) => {
    const { handler } = gitHandler();
    const deps = createFakeDeps({ cwd: '/w', run: handler, env: STATE_ENV, ...extra });
    const sink = captureSink();
    const code = await runCli(['init', '--home', '/w/node', '--owner-name', 'Test Owner', ...argv], deps, sink);
    return { code, deps, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it('is a flag of init that can repeat, and no other command takes it', () => {
    expect(init?.options['approval']).toMatchObject({ type: 'string', multiple: true, placeholder: 'POINT=MODE' });
    for (const command of commandTable.filter((other) => other !== init)) {
      expect(Object.keys(command.options)).not.toContain('approval');
    }
  });

  it('reads the repeated flag as a list of POINT=MODE texts', () => {
    const parsed = parseFlags(['--approval', 'merge=delegated', '--approval', 'release=owner'], init?.options ?? {});
    expect(parsed.ok && parsed.value.strings('approval')).toEqual(['merge=delegated', 'release=owner']);
  });

  it('shows the flag in the usage line and in the help of init', async () => {
    const result = await run(['init', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('[--approval POINT=owner|delegated]...');
    expect(result.out).toContain('--approval POINT=MODE');
    expect(result.out).toContain('owner or delegated');
  });

  it('exits 0 and writes the mode owner for each point when no approval flag is given', async () => {
    const result = await runInit(['--yes']);
    expect(result.code).toBe(0);
    expect(result.deps.files.get('/w/node/factory.local.yaml')).toMatch(/approval:\n {2}merge: owner\n {2}release: owner\n/);
  });

  it('exits 2 for --yes with a flag that asks for delegated, and writes no file', async () => {
    const result = await runInit(['--yes', '--approval', 'merge=delegated']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('factory init --approval <point>=delegated');
    expect(result.deps.files.size).toBe(0);
  });

  it('exits 4 for a delegated choice with no terminal window, and writes no file', async () => {
    const result = await runInit(['--approval', 'merge=delegated']);
    expect(result.code).toBe(4);
    expect(result.err).toContain('terminal window outside a factory session');
    expect(result.deps.files.size).toBe(0);
  });

  it('exits 2 for a point that the recipe does not list, and names the points', async () => {
    const result = await runInit(['--approval', 'deploy=owner']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('merge, release');
    expect(result.deps.files.size).toBe(0);
  });
});

describe('output style', () => {
  const output = {
    lines: [
      { level: 'heading', text: 'Title' },
      { level: 'ok', text: 'fine' },
      { level: 'warn', text: 'careful' },
      { level: 'fail', text: 'broken' },
    ],
    json: { schema: 'x/v1' },
    warnings: [],
    failed: false,
  } as const;

  it('uses ASCII symbols and no color when stdout is not a terminal', () => {
    const style = detectStyle({ LANG: 'en_US.UTF-8' }, false, false);
    expect(renderText(output, style, false)).toBe('Title\n[ok] fine\n[warn] careful\n[FAIL] broken\n');
  });

  it('uses Unicode symbols and color on a UTF-8 terminal', () => {
    const style = detectStyle({ LANG: 'en_US.UTF-8', TERM: 'xterm' }, true, false);
    const text = renderText(output, style, false);
    expect(text).toContain('✓ fine');
    expect(text).toContain('\u001b[32m');
  });

  it('turns color off for --no-color, NO_COLOR and a dumb terminal', () => {
    for (const style of [
      detectStyle({ LANG: 'C.UTF-8' }, true, true),
      detectStyle({ LANG: 'C.UTF-8', NO_COLOR: '1' }, true, false),
      detectStyle({ LANG: 'C.UTF-8', TERM: 'dumb' }, true, false),
    ]) {
      expect(renderText(output, style, false)).not.toContain('\u001b[');
    }
  });

  it('falls back to ASCII symbols on a terminal without UTF-8', () => {
    const style = detectStyle({ LANG: 'C', TERM: 'xterm' }, true, true);
    expect(renderText(output, style, false)).toContain('[ok] fine');
  });

  it('prints only warnings and failures with --quiet', () => {
    const style = createStyle({ color: false, unicode: false });
    expect(renderText(output, style, true)).toBe('[warn] careful\n[FAIL] broken\n');
  });
});

describe('control characters in text output', () => {
  const plain = createStyle({ color: false, unicode: false });
  const withLine = (text: string) => ({
    lines: [{ level: 'ok', text }],
    json: { schema: 'x/v1' },
    warnings: [],
    failed: false,
  }) as const;

  it('replaces the escape character of a terminal sequence in a line', () => {
    const text = renderText(withLine('path \u001b[2J\u001b]0;title\u0007 end'), plain, false);
    expect(text).toBe('[ok] path ?[2J?]0;title? end\n');
  });

  it('replaces C0, DEL and C1 control characters but keeps tab and the line end', () => {
    const text = renderText(withLine('a\u0000b\rc\u007fd\u009be\tf'), plain, false);
    expect(text).toBe('[ok] a?b?c?d?e\tf\n');
  });

  it('keeps the color codes that the style adds', () => {
    const color = createStyle({ color: true, unicode: false });
    expect(renderText(withLine('fine'), color, false)).toBe('\u001b[32m[ok] fine\u001b[0m\n');
  });

  it('replaces control characters in a warning', () => {
    expect(renderWarnings(['bad \u001b[31m value\u0085'])).toBe('warning: bad ?[31m value?\n');
  });

  it('removes hidden characters from the string values of the JSON document', () => {
    const doc = { schema: 'x/v1', path: 'a\u001bb', note: 'c‮d' };
    expect(JSON.parse(renderJson(doc))).toEqual({ schema: 'x/v1', path: 'ab', note: 'cd' });
    expect(renderJson(doc)).not.toContain('\u001b');
    expect(renderJson(doc)).not.toContain('‮');
  });
});

describe('control characters in error text', () => {
  it('replaces them in the message and in the hint', () => {
    const text = renderError({ kind: 'failure', message: 'bad \u001b[2J folder', hint: 'try \u0007 again\u009b' });
    expect(text).toBe('error: bad ?[2J folder\ntry ? again?\n');
  });

  it('does not serialize local details, even after an error copy', () => {
    const error = { kind: 'failure' as const, message: '1 path changed.', [localErrorDetails]: ['Affected path: local-only.'] };
    expect(renderError(error)).toBe('error: 1 path changed.\nwarning: Affected path: local-only.\n');
    expect(renderError(error, false)).toBe('error: 1 path changed.\n');
    expect(JSON.parse(renderJson({ schema: 'x/v1', error: { ...error } }))).toEqual({
      schema: 'x/v1', error: { kind: 'failure', message: '1 path changed.' },
    });
  });

  it('adds each fact to an error as its own sentence', () => {
    const error = { kind: 'failure' as const, message: 'cannot write settings.json' };
    expect(withErrorFacts(error, ['The guard stays', 'The backup is in x.']).message)
      .toBe('cannot write settings.json. The guard stays. The backup is in x.');
    expect(withErrorFacts(error, []).message).toBe('cannot write settings.json');
  });

  it('prints an error with no hint as one line', () => {
    expect(renderError({ kind: 'usage', message: 'bad' })).toBe('error: bad\n');
  });

  it('replaces them in the message of an internal error', () => {
    const text = renderInternalError(new Error('failed \u001b[2J in \u0007 file\u009b'));
    expect(text).toBe('error: internal error: failed ?[2J in ? file?\n');
  });

  it('prints an internal error that is not an Error as unknown', () => {
    expect(renderInternalError('\u001b[2J')).toBe('error: internal error: unknown\n');
    expect(renderInternalError(undefined)).toBe('error: internal error: unknown\n');
  });

  it('replaces them in the error of a command', async () => {
    const result = await run(['node', 'x\u001b[2Jy']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('unknown subcommand "x?[2Jy"');
    expect(result.err).not.toContain('\u001b');
  });

  it('replaces them in the name of an unknown command', async () => {
    const result = await run(['\u001b[2Jx']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('unknown command "?[2Jx"');
    expect(result.err).not.toContain('\u001b');
  });
});

describe('the reset, watch and self commands in the command line', () => {
  /** A node in the factory list, with a tmux session of the node unless `session` is false, and no worker. */
  const made = (session = true) => {
    const { handler, log } = tmuxHandler({ sessions: session ? { [NODE]: HOME } : {}, panes: [] });
    const deps = createFakeDeps({ cwd: '/w', os: 'darwin', env: { PATH: '/bin', XDG_STATE_HOME: '/state' }, run: handler });
    seedConfig(deps, HOME, sampleConfig());
    registerRoot(deps, HOME, NODE);
    return { deps, log };
  };

  const runOn = async (deps: FakeDeps, argv: readonly string[]) => {
    const sink = captureSink();
    const code = await runCli([...argv], deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it('has one entry in the command table for each command name, except help', () => {
    const names = commandTable.map((command) => command.name).sort();
    expect(names).toEqual(Object.values(commands).filter((name) => name !== commands.help).sort());
  });

  it('shows report with its flag --since in the help, and exits 2 with a remedy that names the command for a use of the flag', async () => {
    const { deps } = made();
    const list = await runOn(deps, ['--help']);
    expect(list.out).toMatch(/^ {2}report {4}\S/m);
    const help = await runOn(deps, ['report', '--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('factory report [--home DIR] [--since CURSOR]');
    expect(help.out).toMatch(/--since CURSOR\s+\S/);
    const since = await runOn(deps, ['report', '--since', 'cursor-1', '--home', HOME]);
    expect(since.code).toBe(2);
    expect(since.err).toContain('"factory report"');
    expect(since.out).toBe('');
  });

  it('shows refresh and its forms in the command help', async () => {
    const { deps } = made();
    const list = await runOn(deps, ['--help']);
    expect(list.out).toMatch(/^ {2}refresh {3}Restart/m);
    const help = await runOn(deps, ['refresh', '--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('factory refresh [--home DIR] [--dry-run | --result | --cancel]');
    expect(help.out).toContain('factory refresh --runner TOKEN --home DIR');
    for (const flag of ['--dry-run', '--result', '--cancel', '--runner TOKEN']) {
      expect(help.out).toMatch(new RegExp(`${flag} +\\S`));
    }
  });

  it('shows one usage line for each subcommand of worker and of self', () => {
    const usageOf = (name: string): string => commandTable.find((command) => command.name === name)?.usage ?? '';
    for (const subcommand of Object.values(workerCommands)) {
      expect(usageOf(commands.worker), subcommand).toContain(`factory ${commands.worker} ${subcommand} `);
    }
    for (const subcommand of Object.values(selfCommands)) {
      expect(usageOf(commands.self), subcommand).toContain(`factory ${commands.self} ${subcommand} `);
    }
  });

  it('shows the usage of worker reset and worker watch, and the two flags of reset, in the help of worker', async () => {
    const result = await run(['worker', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory worker reset ID --clear|--compact [--home DIR]');
    expect(result.out).toContain('factory worker watch [ID]... [--ready ID]... [--since TIME] [--home DIR]');
    expect(result.out).toMatch(/--since TIME\s+With watch: also report a finish of a worker that came after TIME/);
    expect(result.out).toMatch(/--clear\s+With reset: clear the session of the worker/);
    expect(result.out).toMatch(/--compact\s+With reset: compact the session of the worker/);
  });

  it('shows the worker relay usage and its decision flag in worker help', async () => {
    const result = await run(['worker', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory worker relay ID --decision D-n [--home DIR]');
    expect(result.out).toMatch(/--decision D-n\s+With relay: relay a recorded decision of the owner/);
  });

  it.each([
    ['new', 'alpha', '--project', 'web'], ['list'], ['stop', 'alpha'], ['resume', 'alpha'], ['summon', 'alpha'],
    ['reset', 'alpha', '--clear'], ['watch'], ['mark', 'alpha', 'none'],
  ])('exits 2 for worker %s with --decision and runs no program', async (...words) => {
    const { deps } = made();
    const result = await runOn(deps, ['worker', ...words, '--decision', 'D-1', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--decision belongs to relay only');
    expect(result.err).toContain('factory worker --help');
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['no decision', ['alpha'], 'needs --decision D-n'],
    ['no worker id', ['--decision', 'D-1'], 'takes one argument'],
    ['an invalid worker id', ['not a slug', '--decision', 'D-1'], 'worker id is not a slug'],
    ['two worker ids', ['alpha', 'beta', '--decision', 'D-1'], 'takes one argument'],
    ['a noncanonical decision id', ['alpha', '--decision', 'd-1'], 'needs a canonical decision id'],
  ])('exits 2 for worker relay with %s before any file read or program call', async (_name, words, message) => {
    const fsCalls: string[] = [];
    const deps = withFsWatch(made().deps, (method) => fsCalls.push(method));
    const result = await runOn(deps, ['worker', 'relay', ...words, '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(fsCalls).toEqual([]);
    expect(deps.calls).toEqual([]);
  });

  it('shows the assignment flag in the usage of worker new and in the flag list of worker', async () => {
    const result = await run(['worker', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory worker new ID --project PROJECT [--assignment FILE] [--home DIR] [--yes]');
    expect(result.out).toMatch(/--assignment FILE\s+With new: copy the text of FILE/);
    expect(result.out).toContain('.factory/orders/');
  });

  it('lists self in the help, and shows the usage of self reset', async () => {
    const listed = await run(['help']);
    expect(listed.out).toMatch(/\n {2}self {6}\S/);
    const result = await run(['self', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory self reset [--home DIR]');
  });

  it('names both template files under the overwrite flag in upgrade help', async () => {
    const result = await run(['upgrade', '--help']);
    expect(result.code).toBe(0);
    const flag = result.out.split('\n').find((line) => line.trimStart().startsWith('--overwrite NAME '));
    expect(flag).toContain('Files: profile-format (.factory/decision-profile/README-format.md), roadmaps-readme (.factory/roadmaps/README.md).');
  });

  it('says in the help of upgrade that the yes flag agrees to the new hook events of the work copies and of the coordinator', async () => {
    const result = await run(['upgrade', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/--yes\s+Agree with no question to two changes: the registration of a factory folder/);
    expect(result.out).toContain('the new hook events in the Claude Code settings of the work copies and of the coordinator');
  });

  it.each([
    ['worker reset with no flag', ['worker', 'reset', 'alpha'], 'needs one of --clear and --compact'],
    ['worker reset with both flags', ['worker', 'reset', 'alpha', '--clear', '--compact'], 'and not both'],
    ['worker reset with no id', ['worker', 'reset', '--clear'], 'takes one argument'],
    ['worker reset with two ids', ['worker', 'reset', 'alpha', 'beta', '--clear'], 'takes one argument'],
    ['self with no subcommand', ['self'], 'needs a subcommand: reset'],
    ['self with an unknown subcommand', ['self', 'nope'], 'unknown subcommand "nope"'],
    ['self reset with a word', ['self', 'reset', 'now'], 'takes no argument'],
  ])('exits 2 for %s, and runs no program', async (_name, argv, message) => {
    const { deps } = made();
    const result = await runOn(deps, [...argv, '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['worker stop with --clear', ['worker', 'stop', 'alpha', '--clear'], '--clear belongs to reset only'],
    ['worker stop with --compact', ['worker', 'stop', 'alpha', '--compact'], '--compact belongs to reset only'],
    ['worker new with --clear', ['worker', 'new', 'alpha', '--project', 'web', '--clear'], '--clear belongs to reset only'],
    ['worker resume with --compact', ['worker', 'resume', 'alpha', '--compact'], '--compact belongs to reset only'],
    ['worker summon with --clear', ['worker', 'summon', 'alpha', '--clear'], '--clear belongs to reset only'],
    ['worker watch with --compact', ['worker', 'watch', '--compact'], '--compact belongs to reset only'],
    ['worker list with --clear', ['worker', 'list', '--clear'], '--clear belongs to reset only'],
    ['worker stop with both flags', ['worker', 'stop', 'alpha', '--clear', '--compact'], '--clear and --compact belong to reset only'],
  ])('exits 2 for %s, names reset, and runs no program', async (_name, argv, message) => {
    const { deps } = made();
    const result = await runOn(deps, [...argv, '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['worker stop', ['worker', 'stop', 'alpha']],
    ['worker resume', ['worker', 'resume', 'alpha']],
    ['worker summon', ['worker', 'summon', 'alpha']],
    ['worker reset', ['worker', 'reset', 'alpha', '--clear']],
    ['worker watch', ['worker', 'watch']],
    ['worker list', ['worker', 'list']],
  ])('exits 2 for %s with --assignment, names new, and runs no program', async (_name, argv) => {
    const { deps } = made();
    const result = await runOn(deps, [...argv, '--assignment', 'task.md', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--assignment belongs to new only');
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['worker new', ['worker', 'new', 'alpha', '--project', 'web']],
    ['worker stop', ['worker', 'stop', 'alpha']],
    ['worker resume', ['worker', 'resume', 'alpha']],
    ['worker summon', ['worker', 'summon', 'alpha']],
    ['worker reset', ['worker', 'reset', 'alpha', '--clear']],
    ['worker list', ['worker', 'list']],
  ])('exits 2 for %s with --ready, names watch, and runs no program', async (_name, argv) => {
    const { deps } = made();
    const result = await runOn(deps, [...argv, '--ready', 'alpha', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--ready belongs to watch only');
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['worker new', ['worker', 'new', 'alpha', '--project', 'web']],
    ['worker stop', ['worker', 'stop', 'alpha']],
    ['worker list', ['worker', 'list']],
  ])('exits 2 for %s with --since, names watch, and runs no program', async (_name, argv) => {
    const { deps } = made();
    const result = await runOn(deps, [...argv, '--since', '2030-01-02T03:04:05.678Z', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--since belongs to watch only');
    expect(deps.calls).toEqual([]);
  });

  it('names both flags when --ready and --since go to a command that is not watch', async () => {
    const result = await runOn(made().deps, ['worker', 'list', '--ready', 'alpha', '--since', '2030-01-02T03:04:05.678Z', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--ready and --since belong to watch only');
  });

  it.each([['text that is no time', 'yesterday'], ['a time with an offset', '2030-01-02T03:04:05+02:00'], ['a date with no time', '2030-01-02'], ['empty text', '']])(
    'exits 2 for worker watch --since with %s, before any tmux call and with no run marker',
    async (_name, since) => {
      const { deps, log } = made();
      const result = await runOn(deps, ['worker', 'watch', '--since', since, '--home', HOME]);
      expect(result.code).toBe(2);
      expect(result.err).toContain('--since needs an ISO time in UTC that ends with Z');
      expect(log.calls).toEqual([]);
      expect([...deps.files.keys()].filter((path) => path.endsWith('worker-watch-run'))).toEqual([]);
    },
  );

  it('takes a time in UTC for worker watch --since, and the watch runs', async () => {
    const result = await runOn(made().deps, ['worker', 'watch', '--since', '2030-01-02T03:04:05.678Z', '--home', HOME]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('NO WORKER');
  });

  it('keeps the message for an unknown subcommand that gets --assignment', async () => {
    const result = await runOn(made().deps, ['worker', 'nope', '--assignment', 'task.md', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('unknown subcommand "nope"');
  });

  it.each([
    ['worker reset with --clear', ['worker', 'reset', 'alpha', '--clear']],
    ['worker reset with --compact', ['worker', 'reset', 'alpha', '--compact']],
    ['self reset', ['self', 'reset']],
  ])('reads the config, then exits 2 for %s outside the pane of the coordinator, with no tmux call', async (_name, argv) => {
    const { deps, log } = made();
    const result = await runOn(deps, [...argv, '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('TMUX_PANE holds no pane id');
    expect(deps.calls).toEqual([]);
    expect(log.calls).toEqual([]);
  });

  it('exits 3 for worker watch when no session of the node runs, and names factory start', async () => {
    const result = await runOn(made(false).deps, ['worker', 'watch', '--home', HOME]);
    expect(result.code).toBe(3);
    expect(result.err).toContain('"factory start"');
  });

  it('exits 2 for worker watch with an id that has no record', async () => {
    const result = await runOn(made().deps, ['worker', 'watch', 'ghost', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('ghost');
  });

  it('exits 2 for worker watch --ready with an id that has no record, and names the id', async () => {
    const result = await runOn(made().deps, ['worker', 'watch', '--ready', 'ghost', '--home', HOME]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('ghost');
  });

  it('exits 0 for worker watch when no worker has a pane, in one line, and in JSON with the schema of the watch', async () => {
    const text = await runOn(made().deps, ['worker', 'watch', '--home', HOME]);
    expect(text.code).toBe(0);
    expect(text.out).toContain('NO WORKER');
    const json = await runOn(made().deps, ['worker', 'watch', '--home', HOME, '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ schema: 'factory.worker-watch/v1' });
  });
});

describe('the state command in the command line', () => {
  const STATE_DIR = '/h/node/.factory';

  const runInState = async (argv: readonly string[]) => {
    const { handler, log } = gitHandler();
    const deps = createFakeDeps({ cwd: STATE_DIR, run: handler });
    const sink = captureSink();
    const code = await runCli([...argv], deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join(''), log };
  };

  it('shows the Git hook and the repair command in the help for state', async () => {
    const listed = await run(['help']);
    expect(listed.out).toContain('List or undo board file changes, or check a state commit for Git.');
    const result = await run(['state', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: factory state guard');
    expect(result.out).toContain('factory state repair [--undo] [--home DIR] [--json]');
    expect(result.out).toContain('Without --undo, repair lists changes and writes nothing.');
  });

  it('exits 0 and prints nothing for state guard when the commit changes no board', async () => {
    const result = await runInState(['state', 'guard']);
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toBe('');
    expect(result.log.calls.length).toBeGreaterThan(0);
  });

  it('prints the schema of the check for state guard with --json', async () => {
    const result = await runInState(['state', 'guard', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ schema: 'factory.state-guard/v1', passed: true });
  });

  it.each([
    ['no subcommand', ['state'], 'needs a subcommand: guard, repair'],
    ['an unknown subcommand', ['state', 'nope'], 'unknown subcommand "nope"'],
    ['a word after guard', ['state', 'guard', 'now'], 'takes no argument'],
    ['a home flag with guard', ['state', 'guard', '--home', '/other'], 'does not accept --home'],
    ['an undo flag with guard', ['state', 'guard', '--undo'], 'does not accept --undo'],
    ['a word after repair', ['state', 'repair', 'now'], 'takes no argument'],
  ])('exits 2 for %s, and runs no program', async (_name, argv, message) => {
    const result = await runInState(argv);
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(result.log.calls).toEqual([]);
  });
});

describe('the item and track commands in the command line', () => {
  const usageOf = (name: string): string => commandTable.find((command) => command.name === name)?.usage ?? '';

  it('shows one usage line for each subcommand of item and of track', () => {
    for (const subcommand of Object.values(itemCommands)) {
      expect(usageOf(commands.item), subcommand).toContain(`factory ${commands.item} ${subcommand} `);
    }
    for (const subcommand of Object.values(trackCommands)) {
      expect(usageOf(commands.track), subcommand).toContain(`factory ${commands.track} ${subcommand} `);
    }
  });

  it('shows one usage line for each form of epic', async () => {
    const result = await run(['epic', '--help']);
    expect(result.code).toBe(0);
    const usage = result.out.split('\n').map((line) => line.trim().replace(/^Usage: /, ''));
    expect(usage.filter((line) => line.startsWith('factory epic '))).toEqual([
      'factory epic add --title TEXT [--project ID] [--priority P0|P1|P2] [--home DIR]',
      'factory epic add --from-label TEXT [--title TEXT] [--home DIR]',
      'factory epic update ID [--title TEXT] [--project ID] [--priority P0|P1|P2] [--home DIR]',
      'factory epic list [--home DIR]',
      'factory epic remove ID [--home DIR]',
    ]);
  });

  it('lists item and track in the help, and shows the flags of item in its help', async () => {
    const listed = await run(['help']);
    expect(listed.out).toMatch(/\n {2}item {2,}\S/);
    expect(listed.out).toMatch(/\n {2}track {2,}\S/);
    const result = await run(['item', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory item move ID --state STATE|--stage STAGE [--home DIR]');
    expect(result.out).toContain('factory item move ID --stage plan-approved --since STAMP [--home DIR]');
    expect(result.out).toMatch(/--since STAMP\s+With move: the exact stored stage time for the owner gate move\./);
    expect(result.out).toContain('Run outside a factory session. This relays an owner move and does not prove it.');
    expect(result.out).toContain('factory item list [--all] [--track ID] [--epic TEXT] [--parent ID] [--follow] [--home DIR]');
    expect(result.out).toMatch(/--follow\s+With list: draw the list again at each change of the board, until the terminal goes/);
    expect(result.out).toMatch(/--field NAME=VALUE\s+With add and update: set a field of the owner on the item/);
  });

  it('shows the doc subcommand and the epic flag in the help of item', async () => {
    const result = await run(['item', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory item doc ID PATH|NAME:PATH|https://... [--home DIR]');
    expect(result.out).toContain('[--epic TEXT]');
    expect(result.out).toMatch(/--epic TEXT\s+With add and update: the epic of the item\./);
  });

  it('shows how to add a note and close with a reason in the help of item', async () => {
    const result = await run(['item', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory item note ID TEXT [--home DIR]');
    expect(result.out).toContain('factory item close ID [--reason TEXT] [--home DIR]');
    expect(result.out).toContain('add a note to an item');
    expect(result.out).toMatch(/--reason TEXT\s+With close: one line of at most 500 characters\. The board also stores it as a note\./);
    expect(result.out).toMatch(/--text TEXT\s+With add and update: the text of the item\./);
  });

  it('shows how to rank an item, and the three place flags, in the help of item', async () => {
    const result = await run(['item', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory item rank ID --after ID|--first|--last [--home DIR]');
    expect(result.out).toContain('Add, change, move, rank, close and list the items of the board');
    expect(result.out).toMatch(
      /--after ID\s+With rank: put the item directly after this item in the board order\. The order is one list for each board\. The target can be an open item of any state\.\n/,
    );
    expect(result.out).toMatch(/--first\s+With rank: put the item at the start of the board order\.\n/);
    expect(result.out).toMatch(/--last\s+With rank: put the item at the end of the board order\.\n/);
  });

  it.each([
    [['note', 'B-1', '--', '-Work started'], 'Noted B-1: Item B-1\n', '-Work started'],
    [['close', 'B-1', '--reason=-Work stopped'], 'Closed B-1: Item B-1\n', '-Work stopped'],
  ] as const)('takes a leading dash as text in %j', async (argv, output, text) => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1')]) });
    const sink = captureSink();
    const code = await runCli(['item', '--home', BOARD_HOME, ...argv], repo.deps, sink);
    expect({ code, output: sink.out.join('') }, sink.errors.join('')).toEqual({ code: 0, output });
    expect(JSON.parse(repo.textOf(files.board) ?? '')).toMatchObject({ items: [{ notes: [{ text }] }] });
  });

  it('refuses an empty reason and does not close the item', async () => {
    const board = boardText([itemRecord('B-1')]);
    const repo = await boardNode({ board });
    const sink = captureSink();
    const code = await runCli(['item', 'close', 'B-1', '--reason', '', '--home', BOARD_HOME], repo.deps, sink);
    expect(code).toBe(2);
    expect(sink.errors.join('')).toContain('the reason is empty');
    expect(repo.textOf(files.board)).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('names no decide command in the help of item or of track', async () => {
    for (const argv of [['item', '--help'], ['track', '--help']]) {
      expect((await run(argv)).out.toLowerCase(), argv.join(' ')).not.toContain('decide');
    }
  });

  describe('item list --json', () => {
    const BOARD = boardText([itemRecord('B-1', { track: 'core' })], [{ id: 'core', name: 'Core', roadmap: true }]);
    const runListJson = async (board = BOARD, args: readonly string[] = []) => {
      const repo = await boardNode({ board });
      const sink = captureSink();
      const code = await runCli(['item', 'list', '--home', BOARD_HOME, '--json', ...args], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };

    it('prints one JSON document to stdout and exits 0', async () => {
      const result = await runListJson();
      expect(result.code, result.err).toBe(0);
      expect(result.err).toBe('');
      expect(JSON.parse(result.out)).toMatchObject({ schema: 'factory.item-list/v1', items: [{ id: 'B-1', track: 'core' }] });
    });

    it('exits 2 with a JSON error and the remedy for --follow', async () => {
      const result = await runListJson(BOARD, ['--follow']);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.out)).toEqual({ schema: 'factory.error/v1', error: {
        kind: 'usage', message: 'factory item list --follow has no --json output',
        hint: 'Run "factory item list --json" for one document, or use --follow alone for the text view.',
      } });
    });

    it.each([
      { name: 'an unknown track', args: ['--track', 'nope'], board: BOARD, code: 2, kind: 'usage', message: 'unknown track "nope"; the tracks are: core' },
      { name: 'a damaged board', args: [], board: 'not json', code: 1, kind: 'failure', message: 'board.json:' },
    ])('exits $code with a JSON error and no items for $name', async ({ args, board, code, kind, message }) => {
      const result = await runListJson(board, args);
      expect(result.code).toBe(code);
      const doc: unknown = JSON.parse(result.out);
      expect(doc).toMatchObject({ schema: 'factory.error/v1', error: { kind, message: expect.stringContaining(message) } });
      expect(doc).not.toHaveProperty('items');
    });

    it('writes a flag parse error to stderr only', async () => {
      const result = await runListJson(BOARD, ['--bogus']);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).toContain('--bogus');
      expect(result.err).toContain('factory item --help');
    });

    it('removes hidden characters from JSON values and escapes a line break', async () => {
      const hidden = String.fromCodePoint(0x1b, 0x85, 0x202e, 0x2028, 0x200b, 0xd800);
      const board = boardText([itemRecord('B-1', { title: `A${hidden}B\nC`, priority: `D${hidden}E\nF` })]);
      const result = await runListJson(board);
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ items: [{ title: 'AB\nC', fields: { priority: 'DE\nF' } }] });
      expect(result.out).toContain('"AB\\nC"');
      expect(result.out).toContain('"DE\\nF"');
    });
  });

  it('runs item add, item move, item list and track add from the command line, with the flags in any place', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    expect((await runBoard(['track', 'add', 'core', '--name', 'Core', '--roadmap'])).out).toContain('Added the track core: Core (roadmap)');
    const added = await runBoard(['item', 'add', '--title', 'New', '--track', 'core', '--field', 'priority=P1', '--field', 'type=bug']);
    expect(added.out).toBe('Added B-1: New\n');
    expect((await runBoard(['item', 'move', 'B-1', '--stage', 'building'])).out).toBe('B-1 stage: ticket -> building\n');
    const listed = await runBoard(['item', 'list', '--track', 'core']);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain('B-1  building  open    P1        bug   -     New');
    expect(repo.commits).toHaveLength(3);
  });

  it('runs item add with an epic, item update with only an epic, and item doc from the command line', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    repo.deps.seed(join(BOARD_HOME, 'docs/plan.md'), '# Plan\n');
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    expect((await runBoard(['item', 'add', '--epic', 'Launch week', '--title', 'New', '--field', 'priority=P1'])).out).toBe('Added B-1: New\n');
    expect((await runBoard(['item', 'update', 'B-1', '--epic', 'Next release'])).out).toBe('Saved B-1: New\n');
    expect((await runBoard(['item', 'doc', 'B-1', 'docs/plan.md'])).out).toBe('Linked B-1: New\n');
    const json = await runBoard(['item', 'doc', 'B-1', 'docs/plan.md', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ action: 'doc', item: { id: 'B-1', epic: 'Next release', docs: ['docs/plan.md'] } });
    expect(repo.commits).toHaveLength(3);
  });

  it('exits 2 for item doc with a missing path, and exits 4 for a path with a dot part', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1')], []) });
    repo.deps.seed(join(BOARD_HOME, 'docs/.hidden/x.md'), 'x');
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, err: sink.errors.join('') };
    };
    expect((await runBoard(['item', 'doc', 'B-1'])).code).toBe(2);
    const refused = await runBoard(['item', 'doc', 'B-1', 'docs/.hidden/x.md']);
    expect(refused.code).toBe(4);
    expect(refused.err).toContain('docs/.hidden/x.md');
    expect(repo.commits).toEqual([]);
  });

  it('runs item list --follow from the command line: a stdout that is not a terminal gets one frame, and the loop ends', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { track: 'core', stage: 'ticket' })], [{ id: 'core', name: 'Core', roadmap: true }]) });
    const sink = captureSink();
    const code = await runCli(['item', 'list', '--follow', '--home', BOARD_HOME], repo.deps, sink);
    expect(code).toBe(0);
    expect(repo.deps.written).toHaveLength(1);
    expect(repo.deps.written[0]).toContain('core');
    expect(repo.deps.sleeps).toEqual([]);
    expect(sink.out.join('')).toBe('');
  });

  it('exits 2 for the flag --follow with a subcommand that does not list', async () => {
    const result = await run(['item', 'close', 'B-1', '--follow']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--follow is not for');
  });

  it('shows the record and the release of a worker in the help of item, with their flags, and the words of the recipe', async () => {
    const result = await run(['item', '--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('factory item record ID --ref REF [--project PROJECT] [--home DIR]');
    expect(result.out).toContain('factory item unassign ID [--home DIR]');
    expect(result.out).toContain('record a merged PR, and take the worker off an item');
    expect(result.out).toMatch(/--ref REF\s+With record: the reference that the check of the recipe reads\./);
    expect(result.out).toMatch(/In the software recipe: the number of the PR\./);
    expect(result.out).toMatch(/--project PROJECT\s+With record: the id of the project of the work\./);
  });

  it('says in the help of item that the worker field changes only through unassign', async () => {
    const result = await run(['item', '--help']);
    expect(result.out).toMatch(/The worker field of an item that names a worker changes only through\s+unassign\./);
  });

  it('passes the reference flag and the project flag of item record to the command', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'review' })], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, err: sink.errors.join('') };
    };
    const badNumber = await runBoard(['item', 'record', 'B-1', '--ref', '012']);
    expect(badNumber.code).toBe(2);
    expect(badNumber.err).toContain('--ref: must be a whole number');
    const unknownProject = await runBoard(['item', 'record', 'B-1', '--ref', '12', '--project', 'nope']);
    expect(unknownProject.code).toBe(2);
    expect(unknownProject.err).toContain('the project "nope" is not in the config');
    expect(repo.commits).toEqual([]);
  });

  it('shows one usage line for each subcommand of request and of queue', () => {
    for (const subcommand of Object.values(requestCommands)) {
      expect(usageOf(commands.request), subcommand).toContain(`factory ${commands.request} ${subcommand} `);
    }
    for (const subcommand of Object.values(queueCommands)) {
      expect(usageOf(commands.queue), subcommand).toContain(`factory ${commands.queue} ${subcommand} `);
    }
  });

  it('lists request and queue in the help, and shows their usage and flags in their own help', async () => {
    const listed = await run(['help']);
    expect(listed.out).toMatch(/\n {2}request {2,}\S/);
    expect(listed.out).toMatch(/\n {2}queue {2,}\S/);
    const asked = await run(['request', '--help']);
    expect(asked.code).toBe(0);
    expect(asked.out).toContain('factory request add --title TEXT --question TEXT [--option KEY=TEXT]... [--recommend KEY] [--kind KIND] [--field LABEL=TEXT]... [--why KEY=TEXT]... [--doc DOC]... [--later] [--item ID --ref REF --head HEAD] [--home DIR]');
    expect(asked.out).toMatch(/An information request can have no options\./);
    expect(asked.out).toContain('factory request close ID [--made-by WHO --decision TEXT] [--home DIR]');
    expect(asked.out).toMatch(/--option KEY=TEXT\s+With add and update: one answer that the owner can give/);
    const queue = await run(['queue', '--help']);
    expect(queue.code).toBe(0);
    expect(queue.out).toContain('factory queue set NAME [--item ID]... [--note TEXT] [--release-group TEXT] [--field NAME=VALUE]... [--position N] [--home DIR]');
    expect(queue.out).toMatch(/--position N\s+With set: the place of the row in the queue/);
    expect(queue.out).toMatch(/--release-group TEXT\s+With set: the group of the row/);
  });

  it('names no decide command in the help of request or of queue', async () => {
    for (const argv of [['request', '--help'], ['queue', '--help']]) {
      expect((await run(argv)).out.toLowerCase(), argv.join(' ')).not.toContain('decide');
    }
  });

  it('lists decide in the help and shows its usage and its two flags in its own help', async () => {
    expect((await run(['help'])).out).toMatch(/\n {2}decide {2,}\S/);
    const asked = await run(['decide', '--help']);
    expect(asked.code).toBe(0);
    expect(asked.out).toContain('factory decide ID OPTION [--note TEXT] [--home DIR]');
    expect(asked.out).toContain('factory decide read ID [--json] [--home DIR]');
    expect(asked.out).toContain('Read exit codes: 0 for a matching record, 1 for no owner proof, 2 for usage, 4 for a stop.');
    expect(asked.out).toMatch(/--note TEXT\s+The reason for the answer/);
  });

  it('gives the decide command no flag that skips the question: only home and note, and the flags of every command', () => {
    const decide = commandTable.find((command) => command.name === commands.decide);
    expect(Object.keys(decide?.options ?? {}).sort()).toEqual([flags.home, flags.note].sort());
  });

  it('routes read before the answer checks and keeps the answer form unchanged', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    const read = await runBoard(['decide', 'read', 'D-1']);
    expect(read.code).toBe(1);
    expect(read.out).toContain('no owner proof');
    expect((await runBoard(['decide', 'D-1', 'a', '--json'])).code).toBe(2);
    const noTerminal = await runBoard(['decide', 'D-1', 'a']);
    expect(noTerminal.code).toBe(4);
    expect(noTerminal.err).toContain('terminal window');
    expect(repo.commits).toEqual([]);
  });

  it('runs request add, request list, request close, queue set and queue show from the command line, with the flags in any place', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1')], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    const added = await runBoard(['request', 'add', '--option', 'a=Plan A', '--title', 'Pick', '--option', 'b=Plan B', '--question', 'Which?', '--recommend', 'a']);
    expect(added.out).toBe('Added D-1: Pick\n');
    expect((await runBoard(['request', 'list'])).out).toMatch(/D-1\s+Pick\s+a,b/);
    expect((await runBoard(['queue', 'set', 'Docs', '--item', 'B-1', '--field', 'release=true', '--position', '1'])).out).toBe('Added row 1 to the queue: Docs\n');
    expect((await runBoard(['queue', 'show'])).out).toMatch(/1\s+Docs\s+B-1\s+true/);
    expect((await runBoard(['request', 'close', 'D-1'])).out).toBe('Closed D-1: Pick\n');
    expect(repo.commits).toHaveLength(3);
  });

  it('passes the release group flag of queue set to the command, shows the group heading, and refuses the flag on queue show', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1')], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    expect((await runBoard(['queue', 'set', 'Docs', '--release-group', 'Release 2'])).out).toBe('Added row 1 to the queue: Docs\n');
    expect((await runBoard(['queue', 'show'])).out).toMatch(/\ngroup: Release 2\n1\s+Docs/);
    const refused = await runBoard(['queue', 'show', '--release-group', 'Release 2']);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('--release-group is not for');
  });

  it('passes the later flag of request add to the command, lists the group in the JSON document, and refuses the flag on request list', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    expect((await runBoard(['request', 'add', '--later', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Plan A'])).out).toBe('Added D-1: Pick\n');
    expect((await runBoard(['request', 'add', '--title', 'Other', '--question', 'Which?', '--option', 'a=Plan A'])).code).toBe(0);
    const listed = await runBoard(['request', 'list', '--json']);
    const requests = (JSON.parse(listed.out) as { requests: { id: string; group: string }[] }).requests;
    expect(requests.map((request) => [request.id, request.group])).toEqual([['D-1', 'later'], ['D-2', 'now']]);
    const refused = await runBoard(['request', 'list', '--later']);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('--later is not for');
    const help = await run(['request', '--help']);
    expect(help.out).toContain('[--recommend KEY] [--kind KIND] [--field LABEL=TEXT]... [--why KEY=TEXT]... [--doc DOC]... [--later] [--item ID --ref REF --head HEAD] [--home DIR]');
    expect(help.out).toMatch(/--later\s+With add and update: /);
    expect(help.out).toMatch(/--now\s+With update: /);
  });

  it('closes a request with --made-by and --decision from the command line, and the output line names the decider', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    await runBoard(['request', 'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Plan A']);
    const closed = await runBoard(['request', 'close', 'D-1', '--made-by', 'coordinator', '--decision', 'Use plan A']);
    expect(closed.code).toBe(0);
    expect(closed.out).toBe('Closed D-1: Pick (decided by the coordinator, no owner authority)\n');
  });

  it('shows the relayed close and the log of a decision in the help of request, with their flags, and no word of the decide command', async () => {
    const asked = await run(['request', '--help']);
    expect(asked.code).toBe(0);
    expect(asked.out).toContain('factory request close ID --relayed [--relayed-by NAME] --decision TEXT [--since STAMP] [--home DIR]');
    expect(asked.out).toContain('factory request update ID [--title TEXT] [--question TEXT] [--kind KIND] [--now | --later] [--option KEY=TEXT]... [--recommend KEY] [--why KEY=TEXT]... [--field LABEL=TEXT]... [--home DIR]');
    expect(asked.out).toContain('factory request rank ID --after ID|--first|--last [--home DIR]');
    expect(asked.out).toContain('factory request doc ID PATH|NAME:PATH|https://... [--home DIR]');
    expect(asked.out).toContain('factory request doc ID TEXT --remove [--home DIR]');
    expect(asked.out.replace(/\s+/g, ' ')).toContain('Each log call adds a new row.');
    expect(asked.out).toContain('factory request log --title TEXT --made-by WHO --decision TEXT [--home DIR]');
    expect(asked.out).not.toContain('factory request log --relayed');
    expect(asked.out).toMatch(/--relayed-by NAME\s+With --relayed: /);
    expect(asked.out).toMatch(/--relayed\s+With close: /);
    expect(asked.out.replace(/\s+/g, ' ')).toContain(relayedMarker);
    expect(asked.out.toLowerCase()).not.toContain('decide');
  });

  it('passes the relayed flag and the title of a log to the command from the command line', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    const runBoard = async (argv: readonly string[]) => {
      const sink = captureSink();
      const code = await runCli([...argv, '--home', BOARD_HOME], repo.deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };
    await runBoard(['request', 'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Plan A']);
    const relayed = await runBoard(['request', 'close', 'D-1', '--relayed', '--decision', 'Use plan A']);
    expect(relayed.code).toBe(2);
    expect(relayed.err).toContain('TMUX_PANE');
    expect(relayed.err).not.toContain('Use plan A');
    const logged = await runBoard(['request', 'log', '--title', 'Naming', '--made-by', 'delegate', '--decision', 'Use short names']);
    expect(logged.code).toBe(0);
    expect(logged.out).toBe('Logged D-2: Naming (decided by the delegate, no owner authority)\n');
    expect(repo.commits).toHaveLength(2);
  });

  it('prints the document of request add and of queue set for the JSON flag', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1')], []) });
    const sink = captureSink();
    const code = await runCli(['request', 'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Yes', '--json', '--home', BOARD_HOME], repo.deps, sink);
    expect(code).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toEqual({ schema: 'factory.request/v1', action: 'add', id: 'D-1', title: 'Pick' });
    const queueSink = captureSink();
    await runCli(['queue', 'set', 'Docs', '--item', 'B-1', '--json', '--home', BOARD_HOME], repo.deps, queueSink);
    expect(JSON.parse(queueSink.out.join(''))).toEqual({
      schema: 'factory.queue/v1',
      action: 'set',
      row: { name: 'Docs', position: 1, items: ['B-1'], releaseGroup: null, created: true, changed: true },
    });
  });

  it('moves an item to plan-review and keeps its stored stage list', async () => {
    const stages = ['ticket', 'planning', 'plan-approved', 'building', 'review', 'fixes', 'merged', 'released'];
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { stage: 'planning', stages })]) });
    const sink = captureSink();
    const code = await runCli(['item', 'move', 'B-1', '--stage', 'plan-review', '--home', BOARD_HOME], repo.deps, sink);
    expect(code, sink.errors.join('')).toBe(0);
    expect(JSON.parse(repo.textOf(files.board) ?? '')).toMatchObject({ items: [{ stage: 'plan-review', stages }] });
  });

  it('prints the document of item add for the JSON flag', async () => {
    const repo = await boardNode({ board: boardText([], []) });
    const sink = captureSink();
    const code = await runCli(['item', 'add', '--title', 'New', '--field', 'priority=P1', '--json', '--home', BOARD_HOME], repo.deps, sink);
    expect(code).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toEqual({
      schema: 'factory.item/v1',
      action: 'add',
      item: {
        id: 'B-1',
        title: 'New',
        status: 'open',
        stage: 'ticket',
        track: null,
        epic: null,
        stages: ['ticket', 'planning', 'plan-review', 'plan-approved', 'building', 'review', 'fixes', 'merged', 'released'],
        docs: [],
        issues: [],
        result: null,
        unreadable: [],

      },
    });
  });
});

describe('the command seam of a recipe', () => {
  const rowNamed = (name: string, text: string): Command => ({
    name,
    summary: `Print ${text}.`,
    usage: `factory ${name}`,
    options: {},
    run: async () => ok({ lines: [{ level: 'text', text }], json: { schema: 'sample/v1', text }, warnings: [], failed: false }),
  });

  /** A registry of one recipe that adds the rows that `rows` gives. */
  const registryWith = (rows: (host: RecipeHost) => readonly Command[]): RecipeRegistry => [{ ...publishRecipe, commands: rows }];

  const namesOf = (table: readonly Command[]): string[] => table.map((command) => command.name);
  const coreNames = namesOf(commandTableFor(publishRegistry));

  const runWith = async (registry: RecipeRegistry, argv: readonly string[]) => {
    const sink = captureSink();
    const code = await runCli([...argv], createFakeDeps(), sink, registry);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it('has no row of a recipe when the recipe has no commands hook', () => {
    expect(coreNames).not.toContain(commands.pr);
    expect(namesOf(commandTableFor(publishRegistry))).toEqual(namesOf(commandTableFor(registryWith(() => []))));
  });

  it('names every command and takes the pr and check rows from the software recipe only', () => {
    const recipeRows = recipes.flatMap((entry) => entry.commands?.(recipeHostFor(recipes)) ?? []);
    expect(namesOf(recipeRows)).toEqual([commands.pr, commands.check]);
    expect(recipes.filter((entry) => entry.commands !== undefined).map((entry) => entry.id)).toEqual(['software']);
    expect([...coreNames, ...namesOf(recipeRows)].sort()).toEqual(Object.values(commands).filter((name) => name !== commands.help).sort());
  });

  it('lists the pr row in the help of the package, and not in the help of a registry whose recipes add no command', async () => {
    expect((await runWith(recipes, ['--help'])).out).toMatch(/^ {2}pr {8}Watch the checks of one pull request/m);
    expect((await runWith(publishRegistry, ['--help'])).out).not.toMatch(/^ {2}pr /m);
    expect((await runWith(publishRegistry, ['pr', 'watch', '12'])).code).toBe(2);
  });

  it('joins the core rows and the rows of the recipes, each name once', () => {
    const registry = registryWith(() => [rowNamed('ping', 'pong'), rowNamed('echo', 'echo')]);
    expect(namesOf(commandTableFor(registry))).toEqual([...coreNames, 'ping', 'echo']);
  });

  it('gives the hook of each recipe one host object that holds the registry', () => {
    const seen: RecipeHost[] = [];
    const registry = registryWith((host) => {
      seen.push(host);
      return [];
    });
    commandTableFor(registry);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.registry).toBe(registry);
    expect(typeof seen[0]?.locateNode).toBe('function');
    expect(typeof seen[0]?.loadProject).toBe('function');
  });

  it('runs the row of a recipe from the command line', async () => {
    const result = await runWith(registryWith(() => [rowNamed('ping', 'pong')]), ['ping']);
    expect(result).toEqual({ code: 0, out: 'pong\n', err: '' });
  });

  it('lists the row of a recipe in the help of the registry and in the help of the row', async () => {
    const registry = registryWith(() => [rowNamed('ping', 'pong')]);
    expect((await runWith(registry, ['--help'])).out).toMatch(/^ {2}ping {6}Print pong\.$/m);
    expect((await runWith(registry, ['ping', '--help'])).out).toContain('Usage: factory ping');
    expect((await runWith(registry, ['help', 'ping'])).out).toContain('Usage: factory ping');
    expect((await runWith(registry, ['frobnicate'])).err).toMatch(/^ {2}ping {6}Print pong\.$/m);
  });

  it('does not list the row of a recipe in the help of another registry', async () => {
    expect((await runWith(publishRegistry, ['--help'])).out).not.toContain('ping');
  });

  it('keeps the core row, and drops the row of a recipe that has the name of a core row', async () => {
    const registry = registryWith(() => [rowNamed(commands.version, 'taken over')]);
    const table = commandTableFor(registry);
    expect(namesOf(table)).toEqual(coreNames);
    expect(await runWith(registry, [commands.version])).toEqual({ code: 0, out: `${FACTORY_VERSION}\ncommit unknown\n`, err: '' });
  });

  it('keeps the first row when a recipe names a command twice', async () => {
    const registry = registryWith(() => [rowNamed('ping', 'first'), rowNamed('ping', 'second')]);
    expect(namesOf(commandTableFor(registry))).toEqual([...coreNames, 'ping']);
    expect((await runWith(registry, ['ping'])).out).toBe('first\n');
  });

  it('keeps the row of the first recipe when two recipes name the same command', async () => {
    const second: RecipeEntry = { ...publishRecipe, id: 'second', commands: () => [rowNamed('ping', 'second')] };
    const registry: RecipeRegistry = [{ ...publishRecipe, commands: () => [rowNamed('ping', 'first')] }, second];
    expect(namesOf(commandTableFor(registry))).toEqual([...coreNames, 'ping']);
    expect((await runWith(registry, ['ping'])).out).toBe('first\n');
  });

  it('has no row in a recipe of the package with the name of a core row or of another row of a recipe', () => {
    const rows = recipes.flatMap((entry) => entry.commands?.(recipeHostFor(recipes)) ?? []);
    const names = namesOf(rows);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((name) => coreNames.includes(name))).toEqual([]);
    expect(namesOf(commandTable)).toEqual([...coreNames, ...names]);
  });
});

describe('the guard values of a command line', () => {
  /** The guarded node in other letter case: on a volume that tells letter case apart, another folder. */
  const CASE_HOME = '/h/Guarded';
  const CONFIG_FILE = `${GUARDED_HOME}/${files.config}`;

  /** A row that prints the install rules guard value for the guarded node and for another home. */
  const probeRow = (name: string, options: Command['options'], other: string = OTHER_HOME): Command => ({
    name,
    summary: 'A row for the test.',
    usage: `factory ${name}`,
    options,
    run: async (_given, deps) => {
      const text = `${await guardOn(deps, OFF_GUARD, GUARDED_HOME)} ${await guardOn(deps, OFF_GUARD, other)}`;
      return ok({ lines: [{ level: 'text', text }], json: { schema: 'test/v1' }, warnings: [], failed: false });
    },
  });
  const [software] = recipes;
  const registry: RecipeRegistry = [{
    ...software,
    commands: (host) => [
      ...(software.commands?.(host) ?? []),
      probeRow('probe', { [flags.home]: foundHomeOption }),
      probeRow('probe-plain', {}),
      probeRow('probe-case', { [flags.home]: foundHomeOption }, CASE_HOME),
    ],
  }];

  const runProbe = async (argv: readonly string[], deps: Deps) => {
    const sink = captureSink();
    const code = await runCli([...argv], deps, sink, registry);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  it('keeps the test home of the hook in step with the guarded node', () => {
    expect(guardProbe.home).toBe(GUARDED_HOME);
  });

  it.each([
    ['the home flag', ['--home', GUARDED_HOME], '/w'],
    ['the nearest config', [], GUARDED_HOME],
  ])('gives a command that finds its home by %s the values of that home, and every guard on for another home', async (_name, words, cwd) => {
    expect(await runProbe(['probe', ...words], guardedNode({ cwd }))).toEqual({ code: 0, out: 'false true\n', err: '' });
  });

  it('gives every guard on to a command with no home flag, and reads no file for it', async () => {
    const calls: string[] = [];
    const deps = withFsWatch(guardedNode({ cwd: GUARDED_HOME }), (method) => calls.push(method));
    expect(await runProbe(['probe-plain'], deps)).toEqual({ code: 0, out: 'true true\n', err: '' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['a new folder by the home flag, run in the node', ['--home', '/h/new'], GUARDED_HOME, 'true true'],
    ['a new folder inside the node, with no home flag', [], `${GUARDED_HOME}/new`, 'true false'],
    ['the node by the home flag', ['--home', GUARDED_HOME], '/w', 'false false'],
  ])('gives init of %s the values of its home, and every guard on for a folder that is not a node yet', async (_name, words, cwd, shown) => {
    const result = await runProbe(['init', '--name', guardProbe.initName, ...words], guardedNode({ cwd }));
    expect(result).toEqual({ code: 0, out: `${shown}\n`, err: '' });
  });

  it.each(PRE_READ_FAULTS)('gives every guard on to the command and prints nothing more with %s', async (_name, fault) => {
    expect(await runProbe(['probe', '--home', GUARDED_HOME], fault(guardedNode()))).toEqual({ code: 0, out: 'true true\n', err: '' });
  });

  it.each([
    ['a shared file that only the full parse refuses', (deps: FakeDeps): Deps => {
      deps.seed(CONFIG_FILE, `${deps.files.get(CONFIG_FILE) ?? ''}unknown_key: 1\n`);
      return deps;
    }],
    ['a read fault of the node id, for a list entry with another node id', (deps: FakeDeps): Deps => {
      registerRoot(deps, GUARDED_HOME, OTHER_NODE_ID);
      return withFirstConfigReadFault(deps);
    }],
  ])('gives every guard on when the registration check can not read the node id: %s', async (_name, fault) => {
    expect(await runProbe(['probe', '--home', GUARDED_HOME], fault(guardedNode()))).toEqual({ code: 0, out: 'true true\n', err: '' });
  });

  it('gives no effect to a record whose root differs from the home only in letter case', async () => {
    const deps = guardedNode({ os: 'darwin' });
    deps.seed(GUARD_STORE, guardStoreText(sampleConfig().core.node.id, CASE_HOME, [OFF_GUARD], deps.now()));
    expect(await runProbe(['probe', '--home', GUARDED_HOME], deps)).toEqual({ code: 0, out: 'true true\n', err: '' });
  });

  it('gives every guard on to a home that differs from the home of the command only in letter case', async () => {
    expect(await runProbe(['probe-case', '--home', GUARDED_HOME], guardedNode({ os: 'darwin' }))).toEqual({ code: 0, out: 'false true\n', err: '' });
  });

  it('gives the hook the values of the home that FACTORY_HOME names', async () => {
    const result = await runProbe(['hook', guardProbe.event], guardedNode({ env: { FACTORY_HOME: GUARDED_HOME } }));
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(JSON.parse(result.out)).toMatchObject({ hookSpecificOutput: { additionalContext: 'false' } });
  });

  it('gives the hook every guard on, and reads no file for it, with no FACTORY_HOME', async () => {
    const calls: string[] = [];
    const result = await runProbe(['hook', guardProbe.event], withFsWatch(guardedNode({ cwd: GUARDED_HOME }), (method) => calls.push(method)));
    expect(JSON.parse(result.out)).toMatchObject({ hookSpecificOutput: { additionalContext: 'true' } });
    expect(calls).toEqual([]);
  });
});
