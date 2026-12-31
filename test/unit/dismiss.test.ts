import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { boardWorkItems } from '../../src/board/work-items.js';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import { renderJson, type CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runDismiss, type DismissOptions } from '../../src/commands/dismiss.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { sha256Hex } from '../../src/blocks/managed.js';
import { hookSettingsPlaceOf, ownSettingsEntries } from '../../src/core/claude-settings.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { dismissWords, files, hookNames, schemaIds, stateLock, type HookEvent } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { readWorkerRecord, writeWorkerRecord, type SettingsFacts } from '../../src/workers/registry.js';
import type { WorkItem, WorkItemPort } from '../../src/workers/work-items.js';
import { inboxFilesIn, moveWorkerFiles } from '../../src/workers/worker-files.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { createFakeDeps, exited, registerRoot, withFailingRemoves, type FakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { FILE_MONITOR_OFF_WORD, gitHandler, type GitFixture, type GitLog } from '../helpers/git-fake.js';
import { sampleConfig, sampleConfigWithBoard, seedConfig } from '../helpers/sample-config.js';
import { psPanes } from '../helpers/ps-fake.js';
import { draftScreen } from '../helpers/screens.js';
import { captureSink } from '../helpers/sink.js';
import { HOME, NODE, workerPane } from '../helpers/slot-fixture.js';
import { tmuxHandler, type PaneFixture, type PaneView, type TmuxFixture, type TmuxLog } from '../helpers/tmux-fake.js';
import { unknownPort } from '../helpers/unknown-port.js';
import { busyWith, knownItem, NONE } from '../helpers/work-item.js';

const HOUR_MS = 3_600_000;
const HEAD = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);

const cloneOf = (project: string, home = HOME): string => `${home}/${project}`;
const copyOf = (id: string, project = 'web', home = HOME): string => `${home}/work-copies/${project}/${id}`;
/** The git folder that the clone keeps for a work copy, as `git worktree add` makes it. */
const adminOf = (id: string, project = 'web', home = HOME): string => `${cloneOf(project, home)}/.git/worktrees/${id}`;
const ALPHA = copyOf('alpha');
/** The folder of the review results, where the inbox and the notes go. */
const REVIEWS = '/w/node/.factory/reviews';
/** The one git command that removes a work copy. */
const removalOf = (path: string): string => `-c ${FILE_MONITOR_OFF_WORD} -c status.showUntrackedFiles=all worktree remove -- ${path}`;

interface Seed {
  readonly id: string;
  readonly project?: string;
  /** The last event of the session. Default: Stop, so the session waits at its prompt. Null: the worker has no last-seen line. */
  readonly event?: HookEvent | null;
  /** A line that holds a context percent and no event: the state of the session is not known. */
  readonly percentOnly?: boolean;
  /** The line is newer than `idle_after`. Default: the line is old. */
  readonly recent?: boolean;
  /** The worker has a live pane. Default: true. */
  readonly pane?: boolean;
  /** A worker with this folder of the user, and no work copy. */
  readonly folder?: string;
  /** The facts of the settings file in the record of a worker with a folder. */
  readonly facts?: SettingsFacts | undefined;
}

interface Setup {
  /** The start of the process of each pane. Default: long before every event. Undefined: the process is gone. */
  readonly startOf?: (pid: number) => number | undefined;
  readonly home?: string;
  readonly workers?: readonly Seed[];
  readonly git?: GitFixture;
  readonly tmux?: TmuxFixture;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** A person types at the terminal window, and the answer to the question of the pick step. */
  readonly terminal?: { readonly answer: string };
  /** A script gives this answer on the standard input, with no terminal window. */
  readonly piped?: string;
  readonly links?: Readonly<Record<string, string>>;
  readonly config?: FactoryConfig;
  /** Runs at each look at a work copy, after the run read the state of the workers. It stands for a change of the machine during the look. */
  readonly atLook?: (made: Made) => void;
  /** Runs when the command asks the owner to pick, before the answer. It stands for a change of the machine while the owner types. */
  readonly atPrompt?: (made: Made) => void;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  readonly git: GitLog;
  /** The steps that change the machine, in order: `terminate` and `worktree-remove`. */
  readonly events: readonly string[];
  readonly sessions: ReadonlyMap<string, string>;
  /** The session of a worker works from now on: its last-seen line holds a busy event. Only a setup with `atLook` or `atPrompt` has the lines. */
  readonly turnBusy: (id: string) => void;
}

const withProject = (config: FactoryConfig, id: string): FactoryConfig => {
  const [first] = config.recipe.projects;
  if (first === undefined) throw new Error('the sample config has no project');
  return {
    ...config,
    recipe: { ...config.recipe, projects: [...config.recipe.projects, { ...first, id, path: id, url: `https://github.com/acme/${id}.git` }] },
  };
};

const sessionOf = (index: number): string => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;

/** A git fixture in which every worker is pushed and clean: its head is the head of its remote branch. A repo of `change` joins the others. */
const pushedGit = (home: string, seeds: readonly Seed[], change: GitFixture = {}): GitFixture => {
  const projects = [...new Set(['web', ...seeds.map((seed) => seed.project ?? 'web')])];
  const copies = (project: string): Record<string, string> =>
    Object.fromEntries(seeds.filter((seed) => (seed.project ?? 'web') === project).map((seed) => [`worker/${seed.id}`, HEAD]));
  return {
    heads: Object.fromEntries(seeds.map((seed) => [copyOf(seed.id, seed.project, home), HEAD])),
    remotes: Object.fromEntries(projects.map((project) => [cloneOf(project, home), { copies: copies(project) }])),
    ...change,
    repos: {
      ...Object.fromEntries(projects.map((project) => [cloneOf(project, home), {}])),
      ...Object.fromEntries(seeds.map((seed) => [copyOf(seed.id, seed.project, home), {}])),
      ...change.repos,
    },
  };
};

const make = async (setup: Setup = {}): Promise<Made> => {
  const home = setup.home ?? HOME;
  const seeds = setup.workers ?? [];
  const events: string[] = [];
  const tmux = tmuxHandler({
    sessions: { [NODE]: home },
    panes: seeds.filter((seed) => seed.pane !== false).map((seed): PaneFixture => workerPane(seed.id)),
    ...setup.tmux,
  });
  const git = gitHandler(pushedGit(home, seeds, setup.git));
  const run: RunHandler = (call) => {
    if (call.command === 'ps') return psPanes(setup.startOf)(call);
    if (call.command !== 'git') return tmux.handler(call);
    if (call.args.includes('--ignored')) setup.atLook?.(made);
    const result = git.handler(call);
    if (call.args.includes('worktree')) {
      events.push('worktree-remove');
      if (result.ok && result.value.exitCode === 0) void base.fs.remove(call.args.at(-1) ?? '');
    }
    return result;
  };
  const answer = setup.terminal?.answer;
  const base = createFakeDeps({
    cwd: '/w',
    os: 'darwin',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state', ...setup.env },
    run,
    stdinIsTTY: answer !== undefined,
    stdoutIsTTY: answer !== undefined,
    prompt: () => {
      setup.atPrompt?.(made);
      return answer === undefined ? failure('no answer was given') : ok(answer);
    },
    ...(setup.piped === undefined ? {} : { stdin: setup.piped }),
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  const deps: FakeDeps = {
    ...base,
    terminate: (pid) => {
      events.push('terminate');
      return base.terminate(pid);
    },
  };
  const config = setup.config ?? sampleConfig();
  seedConfig(deps, home, config);
  registerRoot(deps, home, config.core.node.id);
  const sessions = new Map<string, string>();
  const write = async (seed: Seed, index: number): Promise<void> => {
    const session = sessionOf(index);
    const event = seed.event === undefined ? 'Stop' : seed.event;
    if (event === null && seed.percentOnly !== true) return;
    const pointer = await writeWorkerSession(deps, home, seed.id, session);
    if (!pointer.ok) throw new Error(pointer.error.message);
    const change = seed.percentOnly === true ? { kind: 'percent' as const, percent: 10 } : { kind: 'event' as const, event: event as HookEvent };
    const line = await writeLastSeen(deps, home, session, change, seed.id);
    if (!line.ok) throw new Error(line.error.message);
    sessions.set(seed.id, session);
  };
  for (const [index, seed] of seeds.entries()) {
    if (seed.folder !== undefined) {
      const facts = seed.facts === undefined ? {} : { settings: seed.facts };
      const recorded = await writeWorkerRecord(deps, home, { id: seed.id, folder: seed.folder, ...facts });
      if (!recorded.ok) throw new Error(recorded.error.message);
      if (seed.recent !== true) await write(seed, index);
      continue;
    }
    const project = seed.project ?? 'web';
    const workCopy = copyOf(seed.id, project, home);
    const admin = adminOf(seed.id, project, home);
    deps.seedDir(cloneOf(project, home));
    // As `git worktree add` makes them: each git path names the other.
    deps.seed(`${workCopy}/.git`, `gitdir: ${admin}\n`);
    deps.seed(`${admin}/gitdir`, `${workCopy}/.git\n`);
    deps.seed(hookSettingsPlaceOf(workCopy).file, JSON.stringify(ownSettingsEntries));
    const written = await writeWorkerRecord(deps, home, { id: seed.id, project, workCopy, branch: `worker/${seed.id}` });
    if (!written.ok) throw new Error(written.error.message);
    if (seed.recent !== true) await write(seed, index);
  }
  deps.advance(3 * HOUR_MS);
  for (const [index, seed] of seeds.entries()) if (seed.recent === true) await write(seed, index);
  // The busy line of each worker, made now and kept aside: the idle line stays in place until `turnBusy` swaps them.
  const busyLines = new Map<string, { readonly file: string; readonly text: string }>();
  if (setup.atLook !== undefined || setup.atPrompt !== undefined) {
    for (const [id, session] of sessions) {
      const file = `${layoutOf(home).heartbeatDir}/${session}`;
      const idleText = deps.files.get(file) ?? '';
      const line = await writeLastSeen(deps, home, session, { kind: 'event', event: 'UserPromptSubmit' }, id);
      if (!line.ok) throw new Error(line.error.message);
      busyLines.set(id, { file, text: deps.files.get(file) ?? '' });
      deps.seed(file, idleText);
    }
  }
  const turnBusy = (id: string): void => {
    const busy = busyLines.get(id);
    if (busy === undefined) throw new Error(`no busy line was made for ${id}`);
    deps.seed(busy.file, busy.text);
  };
  const made: Made = { deps, tmux: tmux.log, git: git.log, events, sessions, turnBusy };
  return made;
};

const portOf = (items: Readonly<Record<string, WorkItem>>): WorkItemPort => ({
  itemsOf: async (_deps, _home, ids) => ok(new Map(ids.flatMap((id) => (items[id] === undefined ? [] : [[id, items[id]] as const])))),
});

const optionsOf = (change: Partial<DismissOptions>): DismissOptions => ({ home: HOME, words: [], idle: false, yes: false, json: false, ...change });

const outputOf = async (
  made: Made,
  change: Partial<DismissOptions> = {},
  port: WorkItemPort = unknownPort,
): Promise<CommandOutput> => {
  const result = await runDismiss(made.deps, optionsOf(change), recipes, port);
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const errorOf = async (
  made: Made,
  change: Partial<DismissOptions> = {},
  port: WorkItemPort = unknownPort,
): Promise<CliError> => {
  const result = await runDismiss(made.deps, optionsOf(change), recipes, port);
  if (result.ok) throw new Error(`the command did not fail: ${JSON.stringify(result.value.lines)}`);
  return result.error;
};

const textOf = (output: CommandOutput): string => output.lines.map((line) => line.text).join('\n');

const paneOf = (made: Made, id: string): PaneView => {
  const found = made.tmux.panes().find((pane) => pane.options['@worker'] === id);
  if (found === undefined) throw new Error(`no pane for ${id}`);
  return found;
};

const hasPane = (made: Made, id: string): boolean => made.tmux.panes().some((pane) => pane.options['@worker'] === id);

const removals = (made: Made): string[] => made.git.rawCommands().filter((command) => command.includes('worktree remove'));

const recordState = async (made: Made, id: string): Promise<string> => {
  const read = await readWorkerRecord(made.deps, HOME, id);
  if (!read.ok) throw new Error(read.error.message);
  return read.value.state;
};

const lineExists = (made: Made, id: string): boolean => {
  const session = made.sessions.get(id);
  return session !== undefined && made.deps.files.has(`${layoutOf(HOME).heartbeatDir}/${session}`);
};

/** Nothing of the machine changed: no process ended, no work copy removed, and every record is there. */
const expectNothingChanged = async (made: Made, ids: readonly string[]): Promise<void> => {
  expect(made.events).toEqual([]);
  expect(made.deps.terminated).toEqual([]);
  expect(removals(made)).toEqual([]);
  for (const id of ids) expect(await recordState(made, id)).toBe('valid');
};

/** The worker alpha is as it was: its pane, its line, its record and its work copy. */
const expectKept = async (made: Made): Promise<void> => {
  await expectNothingChanged(made, ['alpha']);
  expect(hasPane(made, 'alpha')).toBe(true);
  expect(lineExists(made, 'alpha')).toBe(true);
};

/** The machine changes with `change` when the pane of the worker ends, after the look and before the steps that follow. */
const changingDeps = (made: Made, change: (made: Made) => void): FakeDeps => ({
  ...made.deps,
  terminate: (pid) => {
    change(made);
    return made.deps.terminate(pid);
  },
});

/** The title line and the first `count` rows of the table, each cut into its cells. A column is cut at two spaces or more. */
const rowsOf = (made: Made, count: number): string[][] =>
  made.deps.written.join('').split('\n').slice(0, count + 1).map((line) => line.split(/\s{2,}/));

describe('dismiss: the words of the command line', () => {
  it.each<[string, Partial<DismissOptions>]>([
    ['no word and no --idle', { words: [] }],
    ['two words', { words: ['alpha', 'beta'] }],
    ['--idle with a word', { idle: true, words: ['alpha'] }],
    ['--idle with --yes', { idle: true, yes: true }],
  ])('refuses %s as a usage error and runs no program', async (_name, change) => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const error = await errorOf(made, change);
    expect(error.kind).toBe('usage');
    expect(made.git.commands()).toEqual([]);
    expect(made.tmux.commands()).toEqual([]);
  });

  it('refuses a worker that has no record as a usage error', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const error = await errorOf(made, { words: ['ghost'] });
    expect(error.kind).toBe('usage');
    expect(made.git.commands()).toEqual([]);
  });
});

describe('dismiss: a marked file has an edit', () => {
  const path = 'edited\nfile.txt';
  const fixture = async (marked: Readonly<Record<string, 's' | 'S'>> = { [path]: 's' }) => {
    const made = await make({ workers: [{ id: 'alpha' }], piped: 'alpha\n' });
    made.deps.seedDir(tmpdir());
    const rows = Object.entries(marked).map(([file, tag]) => `${tag} 100644 ${HEAD} 0\t${file}\0`).join('');
    const changes = Object.keys(marked).map((file) => `${file}\0`).join('');
    const deps: FakeDeps = { ...made.deps, run: (command, args, options) => {
      if (args.includes('ls-files') && args.includes('--stage')) return Promise.resolve(exited(0, rows));
      if (options?.stateRepo?.indexFile !== undefined) return Promise.resolve(exited(0, args.includes('diff') ? changes : ''));
      return made.deps.run(command, args, options);
    } };
    return { ...made, deps };
  };

  it('limits the number of commands and counts the marked files left out', async () => {
    const made = await fixture({ a: 's', b: 'S', c: 'S', d: 'S', e: 's', f: 'S', g: 'S' });
    const sink = captureSink();
    expect(await runCli(['dismiss', 'alpha', '--yes', '--home', HOME], made.deps, sink)).toBe(1);
    const text = sink.out.join('');
    expect(text.match(/update-index --no-/g)).toHaveLength(5);
    expect(text).toContain('There are 3 more marked files.');
    expect(text).not.toContain('update-index --no-skip-worktree -- e');
  });

  it.each([false, true])('names the change and the commands to clear both marks (yes: %s)', async (yes) => {
    const made = await fixture();
    const sink = captureSink();
    expect(await runCli(['dismiss', 'alpha', ...(yes ? ['--yes'] : []), '--home', HOME], made.deps, sink)).toBe(1);
    const text = sink.out.join('');
    expect(text).toContain('1 file is changed and not saved in Git');
    for (const mark of ['skip-worktree', 'assume-unchanged']) {
      expect(text).toContain(`git -C ${ALPHA} update-index --no-${mark} -- $'edited\\x0afile.txt'`);
    }
    await expectKept(made);
  });

  it('keeps the copy if the worker edits a marked file as its pane ends', async () => {
    const made = await fixture({ 'note.txt': 'S' });
    const notes = workerPathsOf(HOME, 'alpha').notesFile;
    made.deps.seed(notes, 'Keep this note.');
    const deps: FakeDeps = { ...made.deps, run: (command, args, options) =>
      args.includes('diff') && !made.events.includes('terminate') ? Promise.resolve(exited(0, '')) : made.deps.run(command, args, options),
    };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain('1 file is changed and not saved in Git: note.txt');
    expect(error.hint).toContain(`git -C ${ALPHA} update-index --no-skip-worktree -- note.txt`);
    expect(error.hint).toContain('factory dismiss alpha --yes');
    expect(made.events).toEqual(['terminate']);
    expect(made.deps.files.get(notes)).toBe('Keep this note.');
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  it.each(['ls-files', 'update-index', 'diff'])('keeps the worker when %s fails on marked files', async (step) => {
    const made = await fixture();
    const deps: FakeDeps = { ...made.deps, run: (command, args, options) =>
      args.includes(step) ? Promise.resolve(exited(128)) : made.deps.run(command, args, options),
    };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain(`the marked files of ${ALPHA}: git exited with 128`);
    await expectKept(made);
  });

  it('gives the same stop for an idle worker', async () => {
    const made = await fixture();
    const output = await outputOf(made, { idle: true }, portOf({ alpha: NONE }));
    expect(textOf(output)).toContain(`git -C ${ALPHA} update-index --no-skip-worktree -- $'edited\\x0afile.txt'`);
    await expectKept(made);
  });
});

describe('dismiss: commits that only the work copy names', () => {
  const REF = `refs/factory/kept/alpha/${OLDER.slice(0, 12)}`;
  const withOlder = (git: GitFixture = {}, setup: Setup = {}): Promise<Made> =>
    make({ workers: [{ id: 'alpha' }], ...setup, git: { onlyNamed: { [ALPHA]: [OLDER] }, ...git } });
  const inputs = (made: Made) => made.git.calls.filter(({ args }) => args.includes('update-ref')).map(({ args, input }) => [args[1], input]);

  it('names them in the dry run and changes no ref', async () => {
    const made = await withOlder();
    const output = await outputOf(made, { words: ['alpha'] });
    expect(textOf(output)).toContain(`Would keep 1 older commit that no branch holds, as ${REF}.`);
    expect(output.json).toMatchObject({ workers: [{ keptCommits: [{ commit: OLDER, ref: REF }] }] });
    expect(inputs(made)).toEqual([]);
    await expectKept(made);
  });

  it('gives each one a name in the clone before the removal', async () => {
    const made = await withOlder();
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(inputs(made)).toEqual([[cloneOf('web'), `create ${REF} ${OLDER}\n`]]);
    const commands = made.git.rawCommands();
    expect(commands.findIndex((command) => command.includes('update-ref'))).toBeLessThan(commands.findIndex((command) => command.includes('worktree remove')));
    expect(textOf(output)).toContain(`Kept 1 older commit that no branch holds, as ${REF}. To see one, run "git -C ${cloneOf('web')} log ${REF}".`);
    expect(output.json).toMatchObject({ workers: [{ keptCommits: [{ commit: OLDER, ref: REF }] }] });
  });

  it('keeps the work copy when git cannot write the name', async () => {
    const made = await withOlder({ updateRefFails: { [cloneOf('web')]: 'fatal: cannot lock ref' } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toContain('cannot lock ref');
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  it('names the kept commit when a later step fails', async () => {
    const made = await withOlder({ worktreeRemoveFails: { [cloneOf('web')]: 'the work copy is locked' } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toMatch(new RegExp(`Done before this fault: .*as ${REF}`));
  });

  it('ends nothing when the search for them fails', async () => {
    const made = await withOlder();
    const deps: FakeDeps = { ...made.deps, run: (command, args, options) =>
      args.includes('rev-list') ? Promise.resolve(exited(128)) : made.deps.run(command, args, options) };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain(`cannot look for older commits of ${ALPHA}`);
    await expectKept(made);
  });

  it('names them in the idle list and after the pick', async () => {
    const made = await withOlder({}, { piped: 'alpha\n' });
    const output = await outputOf(made, { idle: true }, portOf({ alpha: NONE }));
    expect(made.deps.written.join('')).toContain(`alpha: Would keep 1 older commit that no branch holds, as ${REF}.`);
    expect(textOf(output)).toContain(`Kept 1 older commit that no branch holds, as ${REF}.`);
  });
});

describe('dismiss: the commits that only a pseudo ref of the work copy names', () => {
  const ASIDE = 'c'.repeat(40);
  const refOf = (id: string): string => `refs/factory/kept/alpha/${id.slice(0, 12)}`;

  it('gives the commit of MERGE_AUTOSTASH and the one of ORIG_HEAD a name before the removal', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { pseudoRefs: { [ALPHA]: { MERGE_AUTOSTASH: ASIDE, ORIG_HEAD: OLDER } } } });
    expect(textOf(await outputOf(made, { words: ['alpha'] }))).toContain(
      `Would keep 2 older commits that no branch holds, as ${refOf(ASIDE)}, ${refOf(OLDER)}.`,
    );
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(made.git.calls.find(({ args }) => args.includes('update-ref'))?.input).toBe(
      `create ${refOf(ASIDE)} ${ASIDE}\ncreate ${refOf(OLDER)} ${OLDER}\n`,
    );
  });

  it.each(['MERGE_AUTOSTASH', 'ORIG_HEAD'])('ends nothing when git cannot read %s', async (name) => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const deps: FakeDeps = { ...made.deps, run: (command, args, options) =>
      args.at(-1) === name ? Promise.resolve(exited(128)) : made.deps.run(command, args, options) };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain(`cannot read ${name} of ${ALPHA}: git exited with 128`);
    await expectKept(made);
  });
});

describe('dismiss: an unsent draft in the input box of the pane', () => {
  const withDraft = async (setup: Setup = {}): Promise<Made> =>
    make({ ...setup, workers: [{ id: 'alpha' }], tmux: { panes: [workerPane('alpha', { screen: draftScreen('half a thought') })] } });

  it('is named in the text and in the JSON document', async () => {
    const made = await withDraft();
    const { id } = paneOf(made, 'alpha');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(output)).toContain(`Deleted the draft in the input box of ${id}: half a thought`);
    expect(output.json).toMatchObject({ workers: [{ drafts: [{ pane: id, text: 'half a thought', deleted: true }] }] });
  });

  it('is named when a later step fails', async () => {
    const made = await withDraft({ git: { worktreeRemoveFails: { [cloneOf('web')]: 'the work copy is locked' } } });
    const { id } = paneOf(made, 'alpha');
    await errorOf(made, { words: ['alpha'], yes: true });
    expect(made.deps.warned).toContain(`Deleted the draft in the input box of ${id}: half a thought`);
  });

  it('may be deleted when the program does not end in the wait, and the error names the signal', async () => {
    const made = await withDraft();
    const { id } = paneOf(made, 'alpha');
    const deps = { ...made.deps, isRunning: () => ok(true) };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain('Done before this fault: sent the signal TERM to the program of the pane.');
    expect(error.message).not.toContain('Nothing was done');
    expect(made.deps.warned).toEqual([`The draft in the input box of ${id} may be deleted: half a thought`]);
  });
});

describe('dismiss: a pane that does not close after its program ended', () => {
  it('says that the program ended, and not that nothing was done', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], tmux: { failing: 'kill-pane' } });
    const { message } = await errorOf(made, { words: ['alpha'], yes: true });
    expect(message).toContain('Done before this fault: ended the program of the pane. Left: end the pane');
    expect(message).not.toContain('Nothing was done');
  });
});

