import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { InitOptions } from '../../src/commands/init.js';
import { renderConfig } from '../../src/config/render.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { ok } from '../../src/core/result.js';
import { env, guardKeys, stateGuard, trackedFiles } from '../../src/names.js';
import { guardHookText } from '../../src/state/guard.js';
import {
  createFakeDeps,
  exited,
  FAKE_PROGRAM_ARGV,
  registerRoot,
  withFailingWrites,
  type FakeDeps,
  type FakeOptions,
} from '../helpers/fake-deps.js';
import { gitHandler, type GitFixture } from '../helpers/git-fake.js';
import { loadConfig, runInit, runStart } from '../helpers/package-registry.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

const ROOT = '/w/recv';
const ENV = { XDG_STATE_HOME: '/state', HOME: '/users/me' };
const INDEX = '/state/factory/homes.json';
const ACCEPTANCES = '/state/factory/setup-acceptances.json';
const RECORDS = '/state/factory/owner-records.json';
const COORDINATOR_TEXT = 'Read the board first.\n';
const WORKER_TEXT = 'Keep the diff small.\n';
const SETUP_FILES = {
  'setup/coordinator.md': COORDINATOR_TEXT,
  'setup/roles/worker.md': WORKER_TEXT,
} as const;
const TRACKED_SETUP = ['.gitignore', 'factory.yaml', ...Object.keys(SETUP_FILES)];
const terminal = { stdinIsTTY: true, stdoutIsTTY: true };
const IN_SESSION = { ...ENV, [env.session]: 'demo' };

const options = (extra: Partial<InitOptions> = {}): InitOptions => ({
  home: ROOT,
  name: undefined,
  ownerName: 'Test Owner',
  ownerGithub: undefined,
  projects: [],
  yes: false,
  recipe: undefined,
  layer: undefined,
  ...extra,
});

type Prompt = NonNullable<FakeOptions['prompt']>;

/** The start of the text that shows a change of the hook settings. */
const HOOK_CHANGE = 'This changes the settings of Claude Code';
const HOOK_FILE = `${ROOT}/coordinator/.claude/settings.local.json`;

/** A person at the terminal. Every question gets its default. */
const person =
  (asked: string[] = []): Prompt =>
  (question) => {
    asked.push(question);
    return ok('');
  };

interface Received {
  /** The text of `factory.yaml`. Default: the sample config. */
  readonly config?: FactoryConfig;
  /** The files that the root repo tracks. Default: the gitignore, `factory.yaml` and the two setup texts. */
  readonly tracked?: readonly string[];
  /** The text of each file by its path below the root. A tracked path with no text gets a short text. */
  readonly texts?: Readonly<Record<string, string>>;
  readonly fixture?: GitFixture;
}

const received = (made: Received = {}, extra: FakeOptions = {}) => {
  const tracked = made.tracked ?? TRACKED_SETUP;
  const { handler, log } = gitHandler({
    repos: { [ROOT]: {} },
    tracked: { [ROOT]: tracked },
    ...made.fixture,
  });
  const deps = createFakeDeps({ cwd: ROOT, run: handler, env: ENV, ...extra });
  deps.seedDir(ROOT);
  deps.seed(`${ROOT}/factory.yaml`, renderConfig(made.config ?? sampleConfig()).shared);
  deps.seed(`${ROOT}/.gitignore`, '/*\n!/factory.yaml\n');
  const texts: Record<string, string> = { ...SETUP_FILES, ...made.texts };
  for (const path of tracked) {
    // The local file is tracked but not in the work tree, so the folder holds no local file and counts as received.
    if (path === 'factory.yaml' || path === '.gitignore' || path === 'factory.local.yaml') continue;
    deps.seed(`${ROOT}/${path}`, texts[path] ?? `${path}\n`);
  }
  return { deps, log };
};

const snapshot = (deps: FakeDeps): string => JSON.stringify([[...deps.files.entries()].sort(), [...deps.dirs].sort()]);

const messageOf = (result: { ok: boolean; error?: { message: string; hint?: string } }): string =>
  `${result.error?.message ?? ''} ${result.error?.hint ?? ''}`;

const linesOf = (result: Awaited<ReturnType<typeof runInit>>): string =>
  result.ok ? result.value.lines.map((line) => line.text).join('\n') : '';

const indexOf = (deps: FakeDeps): { homes: { home: string; id: string; projects: string[]; origin?: string }[] } =>
  JSON.parse(deps.files.get(INDEX) ?? '{"homes":[]}') as never;

const coordinatorText = (deps: FakeDeps): string => deps.files.get(`${ROOT}/coordinator/CLAUDE.md`) ?? '';

