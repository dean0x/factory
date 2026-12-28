import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, notReady, usageError, type CliError, type CliResult } from '../../src/cli/errors.js';
import { renderError } from '../../src/cli/output.js';
import { MAX_PROJECTS } from '../../src/commands/init-clone.js';
import { commands, program } from '../../src/names.js';
import { createFakeDeps, type FakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { runDoctor, runInit, runNode, runStart } from '../helpers/package-registry.js';
import { allSourceFiles, callsOf, codeOfExpression, constantsOf, literalsOf, type Constant } from '../helpers/source-scan.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

const SRC = join(__dirname, '..', '..', 'src');
const HOME = '/w/node';
const CLAUDE = `${HOME}/coordinator/CLAUDE.md`;

/** A remedy line names a command by name: it quotes a `factory <command>` form, for example "factory init". */
const NAMES_A_COMMAND = new RegExp(`"${program} (?:${Object.values(commands).join('|')})(?: [^"]*)?"`);

/** A pointer to the command that just ran names no command, so a remedy line does not use one. */
const POINTS_AT_A_COMMAND = /\bthe (?:same )?command\b/i;

/** The error that a result holds. A result that succeeded is a failure of the test. */
const errorOf = (result: CliResult<unknown>): CliError => {
  if (result.ok) throw new Error('expected a refusal, but the command succeeded');
  return result.error;
};

/**
 * The checks of one error with a remedy line: the exit code, one reason line and one remedy line. The text that
 * the command prints holds exactly these two lines.
 */
const expectRemedyLine = (error: CliError, exitCode: number): void => {
  expect(exitCodeOf[error.kind], error.message).toBe(exitCode);
  const remedy = error.hint;
  expect(remedy, `no remedy line for: ${error.message}`).toBeDefined();
  expect(remedy).not.toBe('');
  expect(remedy).not.toContain('\n');
  expect(error.message).not.toContain('\n');
  expect(renderError(error)).toBe(`error: ${error.message}\n${remedy}\n`);
};

/** The checks of one refusal: a remedy line, and every remedy line names a command by name. None says "the same command". */
const expectRemedy = (error: CliError, exitCode: number): void => {
  expectRemedyLine(error, exitCode);
  expect(error.hint, error.message).toMatch(NAMES_A_COMMAND);
  expect(error.hint, error.message).not.toMatch(POINTS_AT_A_COMMAND);
};

/**
 * A node that `init` made, on a fake file system with a fake git and a fake tmux. The commands run on it with the
 * handlers of `runWith`, so a test can change what git tracks.
 */
const makeNode = async (): Promise<FakeDeps> => {
  const { handler } = gitHandler();
  const deps = createFakeDeps({ cwd: '/w', env: { PATH: '/bin', XDG_STATE_HOME: '/state', HOME: '/users/me' }, run: handler });
  const init = await runInit(
    deps,
    {
      home: HOME,
      name: 'demo',
      ownerName: 'Test Owner',
      ownerGithub: undefined,
      projects: [],
      recipe: undefined,
      layer: undefined,
    },
  );
  expect(init.ok).toBe(true);
  deps.seed('/bin/tmux', '');
  deps.seed('/bin/claude', '');
  return deps;
};

/** The deps of a node with git and tmux fakes. */
const runWith = (deps: FakeDeps): FakeDeps => {
  const { handler: gitRun } = gitHandler({ repos: { [HOME]: {} } });
  const { handler: tmuxRun } = tmuxHandler();
  const run: RunHandler = (call) => (call.command === 'git' ? gitRun(call) : tmuxRun(call));
  return { ...deps, run: async (command, args, options) => run({ command, args, cwd: options?.cwd }) };
};

describe('the refusal helper', () => {
  it('gives each kind of error the exit code 1, 2 or 3', () => {
    expect(exitCodeOf).toEqual({ failure: 1, usage: 2, 'not-ready': 3 });
  });

  it('makes a failure of exit 1 with a reason and a remedy line', () => {
    expect(failure('a reason', 'Run "factory doctor".').error).toEqual({ kind: 'failure', message: 'a reason', hint: 'Run "factory doctor".' });
  });

  it('makes a not-ready error of exit 3 with a reason and a remedy line', () => {
    const notReadyError = notReady('a reason', 'Run "factory start".');
    expect(notReadyError.ok).toBe(false);
    expect(notReadyError.error).toEqual({ kind: 'not-ready', message: 'a reason', hint: 'Run "factory start".' });
    expect(exitCodeOf[notReadyError.error.kind]).toBe(3);
    expect(renderError(notReadyError.error)).toBe('error: a reason\nRun "factory start".\n');
  });

  it('does not compile a not-ready error without a remedy line', () => {
    // @ts-expect-error A not-ready error needs a remedy line.
    const notReadyError = notReady('a reason');
    expect(notReadyError.error.kind).toBe('not-ready');
  });

  it('keeps the remedy line of an error of exit 1 or exit 2 optional', () => {
    expect(usageError('a reason').error).toEqual({ kind: 'usage', message: 'a reason' });
    expect(usageError('a reason', 'Run it again.').error).toMatchObject({ hint: 'Run it again.' });
  });

  it('prints the reason and the remedy line, one line each, and finds a command in a remedy line', () => {
    expect(renderError({ kind: 'failure', message: 'a reason', hint: 'Run "factory doctor".' })).toBe(
      'error: a reason\nRun "factory doctor".\n',
    );
    expect(NAMES_A_COMMAND.test('Run "factory init" in the factory folder /w.')).toBe(true);
    expect(NAMES_A_COMMAND.test('Run "factory upgrade --overwrite safety" in a terminal window.')).toBe(true);
    expect(NAMES_A_COMMAND.test('Remove it from git with "git rm --cached x", then run again.')).toBe(false);
    expect(NAMES_A_COMMAND.test('Rename the repo. Then run the same command again.')).toBe(false);
    expect(NAMES_A_COMMAND.test('Fix the problem.')).toBe(false);
  });

  it('finds a pointer to the command that just ran, which a remedy line does not use', () => {
    expect(POINTS_AT_A_COMMAND.test('Rename the repo. Then run the same command again.')).toBe(true);
    expect(POINTS_AT_A_COMMAND.test('Move it away, then run the command again.')).toBe(true);
    expect(POINTS_AT_A_COMMAND.test('Rename the repo. Then run "factory init" again.')).toBe(false);
  });
});

describe('the remedy lines in the source', () => {
  /**
   * The phrases that point at the command that just ran, in a text that a person reads. "The command name" in a role text
   * is no remedy, so only a phrase that tells the person to run a command is a hit.
   */
  const VAGUE_REMEDY = /\bthe same command\b|\bthe command again\b|\b(?:run|rerun|repeat) the command\b/i;

  /** The string literals of src that point at the command that just ran, with the file. */
  const pointersIn = (source: string, path: string): string[] =>
    literalsOf(source)
      .filter((literal) => VAGUE_REMEDY.test(literal))
      .map((literal) => `${relative(SRC, path)}: "${literal}"`);

  it('say "the same command" or "the command again" in no string literal, so each remedy names its command', () => {
    const files = allSourceFiles(SRC);
    expect(files.length).toBeGreaterThan(60);
    expect(files.flatMap((path) => pointersIn(readFileSync(path, 'utf8'), path))).toEqual([]);
  });

  it('finds a pointer in a literal, and leaves a quoted command, a command name and a comment alone', () => {
    const path = join(SRC, 'commands', 'sample.ts');
    expect(pointersIn("const a = 'Move it away, then run the command again.';", path)).toHaveLength(1);
    expect(pointersIn("const a = 'Then run the same command again.';", path)).toHaveLength(1);
    expect(pointersIn("const a = 'Run the command in a terminal window.';", path)).toHaveLength(1);
    expect(pointersIn('const a = `Then run "${x}" again.`;', path)).toEqual([]);
    expect(pointersIn("const a = 'List only the pid and the command name.';", path)).toEqual([]);
    expect(pointersIn("// then run the command again\nconst a = 'plain';", path)).toEqual([]);
  });
});

describe('the remedy line of every error in the source', () => {
  /** A remedy line names a command when it reaches `commandText(` through its own text, a helper or a constant. */
  const BUILDS_A_COMMAND = /\bcommandText\(/;

  /** A remedy line that the call takes from a variable or a property, and builds elsewhere. */
  const IS_A_REFERENCE = /^[A-Za-z_][\w.]*(?:\.join\([^()]*\))?$/;

  const MAX_RESOLVE_DEPTH = 4;

  /** The text of the constants of a file, joined by name. */
  const textsOf = (source: string, only: (constant: Constant) => boolean): Map<string, string> => {
    const texts = new Map<string, string>();
    for (const constant of constantsOf(source).filter(only)) {
      texts.set(constant.name, `${texts.get(constant.name) ?? ''} ${constant.text}`);
    }
    return texts;
  };

  /** True when the code of the expression reaches `commandText(`: the words in its string literals are not code. */
  const namesCommand = (expression: string, known: ReadonlyMap<string, string>, depth = MAX_RESOLVE_DEPTH): boolean => {
    const code = codeOfExpression(expression);
    if (BUILDS_A_COMMAND.test(code)) return true;
    if (depth === 0) return false;
    const names = code.match(/(?<![\w.$])[A-Za-z_]\w*/g) ?? [];
    return names.some((name) => {
      const value = known.get(name);
      return value !== undefined && namesCommand(value, known, depth - 1);
    });
  };

  /** The errors that this sweep checks. A remedy line is optional, and the text of an error without one stays as it is. */
  const ERROR_CALLS: readonly string[] = ['failure', 'usageError'];

  interface Sweep {
    /** The number of calls. */
    readonly calls: number;
    /** The number of calls with a remedy line: the calls that the sweep checks. */
    readonly checked: number;
    /** The calls whose remedy line names no command, or that do not have two arguments. */
    readonly missing: readonly string[];
    /** The calls whose remedy line comes from a variable or a property that holds no command in the same file. */
    readonly forwarded: readonly string[];
  }

  /**
   * Check the remedy line of every error call in the given sources (path to text). A call with a message only is counted and
   * left alone.
   */
  const sweepOf = (sources: ReadonlyMap<string, string>): Sweep => {
    const exported = new Map<string, string>();
    for (const source of sources.values()) {
      for (const [name, text] of textsOf(source, (constant) => constant.exported)) {
        exported.set(name, `${exported.get(name) ?? ''} ${text}`);
      }
    }
    const missing: string[] = [];
    const forwarded: string[] = [];
    let calls = 0;
    let checked = 0;
    for (const [path, source] of sources) {
      const known = new Map([...exported, ...textsOf(source, () => true)]);
      for (const args of ERROR_CALLS.flatMap((name) => callsOf(source, name))) {
        calls += 1;
        if (args.length === 1) continue;
        checked += 1;
        const remedy = args[1] ?? '';
        const place = `${path}: ${remedy}`;
        if (args.length !== 2) missing.push(`${path}: ${args.length} arguments`);
        else if (namesCommand(remedy, known)) continue;
        else if (IS_A_REFERENCE.test(remedy)) forwarded.push(place);
        else missing.push(place);
      }
    }
    return { calls, checked, missing, forwarded };
  };

  const sweepOfOne = (source: string): Sweep => sweepOf(new Map([['sample.ts', source]]));

  const sourcesOfSrc = (): ReadonlyMap<string, string> =>
    new Map(allSourceFiles(SRC).map((path) => [relative(SRC, path), readFileSync(path, 'utf8')]));

  it('names a command in each remedy line of the errors of src, and leaves an error with a message only alone', () => {
    const sweep = sweepOf(sourcesOfSrc());
    expect(sweep.calls).toBeGreaterThanOrEqual(500);
    expect(sweep.checked).toBeGreaterThanOrEqual(250);
    expect(sweep.missing).toEqual([]);
    // The file of the call does not build these remedy lines. Add a new one here on purpose. A remedy line about a key or a flag
    // names no command, because more than one command takes it.
    expect([...sweep.forwarded].sort()).toEqual([
      'board/doc-folders.ts: DOC_FOLDER_REMEDY',
      'board/doc-folders.ts: DOC_FOLDER_REMEDY',
      'board/local.ts: DOC_FOLDER_REMEDY',
      'migrate/inspect.ts: state.hint',
      'upgrade/merge-store.ts: hint',
      'workers/dismiss.ts: stop.remedy',
      'workers/usage-target.ts: usageOptionHints.dataDir',
      'workers/usage-target.ts: usageOptionHints.program',
    ]);
  });

  it('accepts a command, an overwrite command, and the helpers and constants that build one', () => {
    const accepted = [
      'failure(`a reason`, `Then run "${commandText(commands.init)}" again.`);',
      'export const overwriteCommand = (block: string): string => `${commandText(commands.upgrade)} ${block}`;\nusageError(`a reason`, `Run "${overwriteCommand(name)}" to add it.`);',
      'const terminalRemedy = (): string => `Run "${commandText(commands.init)}" in a terminal window.`;\nfailure(`a`, terminalRemedy());',
      'export const REMOVE_REMEDY = `Run "${commandText(commands.doctor)}".`;\nusageError(`a`, REMOVE_REMEDY);',
      'export const TRACKED_CAP_REMEDY = `then run "${commandText(commands.init)}" again.`;\nfailure(`a`, TRACKED_CAP_REMEDY);',
      'const again = (command: CommandName): string => `then run "${commandText(command)}" again.`;\nusageError(`a`, `Move it. ${again(command)}`);',
      'const remedy = `Run "${commandText(commands.init)}" first.`;\nfailure(`a`, remedy);',
      'const check = (remedy: string = LINK_REMEDY) => usageError(`a`, remedy);\nconst LINK_REMEDY = `Run "${commandText(commands.doctor)}".`;',
    ];
    for (const source of accepted) expect(sweepOfOne(source), source).toMatchObject({ checked: 1, missing: [], forwarded: [] });
  });

  it('does not count a call that only a comment holds', () => {
    expect(sweepOfOne("// failure('a', 'b');\n/* failure('a', 'b') */\nconst a = 1;").calls).toBe(0);
  });

  it('finds a remedy line with no command in a failure and in a usage error', () => {
    expect(sweepOfOne("failure('a reason', 'Check the flags.');").missing).toHaveLength(1);
    expect(sweepOfOne('usageError(`a ${f(1, 2)} reason`, `Pass ${flagText(flags.name)} ID.`);').missing).toHaveLength(1);
    expect(sweepOfOne("failure('a reason', 'Fix it.', 'extra');").missing).toEqual(['sample.ts: 3 arguments']);
  });

  it('finds a remedy line of an error that comes from a variable or a property, or that a constant holds with no command', () => {
    expect(sweepOfOne('usageError(`a`, problem.remedy);').forwarded).toEqual(['sample.ts: problem.remedy']);
    expect(sweepOfOne("const REMEDY = 'Fix it.';\nfailure(`a`, REMEDY);").forwarded).toEqual(['sample.ts: REMEDY']);
  });

  it('counts an error with a message only, and does not check it', () => {
    const sweep = sweepOfOne("failure('a reason');\nusageError(`a ${x} reason`);");
    expect(sweep).toMatchObject({ calls: 2, checked: 0, missing: [], forwarded: [] });
  });
});

describe('stops of start', () => {
  const start = (deps: FakeDeps) => runStart(runWith(deps), { home: HOME, dryRun: true });

  it('prints one remedy line that names a command for markers that do not parse (exit 1)', async () => {
    const deps = await makeNode();
    deps.seed(CLAUDE, '<!-- factory:begin coordinator v2 sha256=zz -->\n');
    expectRemedy(errorOf(await start(deps)), 1);
  });
});

describe('stops of init', () => {
  const options = (overrides: Partial<Parameters<typeof runInit>[1]>): Parameters<typeof runInit>[1] => ({
    home: '/w/fresh',
    name: undefined,
    ownerName: 'Test Owner',
    ownerGithub: undefined,
    projects: [],
    recipe: undefined,
    layer: undefined,
    ...overrides,
  });
  const initDeps = (environment: Record<string, string | undefined> = {}): FakeDeps => {
    const { handler } = gitHandler({ gh: 'some-login' });
    return createFakeDeps({
      cwd: '/w',
      env: { XDG_STATE_HOME: '/state', HOME: '/users/me', ...environment },
      run: handler,
    });
  };

  it.each(['coordinator', 'work-copies'])(
    'prints one remedy line that names a command for a project folder name that the root keeps (%s, exit 2)',
    async (name) => {
      const result = await runInit(initDeps(), options({ projects: [`https://example.com/acme/${name}.git`] }));
      expectRemedy(errorOf(result), 2);
    },
  );

  it('prints one remedy line that names a command for a project path that is not the top folder of a work tree (exit 2)', async () => {
    const result = await runInit(initDeps(), options({ projects: ['/w/not-a-tree'] }));
    const error = errorOf(result);
    expect(error.message).toBe('/w/not-a-tree is not the top folder of a git work tree');
    expectRemedy(error, 2);
    expect(error.hint).toContain(`Then run "${program} ${commands.init}" again.`);
  });

  it('prints one remedy line that names a command for more projects than the limit (exit 2)', async () => {
    const projects = Array.from({ length: MAX_PROJECTS + 1 }, (_, i) => `https://example.com/acme/p${i}.git`);
    const error = errorOf(await runInit(initDeps(), options({ projects })));
    expect(error.message).toBe(`at most ${MAX_PROJECTS} projects are allowed`);
    expectRemedy(error, 2);
    expect(error.hint).toContain(`Then run "${program} ${commands.init}" again.`);
  });

  it('prints one remedy line that names a command for a folder that holds a local file already (exit 1)', async () => {
    const deps = initDeps();
    deps.seed('/w/fresh/factory.local.yaml', 'schema: 1\n');
    const error = errorOf(await runInit(deps, options({})));
    expect(error.message).toBe('factory.local.yaml already exists in /w/fresh');
    expectRemedy(error, 1);
    expect(error.hint).toContain(`Then run "${program} ${commands.init}" again.`);
  });

  it('prints one remedy line that names a command for a folder that holds a state folder already (exit 1)', async () => {
    const deps = initDeps();
    deps.seedDir('/w/fresh/.factory');
    const error = errorOf(await runInit(deps, options({})));
    expect(error.message).toBe('.factory already exists in /w/fresh');
    expectRemedy(error, 1);
    expect(error.hint).toContain(`Then run "${program} ${commands.init}" again.`);
  });

  it('prints one remedy line that names a command for a folder name that makes no project id (exit 2)', async () => {
    const { handler } = gitHandler({ gh: 'some-login', repos: { '/w/_': {} } });
    const deps = createFakeDeps({ cwd: '/w', env: { XDG_STATE_HOME: '/state', HOME: '/users/me' }, run: handler });
    const error = errorOf(await runInit(deps, options({ projects: ['/w/_'] })));
    expect(error.message).toContain('cannot make a project id from the folder name _');
    expectRemedy(error, 2);
    expect(error.hint).toBe(
      `Rename the folder to a name with a letter from A to Z or a digit. Then run "${program} ${commands.init}" again.`,
    );
  });
});

describe('the home that a command locates (exit 1)', () => {
  it.each([
    ['doctor', commands.doctor, (deps: FakeDeps, home: string) => runDoctor(deps, { home })],
    ['node', commands.node, (deps: FakeDeps, home: string) => runNode(deps, { home, words: ['children'] })],
  ])('prints one remedy line that names %s for a home that is a file, and for a home that is not there', async (_name, command, run) => {
    const deps = await makeNode();
    deps.seed('/w/file', 'x');
    for (const home of ['/w/file', '/w/none']) {
      const error = errorOf(await run(runWith(deps), home));
      expect(error.message).toBe(`${home} is not a folder`);
      expectRemedy(error, 1);
      expect(error.hint).toBe(`Run "${program} ${command}" again with --home DIR to choose a folder.`);
    }
  });
});