describe('dismiss: a git repo of its own below tracked files', () => {
  const stuckOne =
    'STUCK: 1 file is changed and not saved in Git: lib/.git. lib/.git is a separate git repo. No commit of the work copy holds its commits. ' +
    `To keep them, move it out of the folder ${ALPHA}. Or delete it yourself.`;

  it.each(['lib/a.txt', 'lib/deep/er/a.txt'])('stops the dry run and the free for the repo in a folder that holds %s', async (tracked) => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { tracked: { [ALPHA]: [tracked, 'top.txt'] } } });
    made.deps.seedDir(`${ALPHA}/lib/.git`);
    for (const change of [{}, { yes: true }]) {
      const output = await outputOf(made, { words: ['alpha'], ...change });
      expect(output.exitCode).toBe(1);
      expect(output.lines.filter((line) => line.text.startsWith('STUCK:')).map((line) => line.text)).toEqual([stuckOne]);
    }
    await expectKept(made);
  });

  it('names the changed files and each such repo in one stop, with a step for each kind', async () => {
    const made = await make({
      workers: [{ id: 'alpha' }],
      git: { tracked: { [ALPHA]: ['lib/a.txt', 'web/b.txt'] }, status: { [ALPHA]: ' M top.txt\0' } },
    });
    made.deps.seedDir(`${ALPHA}/lib/.git`);
    made.deps.seedDir(`${ALPHA}/web/.git`);
    expect(textOf(await outputOf(made, { words: ['alpha'] }))).toContain(
      'STUCK: 3 files are changed and not saved in Git: top.txt, lib/.git, web/.git. Commit it, or delete it yourself. ' +
        'These are separate git repos: lib/.git, web/.git. No commit of the work copy holds their commits. ' +
        `To keep them, move each one out of the folder ${ALPHA}. Or delete them yourself.`,
    );
  });

  it('leaves a submodule alone: git knows it, and no tracked file is below it', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { tracked: { [ALPHA]: ['lib/sub', 'lib/a.txt'] } } });
    made.deps.seed(`${ALPHA}/lib/sub/.git`, 'gitdir: elsewhere\n');
    expect(textOf(await outputOf(made, { words: ['alpha'] }))).not.toContain('STUCK:');
  });

  it('says that it did not look in each folder when git names more tracked files than it reads', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { lsFilesOverflow: true } });
    const line = 'Factory did not look for a separate git repo in the folders of the tracked files: the list is too large.';
    expect(textOf(await outputOf(made, { words: ['alpha'] }))).toContain(line);
    expect(textOf(await outputOf(made, { words: ['alpha'], yes: true }))).toContain(line);
  });
});

describe('dismiss: a git repo of its own in an ignored folder', () => {
  const withRepo = async (setup: Setup = {}): Promise<Made> => {
    const made = await make({ workers: [{ id: 'alpha' }], ...setup, git: { ...setup.git, ignoredFiles: { [ALPHA]: ['vendor/', 'local.env'] } } });
    made.deps.seed(`${ALPHA}/vendor/deep/lib/.git/HEAD`, 'ref: refs/heads/main\n');
    made.deps.seed(`${ALPHA}/vendor/other/a.txt`, 'text');
    return made;
  };

  it('names the repo and the step in the dry run, and the repo again after the free', async () => {
    const made = await withRepo();
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(textOf(dry)).toContain(
      'The removal deletes 2 ignored files: vendor/, local.env. The removal deletes 1 separate git repo in the ignored folders: vendor/deep/lib. ' +
        'To keep it, move it out of the work copy.',
    );
    expect(dry.json).toMatchObject({ workers: [{ ignoredRepos: ['vendor/deep/lib'] }] });
    const freed = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(freed)).toContain('The removal deleted 1 separate git repo in the ignored folders: vendor/deep/lib.');
    expect(freed.json).toMatchObject({ freed: true, workers: [{ ignoredRepos: ['vendor/deep/lib'] }] });
  });

  it('names the repo in the idle list', async () => {
    const made = await withRepo({ piped: '\n' });
    const output = await outputOf(made, { idle: true }, portOf({ alpha: NONE }));
    expect(made.deps.written.join('')).toContain('1 separate git repo in the ignored folders: vendor/deep/lib.');
    expect(output.json).toMatchObject({ workers: [{ ignoredRepos: ['vendor/deep/lib'] }] });
  });

  it('names a repo below an ignored folder that is not in the capped list', async () => {
    const files = [...Array.from({ length: 20 }, (_, index) => `file-${index}`), 'vendor/'];
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [ALPHA]: files } } });
    made.deps.seedDir(`${ALPHA}/vendor/.git`);
    expect(textOf(await outputOf(made, { words: ['alpha'] }))).toContain('1 separate git repo in the ignored folders: vendor.');
  });

  it('says that it could not look in each folder when one is not readable, and still frees the worker', async () => {
    const made = await withRepo();
    const deps: FakeDeps = { ...made.deps, fs: { ...made.deps.fs, list: (path) => path === `${ALPHA}/vendor/other`
      ? Promise.resolve(failure('cannot list this folder')) : made.deps.fs.list(path) } };
    const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(textOf(output)).toContain('vendor/deep/lib. Factory could not look for a separate git repo in each ignored folder.');
    expect(output.json).toMatchObject({ freed: true, workers: [{ ignoredReposUnsearched: true }] });
  });

  it('names the repo that is gone after a removal that failed part way', async () => {
    const made = await withRepo({ git: { worktreeRemoveFails: { [cloneOf('web')]: 'cannot remove copy' } } });
    const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
      if (args.includes('worktree') && args.includes('remove')) await made.deps.fs.remove(`${ALPHA}/vendor/deep`);
      return made.deps.run(command, args, options);
    } };
    const { message } = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(message).toContain('The removal deleted 1 separate git repo in the ignored folders: vendor/deep/lib.');
    expect(message).toContain('Files in these ignored folders can be gone too: vendor/.');
  });
});

describe('dismiss: an open "git am" of the work copy', () => {
  const folder = `${adminOf('alpha')}/rebase-apply`;
  const withPatches = async (marker: string, setup: Setup = {}): Promise<Made> => {
    const made = await make({ workers: [{ id: 'alpha' }], ...setup, git: { gitDirs: { [ALPHA]: adminOf('alpha') } } });
    for (const name of [marker, '0002', '0001', 'next']) made.deps.seed(`${folder}/${name}`, '1\n');
    return made;
  };

  it('names the patches in the dry run and after the free', async () => {
    const made = await withPatches('applying');
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(textOf(dry)).toContain(`The removal deletes the patches of the open "git am" in ${folder}: 0001, 0002.`);
    expect(dry.json).toMatchObject({ workers: [{ patches: ['0001', '0002'] }] });
    const freed = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(freed)).toContain(`The removal deleted the patches of the open "git am" in ${folder}: 0001, 0002.`);
    expect(freed.json).toMatchObject({ freed: true, workers: [{ patches: ['0001', '0002'] }] });
  });

  it('names the patches in the idle list and after the pick', async () => {
    const made = await withPatches('applying', { piped: 'alpha\n' });
    const output = await outputOf(made, { idle: true }, portOf({ alpha: NONE }));
    expect(made.deps.written.join('')).toContain(`alpha: The removal deletes the patches of the open "git am" in ${folder}: 0001, 0002.`);
    expect(textOf(output)).toContain(`The removal deleted the patches of the open "git am" in ${folder}: 0001, 0002.`);
  });

  it('names them as deleted when a removal fails after git deleted its own folder of the work copy', async () => {
    const made = await withPatches('applying');
    let removed = false;
    const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
      if (args.includes('worktree')) {
        removed = true;
        await made.deps.fs.remove(folder);
        return exited(128, '', 'error: failed to delete the folder\n');
      }
      return removed && args.includes('--is-inside-work-tree') && args.includes(ALPHA)
        ? exited(128, '', 'fatal: not a git repository (or any of the parent directories): .git\n')
        : made.deps.run(command, args, options);
    } };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain(`The removal deleted the patches of the open "git am" in ${folder}: 0001, 0002.`);
  });

  it('says nothing for the folder of a rebase', async () => {
    const made = await withPatches('rebasing');
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(textOf(dry)).not.toContain('git am');
    expect(dry.json).toMatchObject({ workers: [{ patches: [] }] });
  });
});