/** The same deps, with a tmux that answers. */
const withTmux = (deps: FakeDeps): FakeDeps => {
  const { handler } = tmuxHandler();
  return {
    ...deps,
    run: async (command, args, runOptions) =>
      command === 'tmux' ? handler({ command, args, cwd: runOptions?.cwd }) : deps.run(command, args, runOptions),
  };
};

describe('init: the keys and the store of an earlier version in a received factory', () => {
  const store = '/state/factory/guard-records.json';

  it('ignores the old key of the shared file, keeps the file as it is, and writes no such key into the local file', async () => {
    const sample = sampleConfig();
    const old = { path: [guardKeys.shared], value: { proxy: 'on', gone: 3 } } as const;
    const { deps } = received({ config: { ...sample, ignored: { shared: [old], local: [] } } }, terminal);
    const shared = deps.files.get(`${ROOT}/factory.yaml`);
    expect(shared).toContain('gone: 3');
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(deps.files.get(`${ROOT}/factory.yaml`)).toBe(shared);
    const local = deps.files.get(`${ROOT}/factory.local.yaml`) ?? '';
    for (const key of Object.values(guardKeys)) expect(local).not.toContain(`${key}:`);
    expect(deps.files.has(store)).toBe(false);
  });

  it.each([
    ['a store that holds a record of the folder', JSON.stringify({ schema: 1, records: [{ node: 'demo', root: ROOT, prefix: null, values: {} }] })],
    ['a store that does not match its schema', '{}'],
  ])('registers the folder, also in a second run, and leaves the file as it is with %s', async (_name, before) => {
    const { deps } = received();
    deps.seed(store, before);
    const first = await runInit(deps, options({ yes: true }));
    expect(first.ok, messageOf(first)).toBe(true);
    const second = await runInit(deps, options({ yes: true, ownerName: undefined }));
    expect(second.ok, messageOf(second)).toBe(true);
    expect(deps.files.get(store)).toBe(before);
  });
});