describe('dismiss ID: the dry run', () => {
  it('says what it would end and free, and changes nothing', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const pane = paneOf(made, 'alpha');
    const output = await outputOf(made, { words: ['alpha'] });
    const text = textOf(output);
    expect(output.failed).toBe(false);
    expect(text).toContain(`Would end the pane ${pane.id}`);
    expect(text).toContain(`Would remove the work copy ${copyOf('alpha')}`);
    expect(text).toContain('Would delete the record');
    expect(text).toContain('Nothing changed. Run "factory dismiss alpha --yes" to do it.');
    expect(output.json).toMatchObject({ schema: schemaIds.dismiss, freed: false });
    await expectKept(made);
  });

  it('prints changed files, commits on no branch, ignored files and the inbox, and changes no file, no git ref and no pane', async () => {
    const made = await make({
      workers: [{ id: 'alpha' }],
      git: { status: { [ALPHA]: ' M src/changed.ts\0' }, headBranches: { [ALPHA]: null }, ignoredFiles: { [ALPHA]: ['cache/a.log'] } },
    });
    made.deps.seed(`${workerPathsOf(HOME, 'alpha').inboxDir}/review.md`, 'x');
    const [filesBefore, dirsBefore, panesBefore] = [[...made.deps.files], [...made.deps.dirs], JSON.stringify(made.tmux.panes())];
    const output = await outputOf(made, { words: ['alpha'] });
    const text = textOf(output);
    expect(output.exitCode).toBe(1);
    expect(text).toContain('STUCK: 1 file is changed and not saved in Git: src/changed.ts.');
    expect(text).toContain(`STUCK: the commit ${HEAD.slice(0, 12)} is on no branch.`);
    expect(text).toContain('The removal deletes 1 ignored file: cache/a.log.');
    expect(text).toContain(`Would move 1 inbox file to a new folder in ${REVIEWS}: review.md.`);
    expect(text).toContain('run "factory dismiss alpha" again');
    expect(text).not.toContain('--yes');
    expect([...made.deps.files]).toEqual(filesBefore);
    expect([...made.deps.dirs]).toEqual(dirsBefore);
    expect(JSON.stringify(made.tmux.panes())).toBe(panesBefore);
    // Every git command reads.
    for (const command of made.git.commands()) {
      expect(command.replace(`-c ${FILE_MONITOR_OFF_WORD} `, '')).toMatch(/^(rev-parse|symbolic-ref --quiet|(?:--no-optional-locks )?status|ls-files|for-each-ref|stash list|rev-list)/);
    }
    await expectKept(made);
  });

  it('names the ignored files that the removal deletes, at most the cap, says that there are more, and changes nothing', async () => {
    const files = Array.from({ length: 25 }, (_, index) => `cache/file-${String(index).padStart(2, '0')}.log`);
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [ALPHA]: files } } });
    const text = textOf(await outputOf(made, { words: ['alpha'] }));
    expect(text).toContain('The removal deletes more than 20 ignored files: cache/file-00.log, ');
    expect(text).toContain('cache/file-19.log and more.');
    expect(text).not.toContain('file-20');
    await expectKept(made);
  });

  describe('an ignored file with a control character in its name', () => {
    const ESCAPE = String.fromCodePoint(0x1b);
    const NAME = `cache/a${ESCAPE}b\nSTUCK c.log`;
    const dirtyCopy = async (): Promise<Made> =>
      make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [ALPHA]: [NAME, 'dist/'] } } });

    it('prints the name as one clean line, and adds no line of its own', async () => {
      const output = await outputOf(await dirtyCopy(), { words: ['alpha'] });
      const line = output.lines.find((candidate) => candidate.text.startsWith('The removal deletes'));
      expect(line?.text).toBe('The removal deletes 2 ignored files: cache/ab STUCK c.log, dist/.');
      expect(output.lines.every((candidate) => !/[\n\r\t]/.test(candidate.text) && !candidate.text.includes(ESCAPE))).toBe(true);
    });

    it('keeps the name as it is in the JSON, with each control character as an escape', async () => {
      const output = await outputOf(await dirtyCopy(), { words: ['alpha'] });
      const text = renderJson(output.json);
      expect(text).not.toContain(ESCAPE);
      expect(text).toContain('cache/a\\u001bb\\nSTUCK c.log');
    });
  });

  it('says nothing about ignored files when there are none, and says that the branch stays', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const text = textOf(await outputOf(made, { words: ['alpha'] }));
    expect(text).not.toContain('ignored');
    expect(text).toContain(`The branch worker/alpha stays at the commit ${HEAD}.`);
  });

  it('is allowed inside a factory session: it changes nothing', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], env: { FACTORY_SESSION: 'demo' } });
    const output = await outputOf(made, { words: ['alpha'] });
    expect(output.failed).toBe(false);
    await expectNothingChanged(made, ['alpha']);
  });

  it('says that the state is not known for an empty line, also when the pointer is good', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.seed(`${layoutOf(HOME).heartbeatDir}/${made.sessions.get('alpha') ?? ''}`, '');
    const output = await outputOf(made, { words: ['alpha'] });
    expect(output.lines).toContainEqual({ level: 'text', text: 'The state of its session is not known. The dismiss ends it.' });
  });

  it.each<[string, HookEvent | null, string]>([
    ['works', 'UserPromptSubmit', 'Its session does not wait at its prompt now: busy. The dismiss ends it.'],
    ['shows a dialog', 'Notification', 'Its session does not wait at its prompt now: waits. The dismiss ends it.'],
    ['has no event', null, 'The state of its session is not known. The dismiss ends it.'],
  ])('says so when the session %s', async (_name, event, line) => {
    const made = await make({ workers: [{ id: 'alpha', event }] });
    const output = await outputOf(made, { words: ['alpha'] });
    expect(output.failed).toBe(false);
    expect(output.lines).toContainEqual({ level: 'text', text: line });
    expect(textOf(output)).toContain('Nothing changed. Run "factory dismiss alpha --yes" to do it.');
    await expectNothingChanged(made, ['alpha']);
  });

  describe('the inbox and the notes', () => {
    const inboxOf = (id: string): string => workerPathsOf(HOME, id).inboxDir;

    it('names them, carries them in the json, and keeps them', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.seed(`${inboxOf('alpha')}/assignment.md`, 'Build the page.\n');
      made.deps.seed(`${inboxOf('alpha')}/review.md`, 'Looks fine.\n');
      made.deps.seed(workerPathsOf(HOME, 'alpha').notesFile, 'Alpha note.\n');
      const before = [...made.deps.files];
      const output = await outputOf(made, { words: ['alpha'] });
      expect(textOf(output)).toContain(
        `Would move 2 inbox files to a new folder in ${REVIEWS}: assignment.md, review.md.\nWould move the notes file notes.md to a new folder in ${REVIEWS}.`,
      );
      expect(output.json).toMatchObject({ workers: [expect.objectContaining({ inbox: ['assignment.md', 'review.md'], notes: ['notes.md'] })] });
      expect([...made.deps.files]).toEqual(before);
      await expectKept(made);
    });

    it('says one file in the singular, and says nothing for an empty inbox', async () => {
      const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
      made.deps.seed(`${inboxOf('alpha')}/assignment.md`, 'x');
      expect(textOf(await outputOf(made, { words: ['alpha'] }))).toContain('Would move 1 inbox file to ');
      expect(textOf(await outputOf(made, { words: ['beta'] }))).not.toMatch(/inbox|notes/);
    });

    it('names at most the cap, and says that there are more', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      for (let index = 0; index < 23; index += 1) made.deps.seed(`${inboxOf('alpha')}/note-${String(index).padStart(2, '0')}.md`, 'x');
      const text = textOf(await outputOf(made, { words: ['alpha'] }));
      expect(text).toContain('Would move more than 20 inbox files');
      expect(text).toContain('note-00.md');
      expect(text).toContain('note-19.md and more.');
      expect(text).not.toContain('note-20.md');
    });

    it('is a failure when the inbox cannot be read, before any free', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      const broken: Made = {
        ...made,
        deps: { ...made.deps, fs: { ...made.deps.fs, listLimited: async () => failure('cannot list the inbox: EIO') } },
      };
      const error = await errorOf(broken, { words: ['alpha'], yes: true });
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('EIO');
      await expectNothingChanged(made, ['alpha']);
    });

    it('is a failure when a file stands in the place of the inbox folder', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      await made.deps.fs.remove(inboxOf('alpha'));
      made.deps.seed(inboxOf('alpha'), 'not a folder');
      const error = await errorOf(made, { words: ['alpha'], yes: true });
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('it is not a folder');
      await expectNothingChanged(made, ['alpha']);
      expect(made.deps.files.get(inboxOf('alpha'))).toBe('not a folder');
    });

    it('is no fault when the worker has no inbox folder', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      await made.deps.fs.remove(inboxOf('alpha'));
      const output = await outputOf(made, { words: ['alpha'] });
      expect(output.failed).toBe(false);
      expect(textOf(output)).not.toContain('inbox');
    });
  });
});

describe('inboxFilesIn', () => {
  it('lists the names of the files of the inbox of a worker, cut at the cap', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.seed(`${workerPathsOf(HOME, 'alpha').inboxDir}/a.md`, 'x');
    expect(await inboxFilesIn(made.deps, HOME, 'alpha')).toEqual({ ok: true, value: { paths: ['a.md'], reachedCap: false } });
  });

  it('reads one name more than the cap, to know that there are more', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const limits: number[] = [];
    const spy = { ...made.deps, fs: { ...made.deps.fs, listLimited: async (path: string, limit: number) => (limits.push(limit), made.deps.fs.listLimited(path, limit)) } };
    await inboxFilesIn(spy, HOME, 'alpha');
    expect(limits).toEqual([dismissWords.maxInboxShown + 1]);
  });
});

describe('dismiss ID: the work that the removal would lose', () => {
  type Case = readonly [string, GitFixture, string];
  const reviewDeleted = `Check the deleted files with "git -C ${ALPHA} status --short".`;
  const restoreMissing = `If a file that you want to keep is missing, run "git -C ${ALPHA} --literal-pathspecs restore -- PATH".`;
  const beforeCommit = 'Replace PATH with the file path. Restore these files before you commit.';
  const stops: readonly Case[] = [
    ['an untracked file is there', { status: { [ALPHA]: '?? notes/new.md\0' } }, 'notes/new.md'],
    [
      'only a tracked file was deleted',
      { status: { [ALPHA]: ' D src/deleted.ts\0' } },
      `1 file is changed and not saved in Git: src/deleted.ts. ${reviewDeleted} ${restoreMissing} ${beforeCommit}`,
    ],
    [
      'one tracked file changed and another was deleted',
      { status: { [ALPHA]: ' M src/changed.ts\0 D src/deleted.ts\0' } },
      `2 files are changed and not saved in Git: src/changed.ts, src/deleted.ts. ${reviewDeleted} ${restoreMissing} ${beforeCommit}`,
    ],
    [
      'a deletion is staged',
      { status: { [ALPHA]: 'D  src/deleted.ts\0' } },
      `1 file is changed and not saved in Git: src/deleted.ts. ${reviewDeleted} ` +
        `If you want to undo a staged deletion, run "git -C ${ALPHA} --literal-pathspecs restore --staged -- PATH". ${restoreMissing} ${beforeCommit}`,
    ],
    ['a tracked file changed', { status: { [ALPHA]: ' M src/changed.ts\0' } }, '1 file is changed and not saved in Git: src/changed.ts. Commit it, or delete it yourself.'],
    [
      'three files changed',
      { status: { [ALPHA]: ' M a.ts\0?? b.ts\0?? c.ts\0' } },
      '3 files are changed and not saved in Git: a.ts, b.ts, c.ts. Commit them, or delete them yourself.',
    ],
    ['more files changed than a line names', { status: { [ALPHA]: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => ` M ${name}.ts\0`).join('') } }, 'a.ts, b.ts, c.ts, d.ts, e.ts and 2 more'],
    [
      'the commits are on no branch',
      { headBranches: { [ALPHA]: null } },
      `the commit ${HEAD.slice(0, 12)} is on no branch. Put it on a branch with "git -C ${ALPHA} branch NAME ${HEAD}".`,
    ],
  ];

  it.each(stops)('stops the dry run and the free before the pane ends when %s', async (_name, git, reason) => {
    const made = await make({ workers: [{ id: 'alpha' }], git });
    for (const change of [{}, { yes: true }, { yes: true, json: true }]) {
      const output = await outputOf(made, { words: ['alpha'], ...change });
      expect(output.failed).toBe(true);
      expect(output.exitCode).toBe(1);
      expect(output.lines.filter((line) => line.text.startsWith('STUCK:')).map((line) => line.text)).toEqual([expect.stringContaining(reason)]);
      expect(textOf(output)).toContain('run "factory dismiss alpha" again');
      expect(output.json).toMatchObject({ freed: false, workers: [{ id: 'alpha', stuck: [expect.any(String)] }] });
    }
    await expectKept(made);
  });

  it.each<[string, HookEvent | null]>([
    ['works', 'UserPromptSubmit'],
    ['has a state that is not known', null],
  ])('sends no signal to a session that %s when a file is not saved or a commit is on no branch', async (_name, event) => {
    for (const git of [{ status: { [ALPHA]: '?? new.md\0' } }, { headBranches: { [ALPHA]: null } }]) {
      const made = await make({ workers: [{ id: 'alpha', event }], git });
      const output = await outputOf(made, { words: ['alpha'], yes: true });
      expect(output.exitCode).toBe(1);
      expect(textOf(output)).toContain('STUCK:');
      expect(made.deps.terminated).toEqual([]);
      await expectNothingChanged(made, ['alpha']);
      expect(hasPane(made, 'alpha')).toBe(true);
    }
  });

  it('frees a worker whose commits are on its branch and on no remote, reads no remote, and asks nothing', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { remotes: {} } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain(`The branch worker/alpha stays at the commit ${HEAD}.`);
    expect(output.json).toMatchObject({ freed: true, workers: [{ branch: 'worker/alpha', head: HEAD, stuck: [] }] });
    expect(made.git.commands().filter((command) => command.startsWith('fetch'))).toEqual([]);
    expect(made.deps.prompts).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('names the branch that HEAD is on when it is not the branch of the worker', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { headBranches: { [ALPHA]: 'feat/page' } } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(output)).toContain(`The branch feat/page stays at the commit ${HEAD}.`);
  });

  it('frees a worker with HEAD on no branch when a branch holds its commit', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { headBranches: { [ALPHA]: null }, onBranches: [HEAD] } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain(`The commit ${HEAD} stays on another branch.`);
    expect(removals(made)).toEqual([removalOf(ALPHA)]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('frees a worker whose clean work copy has no commit', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { heads: {} } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain('The work copy has no commit.');
  });

  it('gives a warning for an entry of the stash, and frees the worker', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { stashes: { [cloneOf('web')]: 2 } } });
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(dry.failed).toBe(false);
    expect(dry.warnings).toEqual([expect.stringContaining('the stash of the repo holds 2 entries')]);
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(output.warnings).toEqual([expect.stringContaining('The stash stays in the clone.')]);
    expect(made.git.commands().filter((command) => command.startsWith('stash'))).not.toContainEqual(expect.stringMatching(/^stash (?!list)/));
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('gives a warning for a stash that git can not read, and frees the worker', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const deps: FakeDeps = {
      ...made.deps,
      run: async (command, args, options) => (command === 'git' && args.includes('stash') ? exited(128, '', 'fatal: bad object') : made.deps.run(command, args, options)),
    };
    const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(output.warnings).toEqual([expect.stringContaining(`cannot read the stash of ${cloneOf('web')}`)]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });
});

describe('dismiss ID --yes: the free', () => {
  it('ends the pane before it removes the work copy with no force, and deletes the record and its last-seen line', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const pane = paneOf(made, 'alpha');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    const text = textOf(output);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ schema: schemaIds.dismiss, freed: true, workers: [{ ended: true, movedTo: null }] });
    expect(made.events).toEqual(['terminate', 'worktree-remove']);
    expect(made.deps.terminated).toEqual([pane.pid]);
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(removals(made)).toEqual([removalOf(ALPHA)]);
    expect(made.git.calls.find((call) => call.args.includes('worktree'))?.args[1]).toBe(cloneOf('web'));
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(made.deps.dirs.has(workerPathsOf(HOME, 'alpha').dir)).toBe(false);
    expect(lineExists(made, 'alpha')).toBe(false);
    expect(text).toContain(`Ended the pane ${pane.id}`);
    expect(text).toContain(`Removed the work copy ${ALPHA}`);
    expect(text).not.toMatch(/ignored|Moved/);
  });

  it('names the count and the first paths of the ignored files that the removal deletes, and carries them in the json', async () => {
    const files = ['cache/run.log', '.env.local', 'dist/'];
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [ALPHA]: files } } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain('The removal deleted 3 ignored files: cache/run.log, .env.local, dist/.');
    expect(output.json).toMatchObject({ freed: true, workers: [{ id: 'alpha', ignored: files }] });
  });

  it('names the busy state from the last read before the pane ends', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], atLook: (made) => made.turnBusy('alpha') });
    const { id } = paneOf(made, 'alpha');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(output)).toContain(`Ended the pane ${id} of the worker alpha (it was busy).`);
  });

  it('reports the ignored files from after the pane ends in text and JSON', async () => {
    const ignoredFiles = { [ALPHA]: ['old.log'] };
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles } });
    const deps = changingDeps(made, () => { ignoredFiles[ALPHA] = ['last.log']; });
    const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true, json: true });
    expect(textOf(output)).toContain('The removal deleted 1 ignored file: last.log.');
    expect(textOf(output)).not.toContain('old.log');
    expect(output.json).toMatchObject({ freed: true, workers: [{ id: 'alpha', ignored: ['last.log'] }] });
  });

  it('turns off the file monitor in every work copy read without pinning its git folder', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    await outputOf(made, { words: ['alpha'], yes: true });
    const reads = made.git.calls.filter(({ args }) => args[1] === ALPHA);
    expect(reads.length).toBeGreaterThan(0);
    for (const { args } of reads) {
      expect(args.slice(2, 4)).toEqual(['-c', FILE_MONITOR_OFF_WORD]);
      expect(args).not.toContain('--git-dir');
    }
  });

  it('names at most the cap of the ignored files that the removal deletes, and says that there are more', async () => {
    const files = Array.from({ length: 25 }, (_, index) => `cache/file-${String(index).padStart(2, '0')}.log`);
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [ALPHA]: files } } });
    const text = textOf(await outputOf(made, { words: ['alpha'], yes: true }));
    expect(text).toContain('The removal deleted more than 20 ignored files: cache/file-00.log, ');
    expect(text).toContain('cache/file-19.log and more.');
    expect(text).not.toContain('file-20');
  });

  it('runs no branch command, and no output names a forced removal or a branch delete', async () => {
    const outputs: string[] = [];
    const failures = [undefined, "fatal: '/w' contains modified or untracked files, use --force to delete it", "fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"];
    for (const failed of failures) {
      const made = await make({ workers: [{ id: 'alpha' }], git: failed === undefined ? {} : { worktreeRemoveFails: { [cloneOf('web')]: failed } } });
      outputs.push(textOf(await outputOf(made, { words: ['alpha'] })));
      const result = await runDismiss(made.deps, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
      expect(result.ok).toBe(failed === undefined);
      outputs.push(result.ok ? textOf(result.value) : `${result.error.message} ${result.error.hint ?? ''}`);
      expect(made.git.commands().filter((command) => /^(branch|update-ref)/.test(command))).toEqual([]);
    }
    const help = captureSink();
    expect(await runCli(['dismiss', '--help'], createFakeDeps({ cwd: '/w' }), help)).toBe(0);
    outputs.push(help.out.join(''));
    for (const text of outputs) expect(text).not.toMatch(/force|-f\b|branch -[dD]|by hand/);
  });

  it('frees a worker that has no live pane with no process stopped', async () => {
    const made = await make({ workers: [{ id: 'alpha', pane: false }] });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(made.events).toEqual(['worktree-remove']);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(textOf(output)).not.toContain('Ended the pane');
  });

  it('keeps the other workers: their records, panes and last-seen lines stay', async () => {
    const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(await recordState(made, 'beta')).toBe('valid');
    expect(hasPane(made, 'beta')).toBe(true);
    expect(lineExists(made, 'beta')).toBe(true);
  });

  it('frees a worker from inside a factory session, in any pane', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], env: { FACTORY_SESSION: 'demo', TMUX_PANE: '%99' } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('never ends its own pane, and sends no signal before that check', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const own: FakeDeps = { ...made.deps, env: { ...made.deps.env, FACTORY_SESSION: 'demo', TMUX_PANE: paneOf(made, 'alpha').id } };
    const error = await errorOf({ ...made, deps: own }, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('usage');
    expect(error.message).toContain('from its own pane');
    await expectKept(made);
  });

  it('works with no terminal window, as the other commands with --yes do', async () => {
    const made = await make({ workers: [{ id: 'alpha', pane: false }] });
    expect(made.deps.stdinIsTTY).toBe(false);
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
  });

  it('names the unlock command and the step for submodules when git refuses the removal, and both end with the same command', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { worktreeRemoveFails: { [cloneOf('web')]: 'fatal: cannot remove a locked working tree' } } });
    const hint = (await errorOf(made, { words: ['alpha'], yes: true })).hint ?? '';
    expect(hint).toContain(`If it is locked, run "git -C ${cloneOf('web')} worktree unlock ${ALPHA}".`);
    expect(hint).toContain(`If it holds submodules, move the folder ${ALPHA} to another place.`);
    expect(hint).toMatch(/Then run "factory dismiss alpha --yes" again\.$/);
  });

  it.each<[string, 'line' | 'record']>([
    ['the last-seen line', 'line'],
    ['the record folder', 'record'],
  ])('names a command that finishes the free when %s can not be deleted after the work copy is gone', async (_name, fails) => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [ALPHA]: ['cache/run.log'] } } });
    const lineFile = `${layoutOf(HOME).heartbeatDir}/${made.sessions.get('alpha') ?? ''}`;
    const failing = fails === 'line' ? lineFile : workerPathsOf(HOME, 'alpha').recordFile;
    const broken = withFailingRemoves(made.deps, (path) => path === failing, 'EACCES');
    const { message, hint } = await errorOf({ ...made, deps: broken }, { words: ['alpha'], yes: true });
    expect(message).toContain(`removed the work copy ${ALPHA}`);
    expect(message).toContain('The removal deleted 1 ignored file: cache/run.log.');
    expect(message).toContain('Left: delete the last-seen line and the record of the worker alpha.');
    expect(hint).toBe('Run "factory dismiss alpha --yes" again.');
    expect(await recordState(made, 'alpha')).toBe('valid');

    const dry = await outputOf(made, { words: ['alpha'] });
    expect(textOf(dry)).toContain(`The work copy ${ALPHA} is not there.`);
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain(`The work copy ${ALPHA} is not there. Factory did not look for commits there.`);
    expect(removals(made)).toHaveLength(1);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(lineExists(made, 'alpha')).toBe(false);
  });
});

describe('dismiss ID --yes: the inbox and the notes move away', () => {
  const { dir: DIR, inboxDir: INBOX, notesFile: NOTES } = workerPathsOf(HOME, 'alpha');
  const seedFiles = (made: Made): void => {
    made.deps.seed(`${INBOX}/review.md`, 'Looks fine.\n');
    made.deps.seed(`${INBOX}/sub/notes.md`, 'In a folder.\n');
    made.deps.seed(NOTES, 'Alpha note.\n');
  };
  const withFiles = async (setup: Setup = {}): Promise<Made> => {
    const made = await make({ workers: [{ id: 'alpha' }], ...setup });
    seedFiles(made);
    return made;
  };
  it('says where the rest of the files is after a removal that ended in the middle, and how to finish', async () => {
    const made = await withFiles({ git: { ignoredFiles: { [ALPHA]: ['data/', 'local.env'] }, worktreeRemoveFails: { [cloneOf('web')]: 'cannot remove copy' } } });
    made.deps.seed(`${ALPHA}/data/part.db`, 'one');
    let began = false;
    const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
      if (args.includes('worktree') && args.includes('remove')) began = true;
      // Git deletes its record of the work copy also when a file stays.
      if (began && args[1] === ALPHA) return exited(128);
      return made.deps.run(command, args, options);
    } };
    const { message, hint } = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(message).toContain('The removal deleted 1 ignored file: local.env.');
    expect(message).toContain('Files in these ignored folders can be gone too: data/.');
    expect(message).toContain(`The files that are left are in ${ALPHA}.`);
    expect(hint).toBe(`Copy each file that you want to keep out of ${ALPHA}. Then move or delete that folder. Then run "factory dismiss alpha --yes" again.`);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  it('claims no deletion when git refuses the removal before it begins', async () => {
    const made = await withFiles({ git: { ignoredFiles: { [ALPHA]: ['data/'] }, worktreeRemoveFails: { [cloneOf('web')]: 'the work copy is locked' } } });
    made.deps.seed(`${ALPHA}/data/part.db`, 'one');
    const { message, hint } = await errorOf(made, { words: ['alpha'], yes: true });
    expect(message).not.toMatch(/gone|deleted|left are/);
    expect(hint).toContain('worktree unlock');
  });

  it('names only ignored paths that are gone after a failed removal', async () => {
    const files = ['gone/', 'stays', 'unreadable'];
    const made = await withFiles({ git: { ignoredFiles: { [ALPHA]: files }, worktreeRemoveFails: { [cloneOf('web')]: 'cannot remove copy' } } });
    made.deps.seed(`${ALPHA}/gone/log`, 'one');
    made.deps.seed(`${ALPHA}/stays`, 'two');
    const deps: FakeDeps = { ...made.deps,
      run: async (command, args, options) => {
        if (args.includes('worktree') && args.includes('remove')) await made.deps.fs.remove(`${ALPHA}/gone`);
        return made.deps.run(command, args, options);
      },
      fs: { ...made.deps.fs, lstat: (path) => path === `${ALPHA}/unreadable`
        ? Promise.resolve(failure('cannot check this file')) : made.deps.fs.lstat(path) },
    };
    const { message } = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(message).toContain('The removal deleted 1 ignored file: gone/.');
    expect(message).not.toMatch(/stays|unreadable/);
  });

  it('caps the names when a failed removal deletes more than twenty ignored files', async () => {
    const files = Array.from({ length: 22 }, (_, index) => `cache/file-${index}`);
    const made = await withFiles({ git: { ignoredFiles: { [ALPHA]: files }, worktreeRemoveFails: { [cloneOf('web')]: 'cannot remove copy' } } });
    for (const path of files) made.deps.seed(`${ALPHA}/${path}`, 'text');
    const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
      if (args.includes('worktree') && args.includes('remove')) await made.deps.fs.remove(`${ALPHA}/cache`);
      return made.deps.run(command, args, options);
    } };
    const { message } = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(message).toContain('The removal deleted more than 20 ignored files: cache/file-0,');
    expect(message).not.toContain('cache/file-20');
  });

  it('puts the inbox and notes back if Git cannot read ignored files just before removal', async () => {
    const ignoredReadFails: Record<string, string> = {};
    const made = await withFiles({ git: { ignoredReadFails } });
    const deps = changingDeps(made, () => { ignoredReadFails[ALPHA] = 'fatal: unable to read the index'; });
    const result = await runDismiss(deps, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('fatal: unable to read the index') } });
    expect(made.deps.files.get(`${INBOX}/review.md`)).toBe('Looks fine.\n');
    expect(made.deps.files.get(NOTES)).toBe('Alpha note.\n');
    expect(made.deps.dirs.has(`${REVIEWS}/alpha`)).toBe(false);
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  const expectFilesIn = (made: Made, folder: string): void => {
    expect(made.deps.files.get(`${folder}/inbox/review.md`)).toBe('Looks fine.\n');
    expect(made.deps.files.get(`${folder}/inbox/sub/notes.md`)).toBe('In a folder.\n');
    expect(made.deps.files.get(`${folder}/notes.md`)).toBe('Alpha note.\n');
  };
  const expectFilesBack = (made: Made): void => {
    expect(made.deps.files.get(`${INBOX}/review.md`)).toBe('Looks fine.\n');
    expect(made.deps.files.get(NOTES)).toBe('Alpha note.\n');
  };
  /** The deps in which a rename to a path that `fails` matches is a failure. */
  const withFailingMoves = (made: Made, fails: (from: string, to: string) => boolean): Made => ({
    ...made,
    deps: {
      ...made.deps,
      fs: { ...made.deps.fs, rename: async (from, to) => (fails(from, to) ? failure(`cannot rename ${from}: EACCES`) : made.deps.fs.rename(from, to)) },
    },
  });

  it('moves both to a folder with the id of the worker, before git removes the work copy', async () => {
    const made = await withFiles();
    const seen: boolean[] = [];
    const deps: FakeDeps = {
      ...made.deps,
      run: (command, args, options) => {
        if (args.includes('worktree')) seen.push(made.deps.files.has(`${REVIEWS}/alpha/inbox/review.md`), made.deps.files.has(NOTES));
        return made.deps.run(command, args, options);
      },
    };
    const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(seen).toEqual([true, false]);
    expectFilesIn(made, `${REVIEWS}/alpha`);
    expect(textOf(output)).toContain(`Moved 2 inbox files to ${REVIEWS}/alpha: review.md, sub.\nMoved the notes file notes.md to ${REVIEWS}/alpha.`);
    expect(output.json).toMatchObject({ workers: [{ inbox: ['review.md', 'sub'], notes: ['notes.md'], movedTo: `${REVIEWS}/alpha` }] });
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('names extra entries in the dry run and moves entries above the display cap', async () => {
    const made = await withFiles();
    const names = Array.from({ length: 22 }, (_, index) => `extra-${String(index).padStart(2, '0')}.txt`);
    for (const name of names) made.deps.seed(`${DIR}/${name}`, name);
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(textOf(dry)).toContain(`Would move more than 20 other entries to a new folder in ${REVIEWS}: ${names.slice(0, 20).join(', ')} and more.`);
    expect(dry.json).toMatchObject({ workers: [{ otherFiles: { paths: names.slice(0, 20), reachedCap: true } }] });
    const freed = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(freed)).toContain(`Moved more than 20 other entries to ${REVIEWS}/alpha: ${names.slice(0, 20).join(', ')} and more.`);
    expect(freed.json).toMatchObject({ freed: true, workers: [{ otherFiles: { paths: names.slice(0, 20), reachedCap: true } }] });
    expect(names.every((name) => made.deps.files.get(`${REVIEWS}/alpha/${name}`) === name)).toBe(true);
  });

  it('moves an extra file, folder and link without changing the target', async () => {
    const home = await mkdtemp(join(tmpdir(), 'factory-dismiss-'));
    try {
      const { dir } = workerPathsOf(home, 'alpha');
      await mkdir(join(dir, 'folder'), { recursive: true });
      await writeFile(join(dir, 'file.txt'), 'file');
      await writeFile(join(dir, 'folder', 'nested.txt'), 'nested');
      const target = join(home, 'target');
      await writeFile(target, 'target');
      await symlink(target, join(dir, 'link'));
      const result = await moveWorkerFiles(createNodeDeps(), home, 'alpha');
      expect(result.ok).toBe(true);
      const to = join(layoutOf(home).reviewsDir, 'alpha');
      expect(await readFile(join(to, 'file.txt'), 'utf8')).toBe('file');
      expect(await readFile(join(to, 'folder', 'nested.txt'), 'utf8')).toBe('nested');
      expect(await readlink(join(to, 'link'))).toBe(target);
      expect(await readFile(target, 'utf8')).toBe('target');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps and names the original folder when the read bound leaves entries', async () => {
    const made = await withFiles();
    for (let i = 0; i < 260; i += 1) made.deps.seed(`${DIR}/extra-${String(i).padStart(3, '0')}`, String(i));
    const freed = await outputOf(made, { words: ['alpha'], yes: true });
    expect(textOf(freed)).toContain(`The folder ${DIR} stays with these entries:`);
    expect(freed.json).toMatchObject({ freed: true, workers: [{ otherFiles: { remaining: { folder: DIR, paths: expect.arrayContaining(['extra-259']) } } }] });
    expect(made.deps.files.get(`${DIR}/extra-259`)).toBe('259');
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('keeps and names a file that arrives after the moves', async () => {
    const made = await withFiles();
    const deps = { ...made.deps, run: (command: string, args: readonly string[], options?: Parameters<FakeDeps['run']>[2]) => {
      if (args.includes('worktree')) made.deps.seed(`${DIR}/late.txt`, 'late work');
      return made.deps.run(command, args, options);
    } };
    const freed = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(textOf(freed)).toContain(`The folder ${DIR} stays with these entries: late.txt.`);
    expect(freed.json).toMatchObject({ freed: true, workers: [{ otherFiles: { remaining: { folder: DIR, paths: ['late.txt'], reachedCap: false } } }] });
    expect(made.deps.files.get(`${DIR}/late.txt`)).toBe('late work');
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('keeps and names an extra entry when its rename fails', async () => {
    const made = await withFiles();
    made.deps.seed(`${DIR}/extra.txt`, 'work');
    const freed = await outputOf(withFailingMoves(made, (from) => from === `${DIR}/extra.txt`), { words: ['alpha'], yes: true });
    expect(freed.json).toMatchObject({ freed: true, workers: [{ otherFiles: { paths: [], remaining: { paths: ['extra.txt'] } } }] });
    expect(made.deps.files.get(`${DIR}/extra.txt`)).toBe('work');
  });

  it('uses a local reviews folder when the reviews link leads to another disk', async () => {
    const made = await withFiles({ links: { [REVIEWS]: '/another-disk/reviews' } });
    made.deps.seedDir('/another-disk/reviews');
    made.deps.seed(`${DIR}/extra.txt`, 'work');
    const deps: FakeDeps = { ...made.deps, fs: { ...made.deps.fs,
      rename: (from, to) => to.startsWith(`${REVIEWS}/`)
        ? Promise.resolve(failure(`cannot rename ${from}: EXDEV`)) : made.deps.fs.rename(from, to),
      removeEmptyDir: (path) => made.deps.fs.removeEmptyDir(path.replace(`${REVIEWS}/`, '/another-disk/reviews/')),
    } };
    const result = await runDismiss(deps, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const folder = `${HOME}/.factory/state/reviews/alpha`;
    expectFilesIn(made, folder);
    expect(made.deps.files.get(`${folder}/extra.txt`)).toBe('work');
    expect(textOf(result.value)).toContain(`Moved 1 other entry to ${folder}: extra.txt.`);
    expect(result.value.json).toMatchObject({ freed: true, workers: [{ movedTo: folder }] });
    expect(await made.deps.fs.lstat(`${REVIEWS}/alpha`)).toEqual(ok(null));
  });

  it('moves the notes alone when the inbox is empty', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.seed(NOTES, 'Alpha note.\n');
    await outputOf(made, { words: ['alpha'], yes: true });
    expect([...made.deps.files.keys()].filter((path) => path.startsWith(REVIEWS))).toEqual([`${REVIEWS}/alpha/notes.md`]);
  });

  it('moves a file that arrives after the look', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const output = await outputOf({ ...made, deps: changingDeps(made, seedFiles) }, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expectFilesIn(made, `${REVIEWS}/alpha`);
    expect(textOf(output)).toContain(`Moved 2 inbox files to ${REVIEWS}/alpha: review.md, sub.`);
    expect(textOf(output)).toContain(`Moved the notes file notes.md to ${REVIEWS}/alpha.`);
    expect(output.json).toMatchObject({ workers: [{ inbox: ['review.md', 'sub'], notes: ['notes.md'] }] });
  });

  it('keeps the files of the other workers', async () => {
    const made = await withFiles({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
    const beta = workerPathsOf(HOME, 'beta').notesFile;
    made.deps.seed(beta, 'Beta note.\n');
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(made.deps.files.get(beta)).toBe('Beta note.\n');
  });

  it('takes the first free name, and never replaces an earlier review folder, an empty one or a file', async () => {
    const made = await withFiles();
    made.deps.seed(`${REVIEWS}/alpha/inbox/review.md`, 'An earlier review.\n');
    made.deps.seed(`${REVIEWS}/alpha/notes.md`, 'Earlier notes.\n');
    made.deps.seedDir(`${REVIEWS}/alpha-2`);
    made.deps.seed(`${REVIEWS}/alpha-3`, 'A file.\n');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.json).toMatchObject({ workers: [{ movedTo: `${REVIEWS}/alpha-4` }] });
    expectFilesIn(made, `${REVIEWS}/alpha-4`);
    expect(made.deps.files.get(`${REVIEWS}/alpha/inbox/review.md`)).toBe('An earlier review.\n');
    expect(made.deps.files.get(`${REVIEWS}/alpha/notes.md`)).toBe('Earlier notes.\n');
    expect(made.deps.files.get(`${REVIEWS}/alpha-3`)).toBe('A file.\n');
    expect([...made.deps.files.keys()].filter((path) => path.startsWith(`${REVIEWS}/alpha-2/`))).toEqual([]);
  });

  /** The pane ended, and everything else of the worker is as it was. */
  const expectWorkerKept = async (made: Made): Promise<void> => {
    expect(removals(made)).toEqual([]);
    expect(made.deps.dirs.has(ALPHA)).toBe(true);
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(lineExists(made, 'alpha')).toBe(true);
    expectFilesBack(made);
  };

  it('stops after a bounded number of names, with everything in place', async () => {
    const made = await withFiles();
    for (let number = 1; number <= 100; number += 1) made.deps.seedDir(`${REVIEWS}/${number === 1 ? 'alpha' : `alpha-${number}`}`);
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toContain('has no free folder name');
    expect(error.hint).toBe(`Move folders of alpha out of ${REVIEWS}. Run "factory dismiss alpha --yes" again.`);
    await expectWorkerKept(made);
  });

  it.each([
    ['the inbox', INBOX],
    ['the notes', NOTES],
  ])('stops when the move of %s fails, with the work copy, the inbox, the notes and the record in place', async (_name, path) => {
    const made = await withFiles();
    const error = await errorOf(withFailingMoves(made, (from) => from === path), { words: ['alpha'], yes: true });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`cannot move ${path}`);
    expect(error.message).toContain('Done before this fault: ended the pane');
    expect(error.message).toContain(`Left: remove the work copy ${ALPHA}, and move the files of the worker, and delete the last-seen line and the record of the worker alpha.`);
    expect(error.hint).toBe('Run "factory dismiss alpha --yes" again.');
    await expectWorkerKept(made);
    expect(made.deps.dirs.has(`${REVIEWS}/alpha`)).toBe(false);
    expect((await outputOf(made, { words: ['alpha'], yes: true })).failed).toBe(false);
    expectFilesIn(made, `${REVIEWS}/alpha`);
  });

  it('names the new path of the inbox when the notes do not move and the inbox does not go back', async () => {
    const made = await withFiles();
    const error = await errorOf(withFailingMoves(made, (from, to) => from === NOTES || to === INBOX), { words: ['alpha'], yes: true });
    expect(error.message).toContain(`The files of the worker are now in ${REVIEWS}/alpha/inbox.`);
    expect(made.deps.files.get(`${REVIEWS}/alpha/inbox/review.md`)).toBe('Looks fine.\n');
    expect(made.deps.files.get(NOTES)).toBe('Alpha note.\n');
    expect(removals(made)).toEqual([]);
  });

  const REFUSED: GitFixture = { worktreeRemoveFails: { [cloneOf('web')]: 'fatal: contains modified or untracked files, use --force to delete it' } };

  it('moves all entries back to the worker when git refuses the removal', async () => {
    const made = await withFiles({ git: REFUSED });
    const extra = `${DIR}/extra.txt`;
    made.deps.seed(extra, 'original');
    let movedBeforeRemoval = false;
    const deps: FakeDeps = { ...made.deps, run: (command, args, options) => {
      if (args.includes('worktree')) movedBeforeRemoval = made.deps.files.has(`${REVIEWS}/alpha/extra.txt`);
      return made.deps.run(command, args, options);
    } };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(movedBeforeRemoval).toBe(true);
    expect(made.deps.files.get(extra)).toBe('original');
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('contains modified or untracked files');
    expect(error.message).toContain('Done before this fault: ended the pane');
    expect(error.message).toContain('move the files of the worker');
    expect(error.message).not.toContain(REVIEWS);
    expectFilesBack(made);
    expect(made.deps.dirs.has(`${REVIEWS}/alpha`)).toBe(false);
    expect(made.deps.dirs.has(DIR)).toBe(true);
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(lineExists(made, 'alpha')).toBe(true);
  });

  it('prints the new paths when git refuses and the files do not go back', async () => {
    const made = await withFiles({ git: REFUSED });
    const error = await errorOf(withFailingMoves(made, (from) => from.startsWith(REVIEWS)), { words: ['alpha'], yes: true });
    expect(error.message).toContain(`The files of the worker are now in ${REVIEWS}/alpha/inbox and ${REVIEWS}/alpha/notes.md.`);
    expect(error.message).not.toContain('move the files of the worker');
    expect(error.hint).toContain('Then run "factory dismiss alpha --yes" again.');
    expectFilesIn(made, `${REVIEWS}/alpha`);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  it('does not replace a file that the worker folder got in the meantime when it moves the files back', async () => {
    const made = await withFiles({ git: REFUSED });
    const deps: FakeDeps = {
      ...made.deps,
      run: (command, args, options) => {
        if (args.includes('worktree')) made.deps.seed(NOTES, 'New notes.\n');
        return made.deps.run(command, args, options);
      },
    };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain(`The files of the worker are now in ${REVIEWS}/alpha/notes.md.`);
    expect(made.deps.files.get(NOTES)).toBe('New notes.\n');
    expect(made.deps.files.get(`${REVIEWS}/alpha/notes.md`)).toBe('Alpha note.\n');
    expect(made.deps.files.get(`${INBOX}/review.md`)).toBe('Looks fine.\n');
  });
});

describe('dismiss ID: the stop mark of the worker', () => {
  const { dir, stoppedFile } = workerPathsOf(HOME, 'alpha');
  const withMark = async (): Promise<Made> => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.seed(stoppedFile, 'a mark\n');
    return made;
  };

  it('is not named as an entry that moves', async () => {
    const made = await withMark();
    expect(textOf(await outputOf(made, { words: ['alpha'] }))).not.toContain('stopped');
  });

  it('is removed with the folder of the worker, and moves to no reviews folder', async () => {
    const made = await withMark();
    await outputOf(made, { words: ['alpha'], yes: true });
    expect([...made.deps.files.keys()].filter((path) => path.endsWith('/stopped'))).toEqual([]);
    expect(made.deps.dirs.has(dir)).toBe(false);
  });
});

describe('dismiss ID: the background counts of the worker', () => {
  const COUNTS = `${layoutOf(HOME).backgroundDir}/alpha.json`;
  const OTHERS = `${layoutOf(HOME).backgroundDir}/beta.json`;
  const withCounts = async (): Promise<Made> => {
    const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
    made.deps.seed(COUNTS, 'the counts of alpha\n');
    made.deps.seed(OTHERS, 'the counts of beta\n');
    return made;
  };

  it('keeps the file in a dry run', async () => {
    const made = await withCounts();
    await outputOf(made, { words: ['alpha'] });
    expect(made.deps.files.get(COUNTS)).toBe('the counts of alpha\n');
  });

  it('removes the file of this worker only, and moves it to no reviews folder', async () => {
    const made = await withCounts();
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(made.deps.files.has(COUNTS)).toBe(false);
    expect([...made.deps.files.values()]).not.toContain('the counts of alpha\n');
    expect(made.deps.files.get(OTHERS)).toBe('the counts of beta\n');
  });

  it('keeps the record when the file cannot be removed, so a second run finishes', async () => {
    const made = await withCounts();
    const faulty = withFailingRemoves(made.deps, (path) => path === COUNTS);
    await errorOf({ ...made, deps: faulty }, { words: ['alpha'], yes: true });
    expect(await recordState(made, 'alpha')).toBe('valid');
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(made.deps.files.has(COUNTS)).toBe(false);
  });

  it('finishes when the counts folder is a link, and removes nothing through it', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [layoutOf(HOME).backgroundDir]: '/elsewhere' } });
    made.deps.seed(COUNTS, 'the counts of alpha\n');
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(made.deps.files.get(COUNTS)).toBe('the counts of alpha\n');
  });
});

describe('dismiss ID --yes: the session', () => {
  it.each<[string, HookEvent | null]>([
    ['works', 'UserPromptSubmit'],
    ['shows a dialog', 'Notification'],
    ['has a state that is not known', null],
  ])('ends a session that %s, and frees the worker', async (_name, event) => {
    const made = await make({ workers: [{ id: 'alpha', event }] });
    const pane = paneOf(made, 'alpha');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain(`Ended the pane ${pane.id}`);
    expect(made.deps.terminated).toEqual([pane.pid]);
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(removals(made)).toEqual([removalOf(ALPHA)]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('ends a session that begins to work after the look', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], atLook: (turned) => turned.turnBusy('alpha') });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('frees a stopped worker whose last event is busy: it has no process to end', async () => {
    const made = await make({ workers: [{ id: 'alpha', event: 'UserPromptSubmit', pane: false }] });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
  });

  it('names an open item in the dry run and after the free, and frees the worker with no question', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const port = portOf({ alpha: knownItem('B-7', { open: ['B-7', 'B-9'] }) });
    const dry = await outputOf(made, { words: ['alpha'] }, port);
    expect(dry.failed).toBe(false);
    const freed = await outputOf(made, { words: ['alpha'], yes: true }, port);
    expect(freed.failed).toBe(false);
    expect(freed.json).toMatchObject({ freed: true, workers: [{ openItems: ['B-7', 'B-9'] }] });
    for (const item of ['B-7', 'B-9']) {
      const line = `The open item ${item} names the worker alpha. To change that, run "factory item unassign ${item}".`;
      expect(textOf(dry)).toContain(line);
      expect(textOf(freed)).toContain(line);
    }
    expect(made.deps.prompts).toEqual([]);
  });

  it('frees a worker whose work item is not known', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ workers: [{ openItems: null }] });
  });

  it('gives exit 3 and ends nothing when another folder owns the session of the node, so that session keeps running', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], tmux: { sessions: { [NODE]: '/other/node' } } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('not-ready');
    expect(made.tmux.sessions().has(NODE)).toBe(true);
    await expectNothingChanged(made, ['alpha']);
    expect(hasPane(made, 'alpha')).toBe(true);
  });
});