describe('init: a received factory', () => {
  it('registers the root without the check for a new home, and writes only the files of this machine', async () => {
    const { deps, log } = received({}, terminal);
    const before = new Map(deps.files);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok).toBe(true);
    for (const path of ['factory.yaml', '.gitignore', 'setup/coordinator.md', 'setup/roles/worker.md']) {
      expect(deps.files.get(`${ROOT}/${path}`)).toBe(before.get(`${ROOT}/${path}`));
    }
    expect(deps.files.has(`${ROOT}/factory.local.yaml`)).toBe(true);
    expect(deps.modes.get(`${ROOT}/factory.local.yaml`)).toBe(0o600);
    expect(deps.files.has(`${ROOT}/.factory/node.json`)).toBe(true);
    expect(coordinatorText(deps)).toContain('factory:');
    // The root repo is there already: init makes no repo and no commit in it.
    expect(log.calls.filter((call) => call.args[1] === ROOT && ['init', 'add', 'commit'].includes(call.args[2] ?? ''))).toEqual([]);
  });

  it('seeds the board of a received factory with the queue key of its recipe', async () => {
    const { deps } = received({}, terminal);
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    const board = JSON.parse(deps.files.get(`${ROOT}/.factory/board.json`) ?? 'null') as Record<string, unknown>;
    expect(board).toEqual({ merge: [], items: [], tracks: [] });
  });

  it('writes the delete guard into the state repo that it makes, with the setting for the final path', async () => {
    const { deps, log } = received({}, terminal);
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    const guard = `${ROOT}/.factory/.git/${stateGuard.folder}`;
    const text = guardHookText(FAKE_PROGRAM_ARGV);
    for (const name of stateGuard.hookFiles) {
      expect(deps.files.get(`${guard}/${name}`)).toBe(text.ok ? text.value : null);
      expect(deps.modes.get(`${guard}/${name}`)).toBe(0o755);
    }
    expect(log.commands()).toContain(`config -- core.hooksPath ${guard}`);
  });

  it('makes the state folder without a guard, and warns with the cause, when the guard can not be written', async () => {
    const { deps } = received({}, { ...terminal, programArgv: [] });
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok).toBe(true);
    expect(result.ok ? result.value.warnings : []).toEqual(
      expect.arrayContaining([expect.stringContaining('can not write it: factory does not know the absolute path of its own program')]),
    );
    expect(deps.files.has(INDEX)).toBe(true);
    expect(deps.files.has(`${ROOT}/.factory/node.json`)).toBe(true);
    expect([...deps.files.keys()].some((path) => path.includes(stateGuard.folder))).toBe(false);
  });

  it.each([['own'], ['received'], [undefined]])('keeps the origin %s of an old entry of the folder in the factory list', async (origin) => {
    const { deps } = received({}, terminal);
    registerRoot(deps, ROOT, 'old', [], origin);
    deps.files.delete(`${ROOT}/.factory/node.json`);
    deps.dirs.delete(`${ROOT}/.factory`);
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    expect(indexOf(deps).homes).toEqual([
      { home: ROOT, id: 'demo', projects: [`${ROOT}/web`], ...(origin === undefined ? {} : { origin }) },
    ]);
  });

  it('asks only the owner fields on a terminal window, and lists the repos before the first answer', async () => {
    const asked: string[] = [];
    const { deps } = received({ tracked: ['.gitignore', 'factory.yaml'] }, { ...terminal, prompt: person(asked) });
    const result = await runInit(deps, options({ ownerName: undefined }));
    expect(result.ok).toBe(true);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain('Your name');
    expect(asked[0]).toContain('https://github.com/acme/web.git');
    expect(asked[1]).toContain('Your GitHub login');
  });

  it('takes the answers for the owner fields into the local file', async () => {
    const answers = ['Dana Doe', 'dana-doe', '', ''];
    const { deps } = received({ tracked: ['.gitignore', 'factory.yaml'] }, { ...terminal, prompt: () => ok(answers.shift() ?? '') });
    expect((await runInit(deps, options({ ownerName: undefined }))).ok).toBe(true);
    const local = deps.files.get(`${ROOT}/factory.local.yaml`) ?? '';
    expect(local).toContain('Dana Doe');
    expect(local).toContain('dana-doe');
  });

  it('asks for a name again after an answer that is not valid, and stops with exit 2 after three of them', async () => {
    const { deps } = received({ tracked: ['.gitignore', 'factory.yaml'] }, { ...terminal, prompt: () => ok('x'.repeat(200)) });
    const before = snapshot(deps);
    const result = await runInit(deps, options({ ownerName: undefined }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(deps.prompts).toHaveLength(3);
    expect(snapshot(deps)).toBe(before);
  });

  it('writes nothing and exits 2 with no terminal window and no yes flag', async () => {
    const { deps } = received();
    const before = snapshot(deps);
    const result = await runInit(deps, options());
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(deps.prompts).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('takes the owner defaults from the git identity with the yes flag, and asks nothing about them', async () => {
    const { deps } = received({ tracked: ['.gitignore', 'factory.yaml'], fixture: { userName: 'Git Person', gh: 'git-person' } });
    expect((await runInit(deps, options({ yes: true, ownerName: undefined }))).ok).toBe(true);
    const local = deps.files.get(`${ROOT}/factory.local.yaml`) ?? '';
    expect(local).toContain('Git Person');
    expect(local).toContain('git-person');
    expect(deps.prompts).toEqual([]);
  });

  it('refuses a flag that names a value of a new root, with exit 2 and no file', async () => {
    const { deps } = received();
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true, layer: '2', projects: ['https://host/acme/api.git'] }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(messageOf(result)).toContain('--layer');
    expect(messageOf(result)).toContain('--project');
    expect(snapshot(deps)).toBe(before);
  });
});

describe('init: a received factory in a factory session', () => {
  it('registers with the yes flag, and asks nothing', async () => {
    const { deps } = received({}, { ...terminal, env: IN_SESSION, prompt: () => ok('n') });
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    expect(deps.prompts).toEqual([]);
    expect(indexOf(deps).homes).toEqual([expect.objectContaining({ home: ROOT, id: 'demo' })]);
  });

  it('asks on a terminal window, and exits 2 with no terminal window and no yes flag', async () => {
    const asked: string[] = [];
    const onTerminal = received({}, { ...terminal, env: IN_SESSION, prompt: person(asked) });
    expect((await runInit(onTerminal.deps, options())).ok).toBe(true);
    expect(asked).not.toEqual([]);
    const { deps } = received({}, { env: IN_SESSION });
    const before = snapshot(deps);
    expect(await runInit(deps, options())).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(snapshot(deps)).toBe(before);
  });
});

describe('init: what a received factory shows before the first clone', () => {
  it('lists each repo with its URL, the node id and the shared model, effort and limits, also with the yes flag', async () => {
    const { deps } = received({}, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok).toBe(true);
    const text = linesOf(result);
    expect(text).toContain('web: https://github.com/acme/web.git');
    expect(text).toContain('id: demo');
    expect(text).toContain('model default');
    expect(text).toContain('effort high');
    expect(text).toContain('context_max_pct 40');
  });

  it('warns when another root of the factory list has the same node id', async () => {
    const { deps } = received({}, terminal);
    registerRoot(deps, '/w/elsewhere', 'demo');
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok && result.value.warnings.join('\n')).toContain('/w/elsewhere');
  });

  it('gives no warning for the root itself', async () => {
    const { deps } = received({}, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok && result.value.warnings).toEqual([]);
  });
});

describe('init: the files that a received root tracks', () => {
  const PRIVATE = 'tracks files that must stay on this machine';

  it.each([
    ['the local file', 'factory.local.yaml', PRIVATE],
    ['a path in the state folder', '.factory/node.json', PRIVATE],
    ['a path in the coordinator folder', 'coordinator/CLAUDE.md', PRIVATE],
    ['a path in the coordinator folder in another letter case', 'Coordinator/CLAUDE.md', PRIVATE],
    ['a path in a project folder', 'web/CLAUDE.md', 'in a project folder'],
  ])('registers the root and warns with the file and the remedy, for %s', async (_name, path, problem) => {
    // The paths are only in the list of git, as after a delete in the folder.
    const { deps } = received({ fixture: { tracked: { [ROOT]: [...TRACKED_SETUP, path] } } }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    const warnings = result.ok ? result.value.warnings.filter((text) => text.includes(problem)) : [];
    expect(warnings).toEqual([expect.stringContaining(path)]);
    expect(warnings[0]).toContain('git rm --cached');
    expect(result.ok && result.value.json['warnings']).toEqual(expect.arrayContaining(warnings));
    expect(indexOf(deps).homes).toEqual([expect.objectContaining({ home: ROOT, id: 'demo' })]);
  });

  it.each([
    ['a folder', (deps: FakeDeps) => deps.seedDir(`${ROOT}/.factory`)],
    ['a file', (deps: FakeDeps) => deps.seed(`${ROOT}/.factory`, 'x')],
  ])('stops with exit 1 when the state path exists as %s, and changes nothing', async (_name, prepare) => {
    const { deps } = received({}, terminal);
    prepare(deps);
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(messageOf(result)).toContain('Move .factory away');
    expect(snapshot(deps)).toBe(before);
  });

  it('stops with exit 4 when the state path is a link', async () => {
    const { deps } = received({}, { ...terminal, links: { [`${ROOT}/.factory`]: '/elsewhere' } });
    const before = snapshot(deps);
    expect(await runInit(deps, options({ yes: true }))).toMatchObject({ ok: false, error: { kind: 'safety' } });
    expect(snapshot(deps)).toBe(before);
  });

  it('stops with exit 1 and names the step when the coordinator file of the sender holds the blocks already, and keeps the file', async () => {
    const sender = received({}, terminal);
    expect((await runInit(sender.deps, options({ yes: true }))).ok).toBe(true);
    const { deps } = received({}, terminal);
    deps.seed(`${ROOT}/coordinator/CLAUDE.md`, coordinatorText(sender.deps));
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(messageOf(result)).toContain('CLAUDE.md already holds the block ');
    expect(messageOf(result)).toContain('Move coordinator/CLAUDE.md away');
    expect(snapshot(deps)).toBe(before);
  });

  it('makes no git change in a state folder that is not the top of its own work tree, and undoes its work', async () => {
    const { handler, log } = gitHandler({ repos: { [ROOT]: {} }, tracked: { [ROOT]: TRACKED_SETUP } });
    // The command that makes the repo of the state folder works, but the folder is not a work tree of its own.
    const run: typeof handler = (call) => (call.args[2] === 'init' && call.args[1] !== ROOT ? exited(0) : handler(call));
    const deps = createFakeDeps({ cwd: ROOT, run, env: ENV, ...terminal });
    deps.seedDir(ROOT);
    deps.seed(`${ROOT}/factory.yaml`, renderConfig(sampleConfig()).shared);
    for (const [path, text] of Object.entries(SETUP_FILES)) deps.seed(`${ROOT}/${path}`, text);
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
    expect(messageOf(result)).toContain('top folder of a git work tree');
    expect(log.commands().some((line) => line.startsWith('add ') || line.includes('commit'))).toBe(false);
    expect(snapshot(deps)).toBe(before);
  });

  it('registers a folder with no git repo, and says that the check of the tracked files did not run', async () => {
    const { deps } = received({ fixture: { repos: {} } }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(result.ok && result.value.warnings).toEqual([`not checked: git cannot list the files that git tracks in ${ROOT}.`]);
    expect(indexOf(deps).homes).toEqual([expect.objectContaining({ home: ROOT, id: 'demo' })]);
  });

  it('warns when git cannot list the files, and never reads the failure as an empty list', async () => {
    const { deps } = received({ fixture: { lsFilesExit: 128 } }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok && result.value.warnings).toEqual([expect.stringContaining('cannot list the tracked files')]);
  });
});

describe('init: the ignore rules of a received root', () => {
  const ignoring = (ignored: readonly string[]) => ({ fixture: { ignored: { [ROOT]: ignored } } });
  const ALL = ['factory.local.yaml', '.factory/node.json', 'coordinator/CLAUDE.md', 'web/CLAUDE.md'];

  const NEXT_START = 'The next "factory start" adds the missing lines to .gitignore.';

  it.each([
    ['the local file', ALL.filter((path) => path !== 'factory.local.yaml'), 'factory.local.yaml'],
    ['the state folder', ALL.filter((path) => path !== '.factory/node.json'), '.factory/'],
    ['the coordinator folder', ALL.filter((path) => path !== 'coordinator/CLAUDE.md'), 'coordinator/'],
    ['a project folder', ALL.filter((path) => path !== 'web/CLAUDE.md'), 'web/'],
  ])('registers the root, warns with the line and the next start, and keeps the ignore file, when git does not ignore %s', async (_name, ignored, line) => {
    const { deps } = received(ignoring([...ignored, 'work-copies/probe']), terminal);
    const before = deps.files.get(`${ROOT}/.gitignore`);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(result.ok && result.value.warnings).toEqual([expect.stringMatching(/^git does not ignore /)]);
    expect(result.ok && result.value.warnings[0]).toContain(line);
    expect(result.ok && result.value.warnings[0]).toContain(NEXT_START);
    expect(deps.files.get(`${ROOT}/.gitignore`)).toBe(before);
    expect(indexOf(deps).homes).toEqual([expect.objectContaining({ home: ROOT, id: 'demo' })]);
  });

  it('warns when the ignore check fails, and never reads the failure as "ignored"', async () => {
    const { deps } = received({ fixture: { checkIgnoreExit: 128 } }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok && result.value.warnings).toEqual([expect.stringContaining('cannot check the ignore rules')]);
  });
});

describe('init: links and caps in the tracked set of a received root', () => {
  it.each([
    ['a tracked link named CLAUDE.md', 'CLAUDE.md', { [`${ROOT}/CLAUDE.md`]: '/elsewhere/file' }],
    ['a tracked link to a folder', 'docs', { [`${ROOT}/docs`]: '/elsewhere' }],
  ])('registers the root, warns with the path and leaves the target alone, for %s', async (_name, path, links) => {
    const { deps } = received({ fixture: { tracked: { [ROOT]: [...TRACKED_SETUP, path] } } }, { ...terminal, links });
    deps.seed('/elsewhere/file', 'text of another folder\n');
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(result.ok && result.value.warnings.join('\n')).toContain(path);
    expect([...deps.files].filter(([file]) => file.startsWith('/elsewhere'))).toEqual([['/elsewhere/file', 'text of another folder\n']]);
    expect(indexOf(deps).homes).toEqual([expect.objectContaining({ home: ROOT, id: 'demo' })]);
  });

  it('stops with exit 4 and writes nothing when factory.yaml is a link', async () => {
    const { deps } = received({}, { ...terminal, links: { [`${ROOT}/factory.yaml`]: '/elsewhere/factory.yaml' } });
    deps.seed('/elsewhere/factory.yaml', renderConfig(sampleConfig()).shared);
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
    expect(messageOf(result)).toContain('factory.yaml is a link');
    expect(snapshot(deps)).toBe(before);
  });

  it('registers the root and warns with the cap when the tracked list is over its cap by one', async () => {
    const many = Array.from({ length: trackedFiles.maxCount - TRACKED_SETUP.length + 1 }, (_value, index) => `data/file-${index}.txt`);
    const { deps } = received({ tracked: [...TRACKED_SETUP, ...many] }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(result.ok && result.value.warnings.join('\n')).toContain(`more than ${trackedFiles.maxCount} files`);
  });

  it('registers a root when the tracked list is exactly at its cap', async () => {
    const extra = Array.from({ length: trackedFiles.maxCount - TRACKED_SETUP.length }, (_value, index) => `data/file-${index}.txt`);
    const { deps } = received({ tracked: [...TRACKED_SETUP, ...extra] }, { ...terminal, prompt: person() });
    const result = await runInit(deps, options());
    expect(result.ok).toBe(true);
  });

});

describe('init: the setup text and the tracked files of a received root', () => {
  const LISTED = [...TRACKED_SETUP, 'CLAUDE.md', '.claude/settings.json', 'scripts/run.sh'];

  it.each([
    ['with the yes flag and no terminal window', {}, true],
    ['on a terminal window', { ...terminal, prompt: () => ok('') }, false],
  ])('registers the root, renders the setup text and asks nothing about the files %s', async (_name, extra, yes) => {
    const { deps } = received({ tracked: LISTED }, extra);
    const result = await runInit(deps, options({ yes }));
    expect(result.ok).toBe(true);
    expect(deps.prompts.filter((question) => question.includes('CLAUDE.md') || question.includes(COORDINATOR_TEXT.trim()))).toEqual([]);
    expect(indexOf(deps).homes).toEqual([{ home: ROOT, id: 'demo', projects: [`${ROOT}/web`] }]);
    expect(coordinatorText(deps)).toContain(COORDINATOR_TEXT.trim());
    expect(deps.files.get(`${ROOT}/.factory/roles/worker.md`)).toContain(WORKER_TEXT.trim());
    expect(deps.files.has(ACCEPTANCES)).toBe(false);
    expect(result.ok && Object.keys(result.value.json)).not.toContain('accepted');
    expect(deps.attached).toEqual([]);
  });

  it('writes no store of an earlier version, and keeps the bytes of the stores that are there', async () => {
    const plain = received();
    expect((await runInit(plain.deps, options({ yes: true }))).ok).toBe(true);
    expect(plain.deps.files.has(RECORDS)).toBe(false);
    const { deps } = received();
    deps.seed(RECORDS, '{"schema":1,"records":[]}\n');
    deps.seed(ACCEPTANCES, 'not json');
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    expect(deps.files.get(RECORDS)).toBe('{"schema":1,"records":[]}\n');
    expect(deps.files.get(ACCEPTANCES)).toBe('not json');
  });

  it('exits 1 and writes nothing for a setup file with a block marker, and names the file', async () => {
    const { deps } = received({ texts: { 'setup/coordinator.md': '<!-- factory:begin coordinator v1 sha256=abc -->\n' } });
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(messageOf(result)).toContain('setup/coordinator.md holds a line that starts a managed block');
    expect(snapshot(deps)).toBe(before);
  });

  it('warns that a layer 3 node has no role template and names the context block', async () => {
    const base = sampleConfig();
    const { deps } = received({ config: { ...base, core: { ...base.core, node: { ...base.core.node, layer: 3 } } } });
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok && result.value.warnings).toContain(
      'Layer 3 has no role template: CLAUDE.md holds the context block.',
    );
  });

  it('keeps the limits of the sender, and start --dry-run launches with the model of the sender', async () => {
    const base = sampleConfig();
    const sender: FactoryConfig = {
      ...base,
      core: {
        ...base.core,
        session: { ...base.core.session, model: 'opus' },
        limits: { ...base.core.limits, context_prepare_pct: 33, context_max_pct: 55 },
      },
    };
    const { deps } = received({ config: sender }, { env: { ...ENV, PATH: '/bin' } });
    deps.seed('/bin/tmux', '');
    deps.seed('/bin/claude', '');
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    expect(await loadConfig(deps, ROOT)).toMatchObject({
      ok: true, value: { core: { limits: { context_prepare_pct: 33, context_max_pct: 55 } } },
    });
    const dry = await runStart(withTmux(deps), { home: ROOT, dryRun: true });
    expect(dry.ok).toBe(true);
    const calls = dry.ok ? (dry.value.json['calls'] as string[]) : [];
    expect(calls.find((line) => line.includes('new-session')) ?? '').toContain('--model opus');
  });

  it.each([1, 2])('keeps the state after %i failed writes of the factory list', async (attempts) => {
    const { deps } = received();
    const kept = `${ROOT}/.factory.kept-`;
    const before = [...deps.files];
    for (let i = 1; i <= attempts; i += 1) {
      const result = await runInit(withFailingWrites(deps, (path) => path === INDEX), options({ yes: true }));
      expect(result).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringContaining(`${kept}${i}/state`) } });
      expect(deps.files.has(`${kept}${i}/state/node.json`)).toBe(true);
    }
    expect([...deps.files].filter(([path]) => !path.startsWith(kept))).toEqual(before);
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
  });
});