describe('dismiss ID: the path of the work copy', () => {
  it('removes the work copy of the project and the id, and not the path that the record holds', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const file = workerPathsOf(HOME, 'alpha').recordFile;
    const text = made.deps.files.get(file) ?? '';
    const changed = text.replace(ALPHA, '/elsewhere/alpha').replace('worker/alpha', 'main');
    expect(changed).toContain('"/elsewhere/alpha"');
    expect(changed).toContain('"main"');
    made.deps.seed(file, changed);
    made.deps.seed('/elsewhere/alpha/keep.txt', 'keep');
    const dry = textOf(await outputOf(made, { words: ['alpha'] }));
    expect(dry).toContain(`Would remove the work copy ${ALPHA}.`);
    expect(dry).toContain('The branch worker/alpha stays');
    await outputOf(made, { words: ['alpha'], yes: true });
    expect(removals(made)).toEqual([removalOf(ALPHA)]);
    expect(JSON.stringify(made.git.calls)).not.toContain('/elsewhere');
    expect(made.deps.files.get('/elsewhere/alpha/keep.txt')).toBe('keep');
  });

  it('frees a worker whose work copy is a folder of another repo only after the user moved it away', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { repos: { [ALPHA]: { topLevel: false } } } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toBe(`the work copy ${ALPHA} of the worker alpha is not a git work tree`);
    expect(error.hint).toBe('Move it to another folder to keep its files. Run "factory dismiss alpha" again.');
    await expectKept(made);

    await made.deps.fs.rename(ALPHA, '/elsewhere/alpha');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(removals(made)).toEqual([]);
    expect(made.deps.files.has('/elsewhere/alpha/.git')).toBe(true);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('is a failure when the project of the worker is not in the config', async () => {
    const made = await make({ workers: [{ id: 'alpha', project: 'api' }] });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toBe('the project api of the worker alpha is not in the config of this node');
    expect(error.hint).toBe('Add the project to the config. Run "factory dismiss alpha" again.');
    await expectNothingChanged(made, ['alpha']);
  });

  it('is a failure when the clone of the project is gone', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { repos: { [cloneOf('web')]: { topLevel: false } } } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toContain(`the clone of the project web (${cloneOf('web')}) is not a git work tree`);
    await expectNothingChanged(made, ['alpha']);
  });
});