describe('init: the hook settings of a received factory', () => {
  const settingsOf = (deps: FakeDeps): unknown => JSON.parse(deps.files.get(HOOK_FILE) ?? 'null');

  it.each([false, true])('writes the shared config value %s over the other boolean, and shows the old value', async (idle) => {
    const base = sampleConfig();
    const config = { ...base, core: { ...base.core, session: { ...base.core.session, idle_compaction: idle } } };
    const { deps } = received({ config });
    deps.seed(HOOK_FILE, JSON.stringify({ ...ownSettingsEntries, idleCompaction: !idle }));
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    expect(deps.warned.filter((text) => text.startsWith(HOOK_CHANGE))).toEqual([
      `This changes the settings of Claude Code in ${HOOK_FILE}:\n` +
      `  idleCompaction: set to ${idle} (session.idle_compaction in factory.yaml), and replace the value ${!idle}`,
    ]);
    expect(settingsOf(deps)).toEqual({ ...ownSettingsEntries, idleCompaction: idle });
  });

  it('rejects an idle value that is not a boolean before any write', async () => {
    const { deps } = received();
    const shared = deps.files.get(`${ROOT}/factory.yaml`) ?? '';
    deps.seed(`${ROOT}/factory.yaml`, shared.replace('idle_compaction: false', 'idle_compaction: "false"'));
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(messageOf(result)).toContain('session.idle_compaction');
    expect(snapshot(deps)).toBe(before);
    expect(deps.files.has(HOOK_FILE)).toBe(false);
  });

  it('writes the hooks with no question, and start --dry-run then shows no change', async () => {
    const asked: string[] = [];
    const { deps } = received({}, { ...terminal, prompt: person(asked), env: { ...ENV, PATH: '/bin' } });
    deps.seed('/bin/tmux', '');
    deps.seed('/bin/claude', '');
    expect((await runInit(deps, options())).ok).toBe(true);
    expect(asked.filter((question) => question.startsWith(HOOK_CHANGE))).toEqual([]);
    expect(settingsOf(deps)).toEqual(ownSettingsEntries);

    const dry = await runStart(withTmux(deps), { home: ROOT, dryRun: true });
    expect(dry.ok).toBe(true);
    const lines = dry.ok ? dry.value.lines.map((line) => line.text).join('\n') : '';
    expect(lines).not.toContain(HOOK_CHANGE);
  });

  it('stops with exit 2 on a received factory that tracks other files, with no terminal window and no yes flag, and writes nothing', async () => {
    const { deps } = received({});
    const before = snapshot(deps);
    const result = await runInit(deps, options());
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(deps.files.has(HOOK_FILE)).toBe(false);
    expect(snapshot(deps)).toBe(before);
  });

  it('writes the own entries with no question', async () => {
    const { deps } = received({ tracked: ['.gitignore', 'factory.yaml'] });
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok).toBe(true);
    expect(settingsOf(deps)).toEqual(ownSettingsEntries);
    expect(deps.warned.filter((text) => text.startsWith(HOOK_CHANGE))).toEqual([expect.stringContaining(HOOK_FILE)]);
    expect(deps.prompts).toEqual([]);
    expect(result.ok && result.value.json['files']).toContain('coordinator/.claude/settings.local.json');
  });

  it('writes the own entries for a person at the terminal, and no question is about the settings', async () => {
    const asked: string[] = [];
    const { deps } = received({}, { stdinIsTTY: true, stdoutIsTTY: true, prompt: person(asked) });
    expect((await runInit(deps, options())).ok).toBe(true);
    expect(settingsOf(deps)).toEqual(ownSettingsEntries);
    expect(asked.filter((question) => question.includes('settings of Claude Code'))).toEqual([]);
  });

  it('stops with exit 1 before any write for a settings file that is not a JSON object', async () => {
    const { deps } = received({ tracked: ['.gitignore', 'factory.yaml'] });
    deps.seed(HOOK_FILE, '[]');
    const before = snapshot(deps);
    expect(await runInit(deps, options({ yes: true }))).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(snapshot(deps)).toBe(before);
  });

  describe('a failure of the hook step after the last write: the root stays registered', () => {
    const tracked = ['.gitignore', 'factory.yaml'];

    /** The command line of a person on a terminal window.  */
    const runOnTerminal = async (deps: FakeDeps) => {
      const sink = captureSink();
      const code = await runCli(['init', '--home', ROOT, '--owner-name', 'Test Owner'], deps, sink);
      return { code, shown: sink.errors.join('') };
    };

    const expectRootKept = (deps: FakeDeps): void => {
      expect(deps.files.has(`${ROOT}/factory.local.yaml`)).toBe(true);
      expect(deps.files.has(`${ROOT}/.factory/node.json`)).toBe(true);
      expect(indexOf(deps).homes).toEqual([expect.objectContaining({ home: ROOT, id: 'demo' })]);
    };

    it('exits 1 and names the file and the cause when the write of the settings file fails, and writes no settings file', async () => {
      const { deps } = received({ tracked }, { ...terminal, prompt: person() });
      const full: FakeDeps = {
        ...deps,
        fs: {
          ...deps.fs,
          writeTextExclusive: async (path, text, mode) =>
            path.includes('settings.local.json') ? failure(`cannot write ${path}: disk full`) : deps.fs.writeTextExclusive(path, text, mode),
        },
      };
      const { code, shown } = await runOnTerminal(full);
      expect(code).toBe(1);
      expect(shown).toContain('error: cannot write');
      expect(shown).toContain('settings.local.json');
      expect(shown).toContain('disk full');
      expectRootKept(deps);
      expect([...deps.files.keys()].filter((path) => path.includes('settings.local.json'))).toEqual([]);
    });
  });
});

describe('init: the projects of a received factory', () => {
  const withProjects = (...urls: (string | undefined)[]): FactoryConfig => {
    const config = sampleConfig();
    const base = config.recipe.projects[0]!;
    const projects = urls.map((url, index) => {
      const { url: _removed, ...rest } = base;
      return { ...rest, id: `p${index}`, path: `p${index}`, ...(url === undefined ? {} : { url }) };
    });
    return { ...config, recipe: { ...config.recipe, projects } };
  };

  /** The warnings about the projects. A file URL in `factory.yaml` gives one more warning of the root checks. */
  const projectWarnings = (result: Awaited<ReturnType<typeof runInit>>): readonly string[] =>
    result.ok ? result.value.warnings.filter((text) => text.startsWith('The project ')) : [];

  it('clones a project with an https URL into the folder of its path', async () => {
    const { deps, log } = received({ config: withProjects('https://github.com/acme/api.git') }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok).toBe(true);
    expect(log.clones()).toEqual([['clone', '--', 'https://github.com/acme/api.git', `${ROOT}/p0`]]);
  });

  it('clones a project with an ssh URL', async () => {
    const { deps, log } = received({ config: withProjects('git@github.com:acme/api.git') }, terminal);
    expect((await runInit(deps, options({ yes: true }))).ok).toBe(true);
    expect(log.clones()).toHaveLength(1);
  });

  it.each([
    ['no URL', undefined],
    ['a file URL whose source is not there', 'file:///src/api'],
    ['a file URL into the settings folder of Claude Code', 'file:///users/me/.claude/api'],
    ['a bare path', '/src/api'],
  ])('skips the clone of a project with %s, warns and names the folder to fill', async (_name, url) => {
    const { deps, log } = received({ config: withProjects(url) }, terminal);
    deps.seedDir('/users/me/.claude/api');
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok).toBe(true);
    expect(log.clones()).toEqual([]);
    expect(projectWarnings(result)).toEqual([expect.stringContaining(`${ROOT}/p0`)]);
  });

  it('clones a project with a file URL when the source folder is on this machine', async () => {
    const { deps, log } = received({ config: withProjects('file:///src/api') }, terminal);
    deps.seedDir('/src/api');
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(log.clones()).toEqual([['clone', '--', 'file:///src/api', `${ROOT}/p0`]]);
    expect(result.ok && result.value.json['cloned']).toEqual([`${ROOT}/p0`]);
    expect(projectWarnings(result)).toEqual([]);
  });

  it.each([
    ['no URL', undefined],
    ['a file URL whose source is there', 'file:///src/api'],
  ])('gives no warning and makes no clone for a project with %s when its folder is there', async (_name, url) => {
    const { deps, log } = received({ config: withProjects(url) }, terminal);
    deps.seedDir('/src/api');
    deps.seedDir(`${ROOT}/p0`);
    const result = await runInit(deps, options({ yes: true }));
    expect(result.ok, messageOf(result)).toBe(true);
    expect(log.clones()).toEqual([]);
    expect(projectWarnings(result)).toEqual([]);
  });

  it('stops with exit 1 before any write when a folder exists and is not a clone of the repo', async () => {
    const { deps, log } = received({ config: withProjects('https://github.com/acme/api.git') }, terminal);
    deps.seedDir(`${ROOT}/p0`);
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(log.clones()).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('removes the clones of this run when a later step fails', async () => {
    const { deps } = received({ config: withProjects('https://github.com/acme/api.git') }, terminal);
    const result = await runInit(withFailingWrites(deps, (path) => path === INDEX), options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(result.ok === false && result.error.message).toContain('Removed the clone');
  });

  it('lists the project folder that start then does not add, in the output of init', async () => {
    const { deps } = received({ config: withProjects(undefined) }, terminal);
    const result = await runInit(deps, options({ yes: true }));
    expect(linesOf(result)).toContain('p0: no URL');
  });
});

describe('init: a folder that holds both config files and a local file that is not valid', () => {
  it('stops with exit 1, names the local file and writes nothing', async () => {
    const { deps } = received({}, terminal);
    deps.seed(`${ROOT}/factory.local.yaml`, 'schema: 1\n');
    const before = snapshot(deps);
    const result = await runInit(deps, options({ yes: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(messageOf(result)).toContain('factory.local.yaml');
    expect(snapshot(deps)).toBe(before);
  });
});