/** The path checks at the end of `worker reset`. */
describe('dismiss --idle', () => {
  const fleet: readonly Seed[] = [
    { id: 'alpha' },
    { id: 'beta' },
    { id: 'gamma', project: 'api' },
    { id: 'delta', recent: true },
    { id: 'eps' },
  ];
  const items = { alpha: NONE, beta: NONE, gamma: NONE, delta: NONE, eps: busyWith('item 3') };
  const config = withProject(sampleConfig(), 'api');

  const idleFleet = (change: Partial<Setup> = {}): Promise<Made> => make({ workers: fleet, config, ...change });

  it('lists the idle workers with their state, the ignored files by name and the stops, and changes nothing', async () => {
    const made = await idleFleet({ git: { status: { [copyOf('beta')]: ' M b.ts\0' }, ignoredFiles: { [ALPHA]: ['cache/run.log', 'dist/'] } } });
    made.deps.seed(`${workerPathsOf(HOME, 'alpha').dir}/extra.txt`, 'work');
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(rowsOf(made, 3)).toEqual([
      ['ID', 'PROJECT', 'STATE', 'IGNORED'],
      ['alpha', 'web', 'at prompt', '2'],
      ['beta', 'web', 'at prompt', '0'],
      ['gamma', 'api', 'at prompt', '0'],
    ]);
    expect(made.deps.written.join('').split('\n').slice(4)).toEqual([
      'alpha: The removal deletes 2 ignored files: cache/run.log, dist/.',
      `alpha: Would move 1 other entry to a new folder in ${REVIEWS}: extra.txt.`,
      'beta: STUCK: 1 file is changed and not saved in Git: b.ts. Commit it, or delete it yourself.',
      '',
    ]);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({
      workers: [
        { id: 'alpha', ignored: ['cache/run.log', 'dist/'], ignoredCount: 2, ignoredMore: false, stuck: [],
          otherFiles: { paths: ['extra.txt'], reachedCap: false } },
        { id: 'beta', ignored: [], ignoredCount: 0, stuck: [expect.stringContaining('b.ts')] },
        { id: 'gamma' },
      ],
    });
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
    expect(made.deps.prompts).toEqual([]);
  });

  it('says "more than" the cap and "and more" for a list that is cut', async () => {
    const many = Array.from({ length: 24 }, (_, index) => `cache/file-${String(index).padStart(2, '0')}.log`);
    const made = await idleFleet({ git: { ignoredFiles: { [ALPHA]: many } } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(rowsOf(made, 1)[1]).toEqual(['alpha', 'web', 'at prompt', 'more than 20']);
    expect(made.deps.written.join('')).toMatch(/^alpha: The removal deletes more than 20 ignored files: .*cache\/file-19\.log and more\.$/m);
    expect(output.json).toMatchObject({ workers: expect.arrayContaining([expect.objectContaining({ id: 'alpha', ignoredCount: 20, ignoredMore: true })]) });
  });

  it('does not stop the list when the read of one worker fails, and refuses the pick of that worker before the first change', async () => {
    const fails: Record<string, string> = { [copyOf('beta')]: 'fatal: unable to read the index' };
    const made = await idleFleet({
      git: { ignoredReadFails: fails },
      terminal: { answer: 'alpha beta' },
      atPrompt: () => { delete fails[copyOf('beta')]; },
    });
    const error = await errorOf(made, { idle: true }, portOf(items));
    expect(rowsOf(made, 3)[2]).toEqual(['beta', 'web', 'at prompt', '-']);
    expect(made.deps.written.join('')).toMatch(/^beta: .*unable to read the index/m);
    expect(error.message).toContain('unable to read the index');
    await expectNothingChanged(made, ['alpha', 'beta']);
  });

  it('writes the list before it asks which workers to dismiss, and writes it once', async () => {
    let shown = '';
    const made = await idleFleet({
      terminal: { answer: 'alpha' },
      git: { ignoredFiles: { [ALPHA]: ['cache/run.log', 'dist/'] } },
      atPrompt: (typing) => {
        shown = typing.deps.written.join('');
      },
    });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(shown).toContain('cache/run.log, dist/');
    expect(made.deps.written.join('')).toBe(shown);
    expect(textOf(output)).not.toContain('IGNORED');
    expect(textOf(output)).toContain('The removal deleted 2 ignored files: cache/run.log, dist/.');
  });

  it('says so when no worker is idle', async () => {
    const made = await idleFleet();
    const output = await outputOf(made, { idle: true });
    expect(textOf(output)).toContain('No idle');
    expect(output.failed).toBe(false);
  });

  it('lists and changes nothing with a closed standard input, and says how to pick', async () => {
    const made = await idleFleet({ piped: '' });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.failed).toBe(false);
    expect(made.deps.written.join('')).toMatch(/^alpha\s+web/m);
    expect(textOf(output)).toContain('Nothing picked. Nothing changed.');
    expect(textOf(output)).toContain('run "factory dismiss --idle" in a terminal window, or give the ids on its standard input');
    expect(made.deps.prompts).toEqual([]);
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
  });

  it('frees the workers that the standard input names, also inside a factory session', async () => {
    const made = await idleFleet({ piped: 'alpha gamma\n', env: { FACTORY_SESSION: 'demo' } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.failed).toBe(false);
    expect(made.deps.prompts).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(await recordState(made, 'gamma')).toBe('absent');
    expect(await recordState(made, 'beta')).toBe('valid');
  });

  it('keeps stdout for the document with --json, and shows the table in the question', async () => {
    const piped = await idleFleet({ piped: 'alpha' });
    const output = await outputOf(piped, { idle: true, json: true }, portOf(items));
    expect(output.json).toMatchObject({ freed: true, picked: ['alpha'] });
    expect(piped.deps.written).toEqual([]);
    const asked = await idleFleet({ terminal: { answer: '' } });
    await outputOf(asked, { idle: true, json: true }, portOf(items));
    expect(asked.deps.written).toEqual([]);
    expect(asked.deps.prompts[0]).toMatch(/^alpha\s+web/m);
  });

  it('refuses the pick of its own pane before the first change, also as the second worker of the pick', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha beta' } });
    const own: FakeDeps = { ...made.deps, env: { ...made.deps.env, FACTORY_SESSION: 'demo', TMUX_PANE: paneOf(made, 'beta').id } };
    const error = await errorOf({ ...made, deps: own }, { idle: true }, portOf(items));
    expect(error.message).toContain('from its own pane');
    await expectNothingChanged(made, ['alpha', 'beta']);
  });

  it('ends only the panes that the owner picks on a terminal window, and frees those workers', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha gamma' } });
    const pane = (id: string) => paneOf(made, id).pid;
    const [alphaPid, gammaPid] = [pane('alpha'), pane('gamma')];
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.failed).toBe(false);
    expect(made.deps.prompts).toHaveLength(1);
    expect(made.deps.terminated.sort()).toEqual([alphaPid, gammaPid].sort());
    for (const id of ['beta', 'delta', 'eps']) {
      expect(hasPane(made, id)).toBe(true);
      expect(await recordState(made, id)).toBe('valid');
    }
    for (const id of ['alpha', 'gamma']) {
      expect(hasPane(made, id)).toBe(false);
      expect(await recordState(made, id)).toBe('absent');
    }
    expect(removals(made).sort()).toEqual([removalOf(copyOf('alpha')), removalOf(copyOf('gamma', 'api'))].sort());
  });

  it('names the count and the first paths of the ignored files that each free deletes, and carries them in the json', async () => {
    const alphaFiles = ['cache/run.log', 'dist/'];
    const gammaFiles = ['.env.local'];
    const made = await idleFleet({
      terminal: { answer: 'alpha gamma' },
      git: { ignoredFiles: { [copyOf('alpha')]: alphaFiles, [copyOf('gamma', 'api')]: gammaFiles } },
    });
    const output = await outputOf(made, { idle: true }, portOf(items));
    const text = textOf(output);
    expect(output.failed).toBe(false);
    expect(text).toContain('The removal deleted 2 ignored files: cache/run.log, dist/.');
    expect(text).toContain('The removal deleted 1 ignored file: .env.local.');
    expect(output.json).toMatchObject({
      freed: true,
      workers: expect.arrayContaining([
        expect.objectContaining({ id: 'alpha', ignored: alphaFiles }),
        expect.objectContaining({ id: 'gamma', ignored: gammaFiles }),
      ]),
    });
    expect(removals(made)).toHaveLength(2);
  });

  it('gives the final facts of each freed worker in piped JSON', async () => {
    const ignoredFiles = { [ALPHA]: ['early.log'] };
    const made = await idleFleet({ piped: 'alpha', git: { ignoredFiles } });
    const { inboxDir, notesFile } = workerPathsOf(HOME, 'alpha');
    made.deps.seed(`${inboxDir}/review.md`, 'Review.');
    made.deps.seed(notesFile, 'Note.');
    made.deps.seedDir(`${REVIEWS}/alpha`);
    const deps = changingDeps(made, () => { ignoredFiles[ALPHA] = ['last.log', 'dist/']; });
    const output = await outputOf({ ...made, deps }, { idle: true, json: true }, portOf(items));
    expect(output.json).toMatchObject({
      freed: true,
      workers: [
        { id: 'alpha', branch: 'worker/alpha', ended: true, movedTo: `${REVIEWS}/alpha-2`, inbox: ['review.md'], notes: ['notes.md'],
          ignored: ['last.log', 'dist/'], ignoredCount: 2, ignoredMore: false },
        { id: 'beta' },
        { id: 'gamma' },
      ],
    });
    expect(textOf(output)).toContain('The removal deleted 2 ignored files: last.log, dist/.');
  });

  it.each([false, true])('names the exact moves and ignored files after a later fault with piped ids (json: %s)', async (json) => {
    const ignoredFiles = { [ALPHA]: ['early.log'], [copyOf('beta')]: ['beta.log'] };
    const made = await idleFleet({ piped: 'alpha beta gamma', git: { ignoredFiles, worktreeRemoveFails: { [cloneOf('api')]: 'fatal: locked' } } });
    for (const id of ['alpha', 'beta']) made.deps.seed(workerPathsOf(HOME, id).notesFile, 'Note.');
    made.deps.seed(`${workerPathsOf(HOME, 'beta').dir}/extra.txt`, 'work');
    made.deps.seedDir(`${REVIEWS}/alpha`);
    const deps = changingDeps(made, () => { ignoredFiles[ALPHA] = ['last.log']; });
    const error = await errorOf({ ...made, deps }, { idle: true, json }, portOf(items));
    expect(error.message).toContain('fatal: locked');
    expect(error.message).toContain('Freed before this fault: alpha, beta.');
    expect(error.message).toContain(`alpha: Moved the notes file notes.md to ${REVIEWS}/alpha-2. The removal deleted 1 ignored file: last.log.`);
    expect(error.message).toContain(`beta: Moved the notes file notes.md to ${REVIEWS}/beta. Moved 1 other entry to ${REVIEWS}/beta: extra.txt. The removal deleted 1 ignored file: beta.log.`);
    expect(error.message).not.toContain('early.log');
  });

  it('changes nothing for an empty answer', async () => {
    const made = await idleFleet({ terminal: { answer: '   ' } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(textOf(output)).toContain('Nothing picked');
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
  });

  it('keeps the pane of a picked worker whose work changed while the user typed, prints STUCK, and still frees the others', async () => {
    const status: Record<string, string> = {};
    const made = await idleFleet({
      terminal: { answer: 'alpha beta' },
      git: { status, stashes: { [cloneOf('web')]: 1 } },
      atPrompt: () => {
        status[copyOf('beta')] = '?? late.md\0';
      },
    });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.exitCode).toBe(1);
    expect(output.lines.filter((line) => line.text.startsWith('STUCK:')).map((line) => line.text)).toEqual([expect.stringContaining('late.md')]);
    expect(output.json).toMatchObject({ picked: ['alpha', 'beta'], stuck: ['beta'] });
    expect(output.warnings).toEqual([expect.stringContaining('the stash of the repo holds 1 entry')]);
    expect(hasPane(made, 'beta')).toBe(true);
    expect(await recordState(made, 'beta')).toBe('valid');
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('sends nothing to a picked worker that begins to work while the user types, and names the workers that it freed before', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha beta' }, atPrompt: (turned) => turned.turnBusy('beta') });
    const error = await errorOf(made, { idle: true }, portOf(items));
    expect(error.message).toContain('the worker beta is busy');
    expect(error.message).toContain('Freed before this fault: alpha.');
    expect(error.hint).toBe(
      'Wait until it waits at its prompt, and run "factory dismiss --idle" again. Or run "factory dismiss beta --yes": it ends the session in each state.',
    );
    expect(hasPane(made, 'beta')).toBe(true);
    expect(made.deps.terminated).toHaveLength(1);
    expect(await recordState(made, 'beta')).toBe('valid');
    expect(await recordState(made, 'alpha')).toBe('absent');

    expect((await outputOf(made, { words: ['beta'], yes: true })).failed).toBe(false);
    expect(await recordState(made, 'beta')).toBe('absent');
  });

  it.each<[string, string, Seed]>([
    ['a worker that is not there', 'ghost', { id: 'alpha' }],
    ['a worker that is not idle', 'delta', { id: 'delta', recent: true }],
    ['a busy worker', 'alpha', { id: 'alpha', event: 'UserPromptSubmit' }],
    ['a worker whose state is not known', 'alpha', { id: 'alpha', event: null, percentOnly: true }],
    ['a worker with no live pane', 'alpha', { id: 'alpha', pane: false }],
  ])('refuses the pick of %s with a remedy, exit 1, and ends nothing', async (_name, pick, seed) => {
    const made = await make({ workers: [{ id: 'zed' }, seed], terminal: { answer: `zed ${pick}` } });
    const error = await errorOf(made, { idle: true }, portOf({ alpha: pick === 'alpha' && seed.event === 'UserPromptSubmit' ? busyWith('B-1') : NONE, delta: NONE, zed: NONE }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the worker ${pick} is not in the list of idle workers`);
    expect(error.hint).toBe('Run "factory status" to see the state of each worker, or run "factory dismiss --idle" again.');
    await expectNothingChanged(made, [seed.id, 'zed']);
    expect(hasPane(made, 'zed')).toBe(true);
  });

  it('does not list a worker with no live pane, or a state that is not known', async () => {
    const made = await make({
      workers: [{ id: 'alpha', pane: false }, { id: 'beta', event: null, percentOnly: true }],
    });
    const output = await outputOf(made, { idle: true }, portOf({ alpha: NONE, beta: NONE }));
    expect(textOf(output)).toContain('No idle');
    expect(output.json).toMatchObject({ workers: [] });
  });

  describe('the work item gates the list and the pick', () => {
    const TWO: readonly Seed[] = [{ id: 'alpha' }, { id: 'beta' }];

    it('lists no worker with open work and no worker with an unknown work item, though each is idle', async () => {
      const made = await make({ workers: [...TWO, { id: 'gamma' }] });
      const output = await outputOf(made, { idle: true }, portOf({ alpha: NONE, beta: busyWith('item 3') }));
      expect(rowsOf(made, 1).slice(1)).toEqual([['alpha', 'web', 'at prompt', '0']]);
      expect(output.json).toMatchObject({ workers: [{ id: 'alpha' }] });
    });

    it('lists a worker with a known work item and no open work, whatever else the board holds of it', async () => {
      const made = await make({ workers: TWO });
      const done = knownItem(null, { closed: ['B-1'], parked: ['B-2'], mergedPrHeads: [HEAD] });
      const output = await outputOf(made, { idle: true }, portOf({ alpha: done, beta: NONE }));
      expect(output.json).toMatchObject({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
    });

    it('refuses the pick of an idle worker that has open work, and ends nothing', async () => {
      const made = await make({ workers: TWO, terminal: { answer: 'alpha beta' } });
      const error = await errorOf(made, { idle: true }, portOf({ alpha: busyWith('item 3'), beta: NONE }));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('alpha');
      await expectNothingChanged(made, ['alpha', 'beta']);
    });

    it('refuses the pick of an idle worker that has an unknown work item, and ends nothing', async () => {
      const made = await make({ workers: TWO, terminal: { answer: 'alpha beta' } });
      const error = await errorOf(made, { idle: true }, portOf({ beta: NONE }));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('alpha');
      await expectNothingChanged(made, ['alpha', 'beta']);
    });
  });

  it('ends nothing when another folder owns the session of the node, so that session keeps running', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha' }, tmux: { sessions: { [NODE]: '/other/node' } } });
    const error = await errorOf(made, { idle: true }, portOf(items));
    expect(error.kind).toBe('not-ready');
    expect(made.tmux.sessions().has(NODE)).toBe(true);
    expect(made.deps.prompts).toEqual([]);
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
  });

  it('reports a json object with the idle workers and what the owner picked', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha' } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.json).toMatchObject({ schema: schemaIds.dismiss, idle: true });
    expect(JSON.stringify(output.json)).toContain('alpha');
  });
});

describe('dismiss --idle: the work items come from the board', () => {
  const BOARD_FILE = join(layoutOf(HOME).stateDir, files.board);
  const WORKERS: readonly Seed[] = [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }];
  /** Alpha has no item, beta has an item in progress, and gamma has a closed item. */
  const BOARD = boardText([itemRecord('B-1', { status: 'doing', lane: 'beta' }), itemRecord('B-2', { status: 'done', lane: 'gamma' })]);

  const withBoard = async (text: string | undefined, change: Partial<Setup> = {}): Promise<Made> => {
    const made = await make({ workers: WORKERS, config: sampleConfigWithBoard(), ...change });
    if (text !== undefined) made.deps.seed(BOARD_FILE, text);
    return made;
  };

  const BOARD_PORT = boardWorkItems(recipes);

  const folderWorker = async (): Promise<Made> => {
    const made = await withBoard(BOARD);
    made.deps.seed('/owner/work/keep.txt', 'keep this file');
    made.deps.seed(workerPathsOf(HOME, 'alpha').recordFile, JSON.stringify({
      schema: schemaIds.workerRecord, id: 'alpha', folder: '/owner/work', created_at: made.deps.now().toISOString(),
    }));
    return made;
  };

  it('lists the idle copy worker but not the idle folder worker', async () => {
    const made = await folderWorker();
    const before = [...made.deps.files];
    const sink = captureSink();
    expect(await runCli(['dismiss', '--idle', '--home', HOME, '--json'], made.deps, sink), sink.errors.join('')).toBe(0);
    const json: { readonly workers: readonly { readonly id: string }[] } = JSON.parse(sink.out.join(''));
    expect(json.workers.map(({ id }) => id)).toEqual(['gamma']);
    expect(made.events).toEqual([]);
    expect([...made.deps.files]).toEqual(before);
  });

  it('lists the workers that the board says have no open work, and not the worker with an item in progress', async () => {
    const made = await withBoard(BOARD);
    const output = await outputOf(made, { idle: true }, BOARD_PORT);
    expect(rowsOf(made, 2).slice(1).map(([id]) => id)).toEqual(['alpha', 'gamma']);
    expect(output.warnings).toEqual([]);
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
  });

  it('gives the board to the command line: dismiss --idle through runCli lists the idle workers', async () => {
    const made = await withBoard(BOARD);
    const sink = captureSink();
    expect(await runCli(['dismiss', '--idle', '--home', HOME, '--json'], made.deps, sink)).toBe(0);
    const json: { readonly workers: readonly { readonly id: string }[] } = JSON.parse(sink.out.join(''));
    expect(json.workers.map((worker) => worker.id)).toEqual(['alpha', 'gamma']);
  });

  it('lists no worker when the setup has no board block', async () => {
    const made = await withBoard(BOARD, { config: sampleConfig() });
    const output = await outputOf(made, { idle: true }, BOARD_PORT);
    expect(textOf(output)).toContain('No idle');
    expect(output.warnings).toEqual([]);
  });

  it.each([
    ['a board file that is not there', undefined],
    ['a board file that is not JSON', 'not json'],
  ])('lists no worker, with a warning that names the board file, for %s', async (_name, text) => {
    const made = await withBoard(text);
    const output = await outputOf(made, { idle: true }, BOARD_PORT);
    expect(textOf(output)).toContain('No idle');
    expect(output.warnings).toHaveLength(1);
    expect(output.warnings[0]).toContain(files.board);
  });

});

const BOARD_FILE = join(layoutOf(HOME).stateDir, files.board);

describe('dismiss ID --yes: the second look at the commits', () => {
  const DETACHED = { [ALPHA]: null };

  it('keeps the work copy when the session makes a commit on no branch after the first look', async () => {
    const headBranches: Record<string, string | null> = {};
    const heads: Record<string, string> = { [ALPHA]: HEAD };
    const made = await make({ workers: [{ id: 'alpha' }], git: { headBranches, heads, onBranches: [HEAD] } });
    made.deps.seed(workerPathsOf(HOME, 'alpha').notesFile, 'Alpha note.\n');
    const commit = (): void => {
      headBranches[ALPHA] = null;
      heads[ALPHA] = OLDER;
    };
    const error = await errorOf({ ...made, deps: changingDeps(made, commit) }, { words: ['alpha'], yes: true });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`the commit ${OLDER.slice(0, 12)} is on no branch`);
    expect(error.message).toContain('Done before this fault: ended the pane');
    expect(error.message).toContain(`Left: remove the work copy ${ALPHA}`);
    expect(error.hint).toBe(`Put it on a branch with "git -C ${ALPHA} branch NAME ${OLDER}". Run "factory dismiss alpha --yes" again.`);
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(lineExists(made, 'alpha')).toBe(true);
    expect(made.deps.files.get(workerPathsOf(HOME, 'alpha').notesFile)).toBe('Alpha note.\n');
  });

  it('frees the worker when HEAD leaves its branch and a branch holds the new commit', async () => {
    const headBranches: Record<string, string | null> = {};
    const heads: Record<string, string> = { [ALPHA]: HEAD };
    const made = await make({ workers: [{ id: 'alpha' }], git: { heads, headBranches, onBranches: [OLDER] } });
    const deps = changingDeps(made, () => {
      Object.assign(headBranches, DETACHED);
      heads[ALPHA] = OLDER;
    });
    const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain(`The commit ${OLDER} stays on another branch.`);
    expect(output.json).toMatchObject({ workers: [{ branch: null, head: OLDER }] });
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('keeps the work copy when Git cannot read a detached HEAD after the pane ends', async () => {
    const headBranches: Record<string, string | null> = {};
    const made = await make({ workers: [{ id: 'alpha' }], git: { headBranches } });
    const changed = changingDeps(made, () => { headBranches[ALPHA] = null; });
    const deps: FakeDeps = {
      ...changed,
      run: async (command, args, options) =>
        command === 'git' && args[1] === ALPHA && args.includes('rev-parse') && args.at(-1) === 'HEAD' && headBranches[ALPHA] === null
          ? exited(128) : changed.run(command, args, options),
    };
    const result = await runDismiss(deps, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(`cannot read the last commit of ${ALPHA}: git exited with 128`) },
    });
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  it('keeps the work copy when git can not read the commits after the pane ended', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const deps: FakeDeps = {
      ...made.deps,
      run: async (command, args, options) =>
        args.includes('symbolic-ref') && args[1] === ALPHA && made.events.includes('terminate') ? exited(128, '', 'fatal: bad HEAD') : made.deps.run(command, args, options),
    };
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(error.message).toContain('bad HEAD');
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  describe('the state lock of the free', () => {
    const LOCK_FILE = join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
    const { recordFile, notesFile } = workerPathsOf(HOME, 'alpha');

    it('holds the lock from the second look to the delete of the record, in the order of the steps', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.seed(notesFile, 'Alpha note.\n');
      const lineFile = `${layoutOf(HOME).heartbeatDir}/${made.sessions.get('alpha') ?? ''}`;
      const trail: string[] = [];
      const note = (step: string): void => {
        trail.push(`${step}:${made.deps.files.has(LOCK_FILE) ? 'held' : 'free'}`);
      };
      const deps: FakeDeps = {
        ...made.deps,
        terminate: (pid) => {
          note('end the pane');
          return made.deps.terminate(pid);
        },
        run: (command, args, options) => {
          if (args.includes('symbolic-ref') && args[1] === ALPHA) note('look at the commits');
          if (args.includes('--ignored') && args[1] === ALPHA) note('read ignored files');
          if (args.includes('worktree')) note('remove the work copy');
          return made.deps.run(command, args, options);
        },
        fs: {
          ...made.deps.fs,
          rename: (from, to) => {
            if (from === notesFile) note('move the notes');
            return made.deps.fs.rename(from, to);
          },
          remove: (path) => {
            if (path === lineFile) note('delete the line');
            return made.deps.fs.remove(path);
          },
          removeFile: (path) => {
            if (path === recordFile) note('delete the record');
            return made.deps.fs.removeFile(path);
          },
        },
      };
      const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
      expect(output.failed).toBe(false);
      expect(trail).toEqual([
        'look at the commits:free',
        'read ignored files:free',
        'end the pane:free',
        'look at the commits:held',
        'move the notes:held',
        'read ignored files:held',
        'remove the work copy:held',
        'delete the line:held',
        'delete the record:held',
      ]);
      expect(made.deps.files.has(LOCK_FILE)).toBe(false);
    });

    it('frees nothing more when another process holds the lock, and names the pane that ended', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.seed(LOCK_FILE, 'another-holder\n');
      const error = await errorOf(made, { words: ['alpha'], yes: true });
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('another process holds the lock');
      expect(error.message).toContain('Done before this fault: ended the pane');
      expect(error.hint).toContain('factory dismiss alpha');
      expect(removals(made)).toEqual([]);
      expect(await recordState(made, 'alpha')).toBe('valid');
      expect(lineExists(made, 'alpha')).toBe(true);
    });
  });
});

describe('the checks of dismiss', () => {
  /** The worker alpha on a node of the factory list. */
  const listedMake = async (setup: Setup = {}): Promise<Made> => {
    const config = setup.config ?? sampleConfig();
    const made = await make({ workers: [{ id: 'alpha' }], ...setup, config });
    registerRoot(made.deps, HOME, config.core.node.id);
    return made;
  };

  /** One run of the command line, as a person types it. */
  const runOn = async (made: Made, words: readonly string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
    const sink = captureSink();
    const code = await runCli(['dismiss', ...words, '--home', HOME], made.deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };

  /** The board of alpha: its one item is closed, so the idle list holds alpha. */
  const seedClosedItem = (made: Made): void => made.deps.seed(BOARD_FILE, boardText([itemRecord('B-1', { status: 'done', lane: 'alpha' })]));

  it('dismiss --idle shows the list, then stops at the time limit when the input stays open with no bytes', async () => {
    const made = await listedMake({ config: sampleConfigWithBoard() });
    seedClosedItem(made);
    const input = new PassThrough();
    const stdin = process.stdin;
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { readStdin, prompt } = createNodeDeps();
    const run = runOn({ ...made, deps: { ...made.deps, readStdin, prompt } }, ['--idle']);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(made.deps.written.join('')).toMatch(/IGNORED[^\n]*\nalpha\s+web/);
      await vi.advanceTimersByTimeAsync(hookNames.stdinTimeoutMs - 1);
      expect(input.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const pending = Symbol('still waits for input');
      const result = await Promise.race([run, Promise.resolve().then(() => pending)]);
      expect(result).toMatchObject({ code: 1, err: expect.stringContaining('cannot read stdin: ETIMEDOUT') });
      await expectNothingChanged(made, ['alpha']);
    } finally {
      input.end();
      await run;
      vi.useRealTimers();
      Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    }
  });

  it('dismiss --idle keeps the worker when piped input is over the byte cap', async () => {
    const made = await listedMake({ config: sampleConfigWithBoard(), piped: `alpha\n${'x'.repeat(64 * 1024)}` });
    seedClosedItem(made);
    const result = await runOn(made, ['--idle']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('larger than 65536 bytes');
    await expectNothingChanged(made, ['alpha']);
  });

  it('dismiss --yes --force is a usage error, and nothing changes', async () => {
    const made = await listedMake();
    const result = await runOn(made, ['alpha', '--yes', '--force']);
    expect(result.code).toBe(2);
    await expectKept(made);
  });

  describe('the idle pick', () => {
    it('keeps a worker that joins the idle list after the owner sees it', async () => {
      const both = (status: string) => boardText([
        itemRecord('B-1', { status: 'done', lane: 'alpha' }), itemRecord('B-2', { status, lane: 'beta' }),
      ]);
      const made = await listedMake({
        workers: [{ id: 'alpha' }, { id: 'beta' }], config: sampleConfigWithBoard(), terminal: { answer: 'beta' },
        atPrompt: (current) => current.deps.seed(BOARD_FILE, both('done')),
      });
      made.deps.seed(BOARD_FILE, both('doing'));
      const result = await runOn(made, ['--idle']);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain('the worker beta is not in the list');
      await expectNothingChanged(made, ['alpha', 'beta']);
    });

    it('keeps the picked worker if its project changes after the owner sees the list', async () => {
      const nextCopy = copyOf('alpha', 'api');
      const nextAdmin = adminOf('alpha', 'api');
      const record = workerPathsOf(HOME, 'alpha').recordFile;
      const made = await listedMake({
        config: withProject(sampleConfigWithBoard(), 'api'), terminal: { answer: 'alpha' },
        git: pushedGit(HOME, [{ id: 'alpha' }, { id: 'alpha', project: 'api' }]),
        atPrompt: ({ deps }) => deps.seed(record, (deps.files.get(record) ?? '').replace(ALPHA, nextCopy).replace('"web"', '"api"')),
      });
      made.deps.seed(`${nextCopy}/.git`, `gitdir: ${nextAdmin}\n`);
      made.deps.seed(`${nextAdmin}/gitdir`, `${nextCopy}/.git\n`);
      seedClosedItem(made);
      const result = await runOn(made, ['--idle']);
      expect(made.deps.written.join('')).toMatch(/\nalpha\s+web\s/);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain('the project of the worker alpha changed');
      expect(await readWorkerRecord(made.deps, HOME, 'alpha')).toMatchObject({ ok: true, value: { record: { project: 'api' } } });
      await expectNothingChanged(made, ['alpha']);
    });

    it('dismiss --idle frees only a worker of the idle list: a pick that is not listed frees nothing', async () => {
      const made = await listedMake({ config: sampleConfigWithBoard(), terminal: { answer: 'alpha zeta' } });
      seedClosedItem(made);
      const result = await runOn(made, ['--idle']);
      expect(result.code, result.out).toBe(1);
      expect(result.err).toContain('the worker zeta is not in the list of idle workers');
      await expectNothingChanged(made, ['alpha']);
    });
  });
});

describe('dismiss ID: a worker with a folder', () => {
  const FOLDER = '/owner/work';
  const settingsOf = (folder: string): string => `${folder}/.claude/settings.local.json`;
  const SETTINGS = settingsOf(FOLDER);
  const BACKUP_NAME = '2030-01-02T03-04-05-678Z-claude-settings-worker-alpha.json';
  const BACKUP = join(layoutOf(HOME).backupsDir, BACKUP_NAME);
  const MINE = { type: 'command', command: 'my-line' };
  const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  const OLD = jsonText({ model: 'opus', statusLine: MINE, idleCompaction: true, permissions: { allow: ['Read'] } });
  /** The file as a launch leaves it: the values of Factory in the place of the old ones, and the hooks of Factory. */
  const launched = (change: Readonly<Record<string, unknown>> = {}): string => jsonText({
    model: 'opus', statusLine: ownSettingsEntries.statusLine, idleCompaction: false, permissions: { allow: ['Read'] },
    hooks: ownSettingsEntries.hooks, ...change,
  });
  /** The facts of a launch that wrote `text` over a file whose old text is in the backup, or over no file. */
  const factsOf = (text: string = launched(), before: SettingsFacts['before'] = { backup: BACKUP_NAME }): SettingsFacts =>
    ({ before, sha256: sha256Hex(text), idle: false });

  interface FolderSetup extends Omit<Setup, 'workers'> {
    readonly folder?: string;
    /** The text of the settings file of the folder, or null for no file. */
    readonly settings?: string | null;
    /** The text of the backup that the record names, or null for no file. */
    readonly old?: string | null;
    readonly userFiles?: Readonly<Record<string, string>>;
    readonly alpha?: Partial<Seed>;
    readonly others?: readonly Seed[];
  }

  /** The worker alpha with a folder, beside the worker beta with a work copy. */
  const folderNode = async (setup: FolderSetup = {}): Promise<Made> => {
    const { folder = FOLDER, settings = launched(), old = OLD, userFiles = { [`${folder}/keep.txt`]: 'keep these bytes\n' },
      alpha = {}, others = [{ id: 'beta' }], ...rest } = setup;
    const made = await make({ env: { HOME: '/owner' }, ...rest, workers: [{ id: 'alpha', folder, facts: factsOf(), ...alpha }, ...others] });
    for (const [path, text] of Object.entries(userFiles)) made.deps.seed(path, text);
    if (settings !== null) made.deps.seed(settingsOf(folder), settings);
    if (old !== null) made.deps.seed(BACKUP, old);
    return made;
  };

  const filesUnder = (made: Made, root: string): ReadonlyMap<string, string> =>
    new Map([...made.deps.files].filter(([path]) => path.startsWith(`${root}/`)));
  const recordFileOf = (id: string): string => workerPathsOf(HOME, id).recordFile;
  const backupNameOf = (made: Made, id: string): unknown =>
    (JSON.parse(made.deps.files.get(recordFileOf(id)) ?? 'null') as Record<string, unknown>)['settings_backup'];
  const free = (made: Made, change: Partial<DismissOptions> = {}, port: WorkItemPort = unknownPort): Promise<CommandOutput> =>
    outputOf(made, { words: ['alpha'], yes: true, ...change }, port);
  const workerOf = (output: CommandOutput): unknown => (output.json as unknown as { readonly workers: readonly unknown[] }).workers[0];

  it('changes nothing in a dry run, and names the folder, the settings file, the backup and each value', async () => {
    const made = await folderNode();
    const before = [...made.deps.files];
    const output = await outputOf(made, { words: ['alpha'] });
    const text = textOf(output);
    expect(text).toContain('Would end the pane');
    expect(text).toContain(`The folder ${FOLDER} and its files stay.`);
    expect(text).toContain(`The settings file ${SETTINGS} would be back as it was.`);
    expect(text).toContain(`Would delete the backup ${BACKUP}, which is not needed then.`);
    expect(text).toContain('Would give back your value of statusLine and idleCompaction.');
    expect(text).toContain('Would delete the record of the worker alpha');
    expect(text).toContain('Run "factory dismiss alpha --yes" to do it.');
    expect(text).not.toMatch(/work copy|branch/);
    expect(workerOf(output)).toEqual({
      id: 'alpha', project: null, folder: FOLDER, openItems: null, stuck: [], settingsFile: SETTINGS,
      settingsBackup: BACKUP, backupNamedBy: null, backupCopy: null, settingsState: 'as-before', givenBack: ['statusLine', 'idleCompaction'],
      stays: [], notGivenBack: null, inbox: [], otherFiles: { paths: [], reachedCap: false },
    });
    expect([...made.deps.files]).toEqual(before);
    expect(made.events).toEqual([]);
    expect(hasPane(made, 'alpha')).toBe(true);
  });

  it('ends the pane, writes the old file back, and removes only the record, the line and the backup', async () => {
    const made = await folderNode();
    const folderBefore = filesUnder(made, FOLDER);
    const copyBefore = filesUnder(made, copyOf('beta'));
    const betaRecord = made.deps.files.get(recordFileOf('beta'));
    const output = await free(made);
    expect(textOf(output)).toContain('Gave back your value of statusLine and idleCompaction.');
    expect(textOf(output)).toContain(`The folder ${FOLDER} and its files stay.`);
    expect(textOf(output)).toContain('Deleted the record of the worker alpha.');
    expect(textOf(output)).toContain(`The settings file ${SETTINGS} is back as it was.`);
    expect(textOf(output)).not.toContain('hook');
    expect(filesUnder(made, FOLDER)).toEqual(new Map([...folderBefore, [SETTINGS, OLD]]));
    expect(made.deps.files.has(BACKUP)).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(lineExists(made, 'alpha')).toBe(false);
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(hasPane(made, 'beta')).toBe(true);
    expect(made.deps.files.get(recordFileOf('beta'))).toBe(betaRecord);
    expect(filesUnder(made, copyOf('beta'))).toEqual(copyBefore);
    expect(made.events).toEqual(['terminate']);
    expect(made.git.commands()).toEqual([]);
    expect(workerOf(output)).toMatchObject({ ended: true, stuck: [], givenBack: ['statusLine', 'idleCompaction'] });
  });

  it.each([
    { name: 'a status line that the user changed', change: { statusLine: { type: 'command', command: 'later-line' } }, kept: 'statusLine', given: 'idleCompaction' },
    { name: 'a status line that the user removed', change: { statusLine: undefined }, kept: 'statusLine', given: 'idleCompaction' },
    { name: 'an idle value that the user changed', change: { idleCompaction: 'never' }, kept: 'idleCompaction', given: 'statusLine' },
  ])('keeps $name later, and says so', async ({ change, kept, given }) => {
    const made = await folderNode({ settings: launched(change) });
    const output = await free(made);
    expect(textOf(output)).toContain(`${kept} stays as it is: it is not the value that factory writes.`);
    expect(textOf(output)).toContain(`Gave back your value of ${given}.`);
    const stored = JSON.parse(made.deps.files.get(SETTINGS) ?? 'null') as Record<string, unknown>;
    expect(stored[kept]).toEqual((change as Record<string, unknown>)[kept]);
    expect(stored[given]).toEqual((JSON.parse(OLD) as Record<string, unknown>)[given]);
    expect(stored).not.toHaveProperty('hooks');
    expect(textOf(output)).toContain(`Removed the entries of factory from ${SETTINGS}. Your later changes stay. The new text has an indent of two spaces.`);
    expect(textOf(output)).toContain(`The backup ${BACKUP} stays.`);
    expect(made.deps.files.get(BACKUP)).toBe(OLD);
    expect(workerOf(output)).toMatchObject({ settingsState: 'changed', givenBack: [given], stays: [kept] });
  });

  it('deletes the backup when each replaced value is back in a file with a later key of the user', async () => {
    const made = await folderNode({ settings: launched({ later: 'mine' }) });
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(textOf(dry)).toContain(`Would delete the backup ${BACKUP}, which is not needed then.`);
    const output = await free(made);
    expect(JSON.parse(made.deps.files.get(SETTINGS) ?? 'null')).toEqual({ ...(JSON.parse(OLD) as object), later: 'mine' });
    expect(textOf(output)).toContain(`Deleted the backup ${BACKUP}, which is not needed then.`);
    expect(made.deps.files.has(BACKUP)).toBe(false);
    expect(workerOf(output)).toMatchObject({ settingsState: 'changed', givenBack: ['statusLine', 'idleCompaction'], stays: [] });
  });

  it('keeps the backup when a changed file holds no entry of factory, because the command writes nothing', async () => {
    const present = jsonText({ ...(JSON.parse(OLD) as object), later: 'mine' });
    const made = await folderNode({ settings: present });
    const output = await free(made);
    expect(made.deps.files.get(SETTINGS)).toBe(present);
    expect(textOf(output)).toContain(`The backup ${BACKUP} stays.`);
    expect(made.deps.files.get(BACKUP)).toBe(OLD);
    expect(workerOf(output)).toMatchObject({ settingsState: 'changed', givenBack: [], stays: [] });
  });

  it.each([
    ['no status line and no idle value', jsonText({ model: 'opus' })],
    ['the status line of Factory', jsonText({ model: 'opus', statusLine: ownSettingsEntries.statusLine })],
  ])('writes the old file back and gives no value back when the backup holds %s of the user', async (_name, old) => {
    const made = await folderNode({ old });
    const output = await free(made);
    expect(textOf(output)).not.toContain('Gave back');
    expect(made.deps.files.get(SETTINGS)).toBe(old);
  });

  it('writes no settings file when the record holds no facts, and says so', async () => {
    // A write of the file would change these bytes.
    const present = `${launched()}\n`;
    const made = await folderNode({ alpha: { facts: undefined }, settings: present, old: null });
    const output = await free(made);
    expect(textOf(output)).toContain('No value is given back: factory recorded no write of the settings file for the worker alpha.');
    expect(made.deps.files.get(SETTINGS)).toBe(present);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it.each([
    ['a folder with changes', FOLDER, { [`${FOLDER}/.git/HEAD`]: 'ref: refs/heads/main\n', [`${FOLDER}/changed.txt`]: 'not committed\n' }],
    ['a folder with no git repository', FOLDER, { [`${FOLDER}/sub/notes.txt`]: 'notes\n' }],
    ['a project clone inside the factory', cloneOf('web'), { [`${cloneOf('web')}/changed.txt`]: 'not committed\n' }],
  ])('leaves %s whole: only the settings file changes', async (_name, folder, userFiles) => {
    const made = await folderNode({ folder, userFiles });
    const before = filesUnder(made, folder);
    await free(made);
    expect(filesUnder(made, folder)).toEqual(new Map([...before, [settingsOf(folder), OLD]]));
    expect(made.git.commands()).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('removes the background counts of the worker', async () => {
    const made = await folderNode();
    const counts = `${layoutOf(HOME).backgroundDir}/alpha.json`;
    made.deps.seed(counts, 'the counts of alpha\n');
    await free(made);
    expect([...made.deps.files.values()]).not.toContain('the counts of alpha\n');
  });

  it('gives the old settings back through a settings file that is a link, and the link stays', async () => {
    const target = '/owner/other.json';
    const made = await folderNode({
      settings: null, userFiles: { [`${dirname(SETTINGS)}/keep.txt`]: 'keep these bytes\n', [target]: launched() }, links: { [SETTINGS]: target },
    });
    await free(made);
    expect(made.deps.files.get(target)).toBe(OLD);
    expect(await made.deps.fs.lstat(SETTINGS)).toEqual({ ok: true, value: 'link' });
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(hasPane(made, 'alpha')).toBe(false);
  });

  it('ends an idle pane and removes the record when the folder is gone, and writes nothing there', async () => {
    const made = await folderNode({ settings: null, userFiles: {} });
    const before = filesUnder(made, '/owner');
    const output = await free(made);
    expect(textOf(output)).toContain(`No value is given back, and factory writes nothing in ${SETTINGS}:`);
    expect(filesUnder(made, '/owner')).toEqual(before);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(hasPane(made, 'alpha')).toBe(false);
  });

  it('gives the settings back in a folder that became a link', async () => {
    const moved = '/owner/moved';
    const made = await folderNode({
      settings: null, userFiles: { [`${moved}/keep.txt`]: 'keep\n', [`${moved}/.claude/settings.local.json`]: launched() }, links: { [FOLDER]: moved },
    });
    await free(made);
    expect(filesUnder(made, moved)).toEqual(new Map([[`${moved}/keep.txt`, 'keep\n'], [`${moved}/.claude/settings.local.json`, OLD]]));
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(hasPane(made, 'alpha')).toBe(false);
  });

  it.each<{ readonly name: string; readonly setup: FolderSetup; readonly reason: string }>([
    { name: 'the settings file is empty', setup: { settings: '' }, reason: 'is not a JSON object' },
    { name: 'the settings file starts with a byte order mark', setup: { settings: `\uFEFF${launched()}` }, reason: 'is not a JSON object' },
    { name: 'the settings file is not JSON', setup: { settings: 'not JSON\n' }, reason: 'is not a JSON object' },
    { name: 'the settings file holds a list', setup: { settings: '[]\n' }, reason: 'is not a JSON object' },
    { name: 'the backup is gone', setup: { old: null }, reason: 'is gone' },
    { name: 'the backup is not JSON', setup: { old: 'not JSON\n' }, reason: 'is not a JSON object' },
  ])('removes the record and writes nothing when $name', async ({ setup, reason }) => {
    const made = await folderNode(setup);
    const before = [filesUnder(made, '/owner'), made.deps.files.get(BACKUP)];
    const output = await free(made);
    const line = textOf(output).split('\n').find((candidate) => candidate.startsWith('No value is given back'));
    expect(line).toContain(reason);
    expect([filesUnder(made, '/owner'), made.deps.files.get(BACKUP)]).toEqual(before);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(output.failed).toBe(false);
  });

  it('removes the record and writes nothing when the settings file is not UTF-8', async () => {
    const made = await folderNode();
    made.deps.invalidUtf8.add(SETTINGS);
    const output = await free(made);
    expect(textOf(output)).toContain('not valid UTF-8');
    expect(made.deps.files.get(SETTINGS)).toBe(launched());
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('does not make the settings file again when the user removed it, and keeps the backup', async () => {
    const made = await folderNode({ settings: null });
    const before = filesUnder(made, FOLDER);
    const output = await free(made);
    expect(textOf(output)).toContain(`The settings file ${SETTINGS} is not there. Factory does not make it again.`);
    expect(textOf(output)).toContain(`The backup ${BACKUP} stays.`);
    expect(filesUnder(made, FOLDER)).toEqual(before);
    expect(made.deps.files.get(BACKUP)).toBe(OLD);
    expect(workerOf(output)).toMatchObject({ settingsState: 'deleted' });
  });

  it.each([
    ['factory made the folder .claude', 'folder' as const, false],
    ['factory made only the file', 'file' as const, true],
  ])('removes the file that factory made when %s', async (_name, made_, folderStays) => {
    const made = await folderNode({ alpha: { facts: factsOf(launched(), { made: made_ }) }, old: null });
    const output = await free(made);
    expect(textOf(output)).toContain(`Removed the settings file ${SETTINGS}, which factory made.`);
    expect(textOf(output).includes(`Removed the folder ${FOLDER}/.claude`)).toBe(!folderStays);
    expect(made.deps.files.has(SETTINGS)).toBe(false);
    expect((await made.deps.fs.lstat(`${FOLDER}/.claude`))).toEqual(ok(folderStays ? 'dir' : null));
    expect(workerOf(output)).toMatchObject({ settingsState: 'removed', settingsBackup: null });
  });

  it('keeps the folder .claude that holds a file of the user, and says why in one line', async () => {
    const made = await folderNode({
      alpha: { facts: factsOf(launched(), { made: 'folder' }) }, old: null,
      userFiles: { [`${FOLDER}/.claude/CLAUDE.md`]: 'mine\n' },
    });
    const dry = textOf(await outputOf(made, { words: ['alpha'] }));
    expect(dry).toContain(`Would remove the folder ${FOLDER}/.claude, which factory made, if nothing else is in it.`);
    const output = await free(made);
    expect(textOf(output).split('\n').filter((line) => line.startsWith(`The folder ${FOLDER}/.claude stays:`))).toHaveLength(1);
    expect(filesUnder(made, FOLDER)).toEqual(new Map([[`${FOLDER}/.claude/CLAUDE.md`, 'mine\n']]));
  });

  it('says in one line that the backup stays when it cannot be removed', async () => {
    const made = await folderNode();
    const output = await free({ ...made, deps: withFailingRemoves(made.deps, (path) => path === BACKUP, 'EACCES') });
    expect(textOf(output)).toContain(`The backup ${BACKUP} stays: cannot remove ${BACKUP}: EACCES.`);
    expect(made.deps.files.get(SETTINGS)).toBe(OLD);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it.each<[string, HookEvent | null]>([
    ['works', 'UserPromptSubmit'],
    ['has a state that is not known', null],
  ])('ends a session that %s, gives the settings back and deletes the record', async (_name, event) => {
    const made = await folderNode({ alpha: { event } });
    await free(made);
    expect(made.deps.terminated).toHaveLength(1);
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(made.deps.files.get(SETTINGS)).toBe(OLD);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  describe('the inbox and the notes', () => {
    const { inboxDir, notesFile, dir, recordFile } = workerPathsOf(HOME, 'alpha');
    const withFiles = async (): Promise<Made> => {
      const made = await folderNode();
      made.deps.seed(`${inboxDir}/review.md`, 'Looks fine.\n');
      made.deps.seed(notesFile, 'Alpha note.\n');
      made.deps.seed(`${dir}/extra.txt`, 'Other work.');
      return made;
    };

    it('says in a dry run which entries would move, and changes nothing', async () => {
      const made = await withFiles();
      const before = [...made.deps.files];
      const text = textOf(await outputOf(made, { words: ['alpha'] }));
      expect(text).toContain(`Would move 1 inbox file to a new folder in ${REVIEWS}: review.md.`);
      expect(text).toContain(`Would move the notes file notes.md to a new folder in ${REVIEWS}.`);
      expect(text).toContain(`Would move 1 other entry to a new folder in ${REVIEWS}: extra.txt.`);
      expect([...made.deps.files]).toEqual(before);
      expect(made.events).toEqual([]);
    });

    it('moves both to a free folder before it deletes the record', async () => {
      const made = await withFiles();
      made.deps.seed(`${REVIEWS}/alpha/notes.md`, 'Earlier notes.\n');
      const seen: (string | undefined)[] = [];
      const deps: FakeDeps = {
        ...made.deps,
        fs: {
          ...made.deps.fs,
          removeFile: (path) => {
            if (path === recordFile) seen.push(made.deps.files.get(`${REVIEWS}/alpha-2/inbox/review.md`), made.deps.files.get(`${REVIEWS}/alpha-2/notes.md`));
            return made.deps.fs.removeFile(path);
          },
        },
      };
      const output = await free({ ...made, deps });
      expect(seen).toEqual(['Looks fine.\n', 'Alpha note.\n']);
      expect(made.deps.files.get(`${REVIEWS}/alpha/notes.md`)).toBe('Earlier notes.\n');
      expect(workerOf(output)).toMatchObject({ ended: true, movedTo: `${REVIEWS}/alpha-2`, otherFiles: { paths: ['extra.txt'], reachedCap: false } });
      expect(made.deps.files.get(`${REVIEWS}/alpha-2/extra.txt`)).toBe('Other work.');
      expect(await recordState(made, 'alpha')).toBe('absent');
    });

    it('keeps the record and both files when the move fails, and a second run finishes', async () => {
      const made = await withFiles();
      const deps: FakeDeps = { ...made.deps, fs: { ...made.deps.fs, rename: async () => failure('EACCES') } };
      const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true });
      expect(error.message).toContain('gave back your value of statusLine and idleCompaction');
      expect(error.message).toContain('Left: move the files of the worker, and delete the last-seen line and the record of the worker alpha.');
      expect(error.hint).toBe('Run "factory dismiss alpha --yes" again.');
      expect(made.deps.files.get(`${inboxDir}/review.md`)).toBe('Looks fine.\n');
      expect(made.deps.files.get(notesFile)).toBe('Alpha note.\n');
      expect(await recordState(made, 'alpha')).toBe('valid');
      await free(made);
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
      expect(made.deps.files.get(`${REVIEWS}/alpha/inbox/review.md`)).toBe('Looks fine.\n');
      expect(await recordState(made, 'alpha')).toBe('absent');
    });
  });

  /** The same node on a machine where `lstat` fails for `denied` and for each path below it, as for a folder with no permission. */
  const withUnreadable = (made: Made, denied: string): Made => {
    const { lstat, stat } = made.deps.fs;
    const isDenied = (path: string): boolean => path === denied || path.startsWith(`${denied}/`);
    const fs = {
      ...made.deps.fs,
      lstat: async (path: string) => (isDenied(path) ? failure(`cannot read ${path}: EACCES`) : lstat(path)),
      stat: async (path: string) => (isDenied(path) ? failure(`cannot read ${path}: EACCES`) : stat(path)),
    };
    return { ...made, deps: { ...made.deps, fs } };
  };
  const UNREADABLE = [{ name: 'the folder', denied: FOLDER }, { name: 'the settings file', denied: SETTINGS }];

  it.each(UNREADABLE)('removes the record and writes nothing when $name cannot be read', async ({ denied }) => {
    const made = await folderNode({ alpha: { pane: false } });
    const before = [filesUnder(made, '/owner'), made.deps.files.get(BACKUP)];
    const output = await free(withUnreadable(made, denied));
    const lines = textOf(output).split('\n').filter((line) => line.startsWith('No value is given back'));
    expect(lines).toEqual([expect.stringContaining(`factory writes nothing in ${SETTINGS}:`)]);
    expect(lines[0]).toContain('EACCES');
    expect([filesUnder(made, '/owner'), made.deps.files.get(BACKUP)]).toEqual(before);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(output.failed).toBe(false);
  });

  it('names an open item, and frees the worker with no question', async () => {
    const made = await folderNode();
    const output = await free(made, {}, portOf({ alpha: busyWith('B-7') }));
    expect(textOf(output)).toContain('The open item B-7 names the worker alpha.');
    expect(made.deps.prompts).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  describe('two workers in one folder', () => {
    const TWO: FolderSetup = { others: [{ id: 'gamma', folder: FOLDER }, { id: 'beta' }] };
    const dismissOf = (made: Made, id: string): Promise<CommandOutput> => outputOf(made, { words: [id], yes: true });

    it('gives the old values back only with the second dismiss, when the worker with the backup is first', async () => {
      const made = await folderNode(TWO);
      const first = await dismissOf(made, 'alpha');
      expect(textOf(first)).toContain('No value is given back: the worker gamma uses this folder too.');
      const name = String(backupNameOf(made, 'gamma'));
      const copy = join(layoutOf(HOME).backupsDir, name);
      expect(name).toMatch(/-claude-settings-worker-gamma\.json$/);
      expect(textOf(first)).toContain(`The record of the worker gamma names a copy of the backup now: ${copy}.`);
      expect(textOf(first)).toContain(`Deleted the backup ${BACKUP}, which is not needed then.`);
      expect(workerOf(first)).toMatchObject({ backupNamedBy: 'gamma', backupCopy: copy, givenBack: [] });
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect([made.deps.files.get(BACKUP), made.deps.files.get(copy)]).toEqual([undefined, OLD]);
      const second = await dismissOf(made, 'gamma');
      expect(textOf(second)).toContain('Gave back your value of statusLine and idleCompaction.');
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
    });

    it('gives the old values back only with the second dismiss, when the worker with no backup is first', async () => {
      const made = await folderNode(TWO);
      const first = await dismissOf(made, 'gamma');
      expect(textOf(first)).toContain('No value is given back: the worker alpha uses this folder too.');
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect(backupNameOf(made, 'alpha')).toBe(BACKUP_NAME);
      await dismissOf(made, 'alpha');
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
    });

    it.each([
      [['alpha', 'gamma', 'delta']],
      [['delta', 'alpha', 'gamma']],
      [['gamma', 'delta', 'alpha']],
    ])('gives the file back only with the last of three dismisses (%j)', async (order) => {
      const made = await folderNode({ others: [{ id: 'gamma', folder: FOLDER }, { id: 'delta', folder: FOLDER }, { id: 'beta' }] });
      for (const id of order.slice(0, 2)) {
        made.deps.advance(1000);
        await dismissOf(made, id);
        expect(made.deps.files.get(SETTINGS)).toBe(launched());
      }
      await dismissOf(made, order[2] ?? '');
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
      expect([...made.deps.files.keys()].filter((path) => path.startsWith(layoutOf(HOME).backupsDir))).toEqual([]);
    });

    it('gives the mark of a file that factory made to the other worker', async () => {
      const made = await folderNode({ ...TWO, alpha: { facts: factsOf(launched(), { made: 'folder' }) }, old: null, userFiles: {} });
      const first = await dismissOf(made, 'alpha');
      expect(textOf(first)).toContain('The record of the worker gamma holds the facts of the settings file now.');
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      await dismissOf(made, 'gamma');
      expect(filesUnder(made, FOLDER)).toEqual(new Map());
      expect(await made.deps.fs.lstat(`${FOLDER}/.claude`)).toEqual(ok(null));
    });

    it('says in a dry run that the other worker would get a copy, and writes none', async () => {
      const made = await folderNode(TWO);
      const before = [...made.deps.files];
      const output = await outputOf(made, { words: ['alpha'] });
      expect(textOf(output)).toContain('The record of the worker gamma would name a copy of the backup.');
      expect(textOf(output)).toContain(`Would delete the backup ${BACKUP}, which is not needed then.`);
      expect([...made.deps.files]).toEqual(before);
    });

    it('gives no copy of a backup that it cannot read, and still removes the worker', async () => {
      const made = await folderNode(TWO);
      made.deps.invalidUtf8.add(BACKUP);
      const output = await dismissOf(made, 'alpha');
      expect(textOf(output)).toContain('The worker gamma gets no copy of the backup: cannot read ');
      expect(backupNameOf(made, 'gamma')).toBeUndefined();
      expect(await recordState(made, 'alpha')).toBe('absent');
    });

    it('moves no backup to a worker that has its own, and says that no record names this one', async () => {
      const own = BACKUP_NAME.replace('alpha', 'gamma');
      const made = await folderNode({ others: [{ id: 'gamma', folder: FOLDER, facts: factsOf(launched(), { backup: own }) }] });
      const output = await dismissOf(made, 'alpha');
      expect(textOf(output)).toContain(`The backup ${BACKUP} stays. No record names it after the dismiss`);
      expect(made.deps.files.get(BACKUP)).toBe(OLD);
      expect(backupNameOf(made, 'gamma')).toBe(own);
    });

    it('gives nothing back when a record cannot be read, and still removes the worker', async () => {
      const made = await folderNode();
      made.deps.seed(recordFileOf('broken'), 'not JSON\n');
      const output = await free(made);
      expect(textOf(output)).toContain('No value is given back: cannot read the record of broken, so another worker can use this folder.');
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect(await recordState(made, 'alpha')).toBe('absent');
      expect(made.deps.files.get(recordFileOf('broken'))).toBe('not JSON\n');
    });
  });

  describe('a step that fails', () => {
    /** The deps in which one file call runs `act` first, once. */
    const atWrite = (made: Made, method: 'writeTextAtomic' | 'remove' | 'removeFile', match: (path: string) => boolean, act: () => CliResult<never> | undefined): Made => {
      let done = false;
      const original = made.deps.fs[method] as (path: string, ...rest: readonly unknown[]) => Promise<unknown>;
      const fs = {
        ...made.deps.fs,
        [method]: (path: string, ...rest: readonly unknown[]) => {
          if (!done && match(path)) {
            done = true;
            const fault = act();
            if (fault !== undefined) return Promise.resolve(fault);
          }
          return original(path, ...rest);
        },
      };
      return { ...made, deps: { ...made.deps, fs } };
    };
    const isSettings = (path: string): boolean => path === SETTINGS;

    it('keeps the record and the values when the settings write fails, and a second run finishes', async () => {
      const made = await folderNode();
      const failing = atWrite(made, 'writeTextAtomic', isSettings, () => failure('disk full'));
      const error = await errorOf(failing, { words: ['alpha'], yes: true });
      expect(error.message).toContain('disk full');
      expect(error.message).toContain('Done before this fault: ended the pane');
      expect(error.message).toContain('Left: give back the settings file, and move the files of the worker, and delete the last-seen line and the record of the worker alpha.');
      expect(error.hint).toBe('Run "factory dismiss alpha --yes" again.');
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect(await recordState(made, 'alpha')).toBe('valid');
      await free(made);
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
      expect(await recordState(made, 'alpha')).toBe('absent');
    });

    it('names the copy of the backup and the steps left in full sentences when the other record cannot change', async () => {
      const made = await folderNode({ others: [{ id: 'gamma', folder: FOLDER }] });
      const failing = atWrite(made, 'writeTextAtomic', (path) => path === recordFileOf('gamma'), () => failure('disk full'));
      const error = await errorOf(failing, { words: ['alpha'], yes: true });
      expect(error.message).toMatch(/^disk full\. A copy of the file is in \S+-claude-settings-worker-gamma\.json\. Done before this fault: /);
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect(backupNameOf(made, 'gamma')).toBeUndefined();
      expect(await recordState(made, 'alpha')).toBe('valid');
    });

    it('finishes with a second run when the record removal fails after the give back', async () => {
      const made = await folderNode();
      const failing = atWrite(made, 'removeFile', (path) => path === workerPathsOf(HOME, 'alpha').recordFile, () => failure('cannot remove'));
      const error = await errorOf(failing, { words: ['alpha'], yes: true });
      expect(error.message).toContain('gave back your value of statusLine and idleCompaction');
      expect(error.message).toContain('Left: delete the last-seen line and the record of the worker alpha.');
      const output = await free(made);
      expect(textOf(output)).toContain(`The settings file ${SETTINGS} is back as it was.`);
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
      expect(made.deps.files.has(BACKUP)).toBe(false);
      expect(await recordState(made, 'alpha')).toBe('absent');
    });
  });
});
