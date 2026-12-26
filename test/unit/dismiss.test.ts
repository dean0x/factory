import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { boardWorkItems } from '../../src/board/work-items.js';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import { renderJson, type CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runDismiss, type DismissOptions } from '../../src/commands/dismiss.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { sha256Hex } from '../../src/blocks/managed.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { boardKeys, dismissWords, files, hookNames, schemaIds, stateLock, type HookEvent } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { withStateLock } from '../../src/state/state-lock.js';
import { checkPushed, fetchClone, freeWorker, inboxFilesIn, planDismiss, type DismissPlan, type FreeRequest } from '../../src/workers/dismiss.js';
import { writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { readPanes } from '../../src/workers/panes.js';
import { readWorkerRecord, writeWorkerRecord, type SettingsFacts } from '../../src/workers/registry.js';
import type { WorkItem, WorkItemDisplay, WorkItemPort } from '../../src/workers/work-items.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { countReadsOf } from '../helpers/read-count.js';
import { createFakeDeps, exited, registerRoot, withFailingRemoves, type FakeDeps, type RunCall, type RunHandler } from '../helpers/fake-deps.js';
import { FILE_MONITOR_OFF_WORD, gitHandler, type GitFixture, type GitLog } from '../helpers/git-fake.js';
import { sampleBoard, sampleConfig, sampleConfigWithBoard, seedConfig } from '../helpers/sample-config.js';
import { psPanes } from '../helpers/ps-fake.js';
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
  /** Runs at each `git fetch`, after the run read the state of the workers. It stands for a change of the machine during the fetch. */
  readonly atFetch?: (made: Made) => void;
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
  /** The session of a worker works from now on: its last-seen line holds a busy event. Only a setup with `atFetch` or `atPrompt` has the lines. */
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

/** A git fixture in which every worker is pushed and clean: its head is the head of its remote branch. */
const pushedGit = (home: string, seeds: readonly Seed[], change: GitFixture = {}): GitFixture => {
  const projects = [...new Set(['web', ...seeds.map((seed) => seed.project ?? 'web')])];
  const copies = (project: string): Record<string, string> =>
    Object.fromEntries(seeds.filter((seed) => (seed.project ?? 'web') === project).map((seed) => [`worker/${seed.id}`, HEAD]));
  return {
    repos: Object.fromEntries(projects.map((project) => [cloneOf(project, home), {}])),
    heads: Object.fromEntries(seeds.map((seed) => [copyOf(seed.id, seed.project, home), HEAD])),
    remotes: Object.fromEntries(projects.map((project) => [cloneOf(project, home), { copies: copies(project) }])),
    ...change,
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
    if (call.command === 'git' && call.args[2] === 'worktree') events.push('worktree-remove');
    if (call.command === 'git' && call.args[2] === 'fetch') setup.atFetch?.(made);
    if (call.command === 'ps') return psPanes(setup.startOf)(call);
    return call.command === 'git' ? git.handler(call) : tmux.handler(call);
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
    const written = await writeWorkerRecord(deps, home, { id: seed.id, project, workCopy, branch: `worker/${seed.id}` });
    if (!written.ok) throw new Error(written.error.message);
    if (seed.recent !== true) await write(seed, index);
  }
  deps.advance(3 * HOUR_MS);
  for (const [index, seed] of seeds.entries()) if (seed.recent === true) await write(seed, index);
  // The busy line of each worker, made now and kept aside: the idle line stays in place until `turnBusy` swaps them.
  const busyLines = new Map<string, { readonly file: string; readonly text: string }>();
  if (setup.atFetch !== undefined || setup.atPrompt !== undefined) {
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

const optionsOf = (change: Partial<DismissOptions>): DismissOptions => ({ home: HOME, words: [], idle: false, yes: false, force: false, json: false, ...change });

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

const removals = (made: Made): string[] => made.git.commands().filter((command) => command.startsWith('worktree remove'));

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

/** The title line and the first `count` rows of the table, each cut into its cells. A column is cut at two spaces or more. */
const rowsOf = (made: Made, count: number): string[][] =>
  made.deps.written.join('').split('\n').slice(0, count + 1).map((line) => line.split(/\s{2,}/));

describe('dismiss: the words of the command line', () => {
  it.each<[string, Partial<DismissOptions>]>([
    ['no word and no --idle', { words: [] }],
    ['two words', { words: ['alpha', 'beta'] }],
    ['--idle with a word', { idle: true, words: ['alpha'] }],
    ['--idle with --yes', { idle: true, yes: true }],
    ['--idle with --force', { idle: true, force: true }],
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
    expect(made.git.commands().filter((command) => command.startsWith('fetch'))).toEqual([]);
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
    expect(text).toContain('dismiss alpha --yes');
    expect(output.json).toMatchObject({ schema: schemaIds.dismiss, freed: false });
    await expectNothingChanged(made, ['alpha']);
    expect(hasPane(made, 'alpha')).toBe(true);
    expect(lineExists(made, 'alpha')).toBe(true);
  });

  it('names the ignored files that the removal deletes, at most the cap, says that there are more, and changes nothing', async () => {
    const files = Array.from({ length: dismissWords.maxIgnoredShown + 5 }, (_, index) => `cache/file-${String(index).padStart(2, '0')}.log`);
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [copyOf('alpha')]: files } } });
    const text = textOf(await outputOf(made, { words: ['alpha'] }));
    const at = (index: number): string => files[index] ?? '';
    expect(text).toContain(at(0));
    expect(text).toContain(at(dismissWords.maxIgnoredShown - 1));
    expect(text).not.toContain(at(dismissWords.maxIgnoredShown));
    expect(text).toContain(`The removal deletes more than ${dismissWords.maxIgnoredShown} ignored files`);
    expect(text).toContain('and more');
    await expectNothingChanged(made, ['alpha']);
    expect(lineExists(made, 'alpha')).toBe(true);
  });

  describe('an ignored file with a hidden character in its name', () => {
    const BIDI = String.fromCodePoint(0x202e);
    const NAME = `cache/a${BIDI}b\nSTUCK c.log`;
    const dirtyCopy = async (): Promise<Made> =>
      make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [copyOf('alpha')]: [NAME, 'dist/'] } } });

    it('prints the name as one clean line, and adds no line of its own', async () => {
      const output = await outputOf(await dirtyCopy(), { words: ['alpha'] });
      const line = output.lines.find((candidate) => candidate.text.startsWith('The removal deletes'));
      expect(line?.text).toBe('The removal deletes 2 ignored files: cache/ab STUCK c.log, dist/.');
      expect(output.lines.every((candidate) => !/[\n\r\t]/.test(candidate.text) && !candidate.text.includes(BIDI))).toBe(true);
    });

    it('removes only the hidden characters from the JSON, and keeps the line break as an escape', async () => {
      const output = await outputOf(await dirtyCopy(), { words: ['alpha'] });
      const text = renderJson(output.json);
      expect(text).not.toContain(BIDI);
      expect(text).toContain('cache/ab\\nSTUCK c.log');
    });
  });

  it('says nothing about ignored files when there are none, and says that the branch stays', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const text = textOf(await outputOf(made, { words: ['alpha'] }));
    expect(text).not.toContain('ignored');
    expect(text).toContain('worker/alpha');
  });

  it('is allowed inside a factory session: it changes nothing', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], env: { FACTORY_SESSION: 'demo' } });
    const output = await outputOf(made, { words: ['alpha'] });
    expect(output.failed).toBe(false);
    await expectNothingChanged(made, ['alpha']);
  });

  describe('the inbox files that the free deletes', () => {
    const inboxOf = (id: string): string => workerPathsOf(HOME, id).inboxDir;

    it('names them, carries them in the json, and keeps them', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.seed(`${inboxOf('alpha')}/assignment.md`, 'Build the page.\n');
      made.deps.seed(`${inboxOf('alpha')}/review.md`, 'Looks fine.\n');
      const output = await outputOf(made, { words: ['alpha'] });
      expect(textOf(output)).toContain('The removal deletes 2 inbox files: assignment.md, review.md.');
      expect(output.json).toMatchObject({ workers: [expect.objectContaining({ inbox: ['assignment.md', 'review.md'] })] });
      expect(made.deps.files.has(`${inboxOf('alpha')}/review.md`)).toBe(true);
      await expectNothingChanged(made, ['alpha']);
    });

    it('says one file in the singular, and says nothing for an empty inbox', async () => {
      const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
      made.deps.seed(`${inboxOf('alpha')}/assignment.md`, 'x');
      expect(textOf(await outputOf(made, { words: ['alpha'] }))).toContain('The removal deletes 1 inbox file: assignment.md.');
      expect(textOf(await outputOf(made, { words: ['beta'] }))).not.toContain('inbox');
    });

    it('names at most the cap, and says that there are more', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      for (let index = 0; index < dismissWords.maxInboxShown + 3; index += 1) made.deps.seed(`${inboxOf('alpha')}/note-${String(index).padStart(2, '0')}.md`, 'x');
      const text = textOf(await outputOf(made, { words: ['alpha'] }));
      expect(text).toContain(`The removal deletes more than ${dismissWords.maxInboxShown} inbox files`);
      expect(text).toContain('and more');
      expect(text).toContain('note-00.md');
      expect(text).not.toContain(`note-${String(dismissWords.maxInboxShown).padStart(2, '0')}.md`);
    });

    it('is a failure when the inbox cannot be read, before any free', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      const broken: Made = {
        ...made,
        deps: { ...made.deps, fs: { ...made.deps.fs, listLimited: async () => failure('cannot list the inbox: EIO') } },
      };
      const error = await errorOf(broken, { words: ['alpha'] });
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('EIO');
      await expectNothingChanged(made, ['alpha']);
    });

    it('is a security stop when another user owns the inbox folder', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.owners.set(inboxOf('alpha'), (made.deps.uid ?? 0) + 1);
      const error = await errorOf(made, { words: ['alpha'] });
      expect(exitCodeOf[error.kind]).toBe(4);
      await expectNothingChanged(made, ['alpha']);
    });

    it('is a security stop when a group or other users can write the inbox folder', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.seed(`${inboxOf('alpha')}/assignment.md`, 'x');
      made.deps.modes.set(inboxOf('alpha'), 0o770);
      const error = await errorOf(made, { words: ['alpha'] });
      expect(error.kind).toBe('safety');
      expect(exitCodeOf[error.kind]).toBe(4);
      expect(error.message).toContain('a group or other users can write it');
      await expectNothingChanged(made, ['alpha']);
      expect(made.deps.files.get(`${inboxOf('alpha')}/assignment.md`)).toBe('x');
    });

    it('is a failure when a file stands in the place of the inbox folder', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      await made.deps.fs.remove(inboxOf('alpha'));
      made.deps.seed(inboxOf('alpha'), 'not a folder');
      const error = await errorOf(made, { words: ['alpha'] });
      expect(error.kind).toBe('failure');
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('it is not a folder');
      await expectNothingChanged(made, ['alpha']);
      expect(made.deps.files.get(inboxOf('alpha'))).toBe('not a folder');
    });

    it('is a security stop when the inbox is a link, so the files of another folder are never named', async () => {
      const links: Record<string, string> = {};
      const made = await make({ workers: [{ id: 'alpha' }], links });
      links[inboxOf('alpha')] = '/elsewhere';
      const error = await errorOf(made, { words: ['alpha'] });
      expect(exitCodeOf[error.kind]).toBe(4);
      await expectNothingChanged(made, ['alpha']);
    });

    it('is no fault when the worker has no inbox folder: there is nothing to delete', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      await made.deps.fs.remove(inboxOf('alpha'));
      const output = await outputOf(made, { words: ['alpha'] });
      expect(output.failed).toBe(false);
      expect(textOf(output)).not.toContain('inbox');
    });

    it('lists notes beside the inbox files and deletes only the dismissed worker notes', async () => {
      const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
      const alphaNotes = `${workerPathsOf(HOME, 'alpha').dir}/notes.md`;
      const betaNotes = `${workerPathsOf(HOME, 'beta').dir}/notes.md`;
      made.deps.seed(alphaNotes, 'Alpha note.\n');
      made.deps.seed(betaNotes, 'Beta note.\n');
      made.deps.seed(`${inboxOf('alpha')}/review.md`, 'Review.\n');
      const before = [...made.deps.files];
      const dryRun = await outputOf(made, { words: ['alpha'] });
      expect(textOf(dryRun)).toContain('The removal deletes 1 inbox file: review.md.\nThe removal deletes 1 notes file: notes.md.');
      expect([...made.deps.files]).toEqual(before);
      const freed = await outputOf(made, { words: ['alpha'], yes: true });
      expect(textOf(freed)).toContain('The removal deleted 1 notes file: notes.md.');
      expect(freed.json).toMatchObject({ workers: [expect.objectContaining({ inbox: ['review.md'], notes: ['notes.md'] })] });
      expect(made.deps.files.has(alphaNotes)).toBe(false);
      expect(made.deps.files.get(betaNotes)).toBe('Beta note.\n');
    });

    it('names the inbox files that a free deleted', async () => {
      const made = await make({ workers: [{ id: 'alpha' }] });
      made.deps.seed(`${inboxOf('alpha')}/review.md`, 'x');
      const output = await outputOf(made, { words: ['alpha'], yes: true });
      expect(textOf(output)).toContain('The removal deleted 1 inbox file: review.md.');
      expect(output.json).toMatchObject({ freed: true, workers: [expect.objectContaining({ inbox: ['review.md'] })] });
      expect(made.deps.files.has(`${inboxOf('alpha')}/review.md`)).toBe(false);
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

describe('dismiss ID: the work must be pushed', () => {
  const alpha = copyOf('alpha');
  /** The clone knows its default branch `main`, and the remote has it one commit ahead of the head of the worker. The branch of the worker is not on the remote. */
  const onDefault: GitFixture = {
    repos: { [cloneOf('web')]: { originHead: 'origin/main' } },
    remotes: { [cloneOf('web')]: { copies: { main: OLDER } } },
    ancestors: { [OLDER]: [HEAD] },
  };
  /** As `onDefault`, but the head of the worker is not below the default branch. */
  const offDefault: GitFixture = { ...onDefault, ancestors: {} };
  type Case = readonly [string, GitFixture, string];
  const NO_REMOTE: GitFixture = { remotes: { [cloneOf('web')]: { copies: {} } } };
  /** Work that the removal of the work copy would lose. */
  const stops: readonly Case[] = [
    ['a worker with no commit of its own has an untracked file', { ...onDefault, status: { [alpha]: '?? notes/new.md\0' } }, 'notes/new.md'],
    ['a worker with no commit of its own has a changed file', { ...onDefault, status: { [alpha]: ' M src/changed.ts\0' } }, 'src/changed.ts'],
    ['a tracked file changed', { status: { [alpha]: ' M src/changed.ts\0' } }, '1 file is changed and not saved in Git: src/changed.ts. Commit it, or delete it yourself.'],
    [
      'three files changed',
      { status: { [alpha]: ' M a.ts\0?? b.ts\0?? c.ts\0' } },
      '3 files are changed and not saved in Git: a.ts, b.ts, c.ts. Commit them, or delete them yourself.',
    ],
    ['a file changed and the work is not pushed', { ...NO_REMOTE, status: { [alpha]: ' M src/changed.ts\0' } }, 'src/changed.ts'],
    ['the work copy has no commit', { heads: {} }, 'the work copy has no commit'],
    [
      'the commits are on no branch',
      { headBranches: { [alpha]: null }, ...NO_REMOTE },
      `the commit ${HEAD.slice(0, 12)} is on no branch. Put it on a branch with "git -C ${alpha} switch -c NAME".`,
    ],
  ];
  /** Work that stays on its branch in the clone. */
  const consents: readonly Case[] = [
    ['the head is on no remote branch of the clone', offDefault, 'is not on the remote'],
    [
      'the remote dropped the branch, and the head is not on the default branch',
      { ...offDefault, remotes: { [cloneOf('web')]: { copies: { 'worker/alpha': HEAD, main: OLDER }, now: { main: OLDER } } } },
      'is not on the remote',
    ],
    [
      'the head has commits that the remote branch and the default branch both lack',
      { ...offDefault, remotes: { [cloneOf('web')]: { copies: { 'worker/alpha': OLDER, main: OLDER } } } },
      'commits that',
    ],
    ['the branch is not on the remote', NO_REMOTE, 'is not on the remote'],
    ['the head has commits that the remote branch lacks', { remotes: { [cloneOf('web')]: { copies: { 'worker/alpha': OLDER } } } }, 'commits that'],
    [
      'the remote ref is stale: the remote dropped the branch, and the fetch prunes the copy',
      { remotes: { [cloneOf('web')]: { copies: { 'worker/alpha': HEAD }, now: {} } } },
      'is not on the remote',
    ],
    [
      'the remote cannot be read, and the old copy of the branch holds the head',
      { remotes: { [cloneOf('web')]: { copies: { 'worker/alpha': HEAD }, fetchExit: 128 } } },
      'cannot check the remote: cannot fetch origin',
    ],
  ];

  const stuckOf = (output: CommandOutput): string =>
    output.lines.filter((line) => line.text.startsWith('STUCK:')).map((line) => line.text).join('\n');

  it.each(stops)('stops with every flag when %s', async (_name, git, reason) => {
    const made = await make({ workers: [{ id: 'alpha' }], git, terminal: { answer: 'y' } });
    for (const change of [{}, { yes: true }, { yes: true, force: true }, { yes: true, force: true, json: true }]) {
      const output = await outputOf(made, { words: ['alpha'], ...change });
      expect(output.failed).toBe(true);
      expect(output.exitCode).toBe(1);
      expect(stuckOf(output)).toContain(reason);
      expect(textOf(output)).toContain('run "factory dismiss alpha" again');
      expect(output.json).toMatchObject({ freed: false, workers: [{ id: 'alpha', pushed: false, stuck: [expect.any(String)] }] });
    }
    expect(made.deps.prompts).toEqual([]);
    await expectKept(made);
  });

  it('prints one STUCK line for each stop, and the reasons that need consent', async () => {
    const git: GitFixture = { ...NO_REMOTE, status: { [alpha]: ' M a.ts\0' }, headBranches: { [alpha]: null } };
    const made = await make({ workers: [{ id: 'alpha' }], git });
    const output = await outputOf(made, { words: ['alpha'] });
    expect(output.lines.filter((line) => line.text.startsWith('STUCK:'))).toHaveLength(2);
    expect(output.lines.filter((line) => line.text.startsWith('NEEDS CONSENT:'))).toHaveLength(1);
  });

  it.each(consents)('shows the reason in the dry run and names the exact command when %s', async (_name, git, reason) => {
    const made = await make({ workers: [{ id: 'alpha' }], git });
    for (const force of [false, true]) {
      const output = await outputOf(made, { words: ['alpha'], force });
      expect(output.failed).toBe(false);
      expect(textOf(output)).toMatch(/^NEEDS CONSENT: /m);
      expect(textOf(output)).toContain(reason);
      expect(textOf(output)).toContain('Nothing changed. Run "factory dismiss alpha --yes --force" to do it.');
      expect(output.json).toMatchObject({ freed: false, workers: [{ pushed: false, stuck: [], needsConsent: [expect.stringContaining(reason)] }] });
    }
    await expectKept(made);
  });

  it.each(consents)('changes nothing with --yes and no terminal, and names --force, when %s', async (_name, git, reason) => {
    const made = await make({ workers: [{ id: 'alpha' }], git });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(1);
    expect(stuckOf(output)).toContain(reason);
    expect(textOf(output)).toContain('factory dismiss alpha --yes --force');
    await expectKept(made);
  });

  it('asks nothing with --json, also in a terminal', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: NO_REMOTE, terminal: { answer: 'y' } });
    const output = await outputOf(made, { words: ['alpha'], yes: true, json: true });
    expect(output.exitCode).toBe(1);
    expect(made.deps.prompts).toEqual([]);
    await expectKept(made);
  });

  it('asks one question for all reasons in a terminal, and frees the worker for a yes', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: NO_REMOTE, terminal: { answer: 'y' } });
    const output = await outputOf(made, { words: ['alpha'], yes: true }, portOf({ alpha: busyWith('B-7') }));
    expect(output.failed).toBe(false);
    expect(made.deps.prompts).toHaveLength(1);
    expect(made.deps.prompts[0]).toContain('is not on the remote');
    expect(made.deps.prompts[0]).toContain('open work: B-7');
    expect(made.deps.prompts[0]).toMatch(/\[y\/N\] $/);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it.each(['', 'n', 'yess'])('changes nothing for the answer "%s"', async (answer) => {
    const made = await make({ workers: [{ id: 'alpha' }], git: NO_REMOTE, terminal: { answer } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toBe('Nothing changed.');
    expect(output.json).toMatchObject({ freed: false });
    await expectKept(made);
  });

  it('ends the pane that the worker got while the user typed the answer', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: NO_REMOTE, terminal: { answer: 'y' } });
    // The session of the node starts while the question waits.
    const deps: FakeDeps = {
      ...made.deps,
      run: async (command, args, options) =>
        command === 'tmux' && args.includes('has-session') && made.deps.prompts.length === 0 ? exited(1) : made.deps.run(command, args, options),
    };
    const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(made.events).toEqual(['terminate', 'worktree-remove']);
  });

  it.each(consents)('frees the worker with --yes --force and no question, and names the branch that stays, when %s', async (_name, git) => {
    const made = await make({ workers: [{ id: 'alpha' }], git, terminal: { answer: 'n' } });
    const output = await outputOf(made, { words: ['alpha'], yes: true, force: true });
    expect(output.failed).toBe(false);
    expect(made.deps.prompts).toEqual([]);
    expect(textOf(output)).toContain(`The branch worker/alpha stays at the commit ${HEAD}.`);
    expect(textOf(output)).not.toContain('branch -D');
    expect(made.git.commands().filter((command) => /^(branch (?!--show-current)|update-ref)/.test(command))).toEqual([]);
    expect(removals(made)).toEqual([`worktree remove -- ${alpha}`]);
    expect(output.json).toMatchObject({ freed: true, force: true, workers: [{ branch: 'worker/alpha', head: HEAD, pushed: false, stuck: [] }] });
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('names the branch that HEAD is on when it is not the branch of the worker', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { ...NO_REMOTE, headBranches: { [alpha]: 'feat/page' } } });
    const output = await outputOf(made, { words: ['alpha'], yes: true, force: true });
    expect(textOf(output)).toContain(`The branch feat/page stays at the commit ${HEAD}.`);
  });

  it('does not stop for a HEAD on no branch whose commit another branch holds', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { headBranches: { [alpha]: null }, onBranches: [HEAD] } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain(`The commit ${HEAD} stays on another branch.`);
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

  it('frees a worker that has no commit of its own and was never pushed, because its head is below the default branch of the remote', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: onDefault });
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(dry.failed).toBe(false);
    expect(dry.lines.some((line) => line.text.startsWith(dismissWords.stuck))).toBe(false);
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(made.events).toEqual(['terminate', 'worktree-remove']);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('frees a worker whose branch the remote dropped when its head is below the default branch', async () => {
    const git: GitFixture = { ...onDefault, remotes: { [cloneOf('web')]: { copies: { 'worker/alpha': HEAD, main: OLDER }, now: { main: OLDER } } } };
    const made = await make({ workers: [{ id: 'alpha' }], git });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('names the default branch in the reason when the head is on neither remote branch', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: offDefault });
    const output = await outputOf(made, { words: ['alpha'] });
    const shown = output.lines.filter((line) => line.text.startsWith('NEEDS CONSENT:')).map((line) => line.text);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain('worker/alpha is not on the remote origin');
    expect(shown[0]).toContain('origin/main');
  });

  it('frees a worker with the plain rule when the clone knows no default branch and the branch is on the remote', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(made.git.calls.find((call) => call.args[2] === 'fetch')?.args.slice(3)).toEqual([
      '--prune',
      '--no-tags',
      'origin',
      '+refs/heads/worker/*:refs/remotes/origin/worker/*',
    ]);
  });

  it('fetches the worker branches and the default branch of the clone in one call before it reads the copies of the remote branches', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: onDefault });
    await outputOf(made, { words: ['alpha'] });
    const commands = made.git.commands();
    const fetches = made.git.calls.filter((call) => call.args[2] === 'fetch');
    const fetchAt = commands.findIndex((command) => command.startsWith('fetch'));
    const copyAt = commands.findIndex((command) => command.startsWith('rev-parse --verify --quiet refs/remotes/origin/'));
    expect(fetches).toHaveLength(1);
    expect(fetchAt).toBeGreaterThanOrEqual(0);
    expect(fetchAt).toBeLessThan(copyAt);
    expect(fetches[0]?.args.slice(1)).toEqual([
      cloneOf('web'),
      'fetch',
      '--prune',
      '--no-tags',
      'origin',
      '+refs/heads/worker/*:refs/remotes/origin/worker/*',
      '+refs/heads/main:refs/remotes/origin/main',
    ]);
  });

});

describe('dismiss ID --yes: the free', () => {
  it('ends the pane before it removes the work copy with no force, and deletes the record and its last-seen line', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const pane = paneOf(made, 'alpha');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    const text = textOf(output);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ schema: schemaIds.dismiss, freed: true });
    expect(made.events).toEqual(['terminate', 'worktree-remove']);
    expect(made.deps.terminated).toEqual([pane.pid]);
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(removals(made)).toEqual([`worktree remove -- ${copyOf('alpha')}`]);
    expect(made.git.calls.find((call) => call.args[2] === 'worktree')?.args[1]).toBe(cloneOf('web'));
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(made.deps.dirs.has(workerPathsOf(HOME, 'alpha').dir)).toBe(false);
    expect(lineExists(made, 'alpha')).toBe(false);
    expect(text).toContain(`Ended the pane ${pane.id}`);
    expect(text).toContain(`Removed the work copy ${copyOf('alpha')}`);
    expect(text).not.toContain('ignored');
  });

  it('keeps the reviews folder: the free deletes the record and the inbox of the worker, and no review file', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const review = `${layoutOf(HOME).reviewsDir}/B-1.md`;
    made.deps.seed(review, 'Looks fine.\n');
    made.deps.seed(`${workerPathsOf(HOME, 'alpha').inboxDir}/review.md`, 'Looks fine.\n');
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(made.deps.files.has(`${workerPathsOf(HOME, 'alpha').inboxDir}/review.md`)).toBe(false);
    expect(made.deps.files.get(review)).toBe('Looks fine.\n');
  });

  it('names the count and the first paths of the ignored files that the removal deletes, and carries them in the json', async () => {
    const files = ['cache/run.log', '.env.local', 'dist/'];
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [copyOf('alpha')]: files } } });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain('The removal deleted 3 ignored files: cache/run.log, .env.local, dist/.');
    expect(output.json).toMatchObject({ freed: true, workers: [{ id: 'alpha', ignored: files }] });
    expect(removals(made)).toEqual([`worktree remove -- ${copyOf('alpha')}`]);
  });

  it('names at most the cap of the ignored files that the removal deletes, and says that there are more', async () => {
    const files = Array.from({ length: dismissWords.maxIgnoredShown + 5 }, (_, index) => `cache/file-${String(index).padStart(2, '0')}.log`);
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [copyOf('alpha')]: files } } });
    const text = textOf(await outputOf(made, { words: ['alpha'], yes: true }));
    expect(text).toContain(`The removal deleted more than ${dismissWords.maxIgnoredShown} ignored files`);
    expect(text).toContain(files[0] ?? '');
    expect(text).toContain(files[dismissWords.maxIgnoredShown - 1] ?? '');
    expect(text).not.toContain(files[dismissWords.maxIgnoredShown] ?? '');
    expect(text).toContain('and more');
  });

  it('frees a worker whose work copy holds the excluded settings file, because git ignores it and the removal deletes it', async () => {
    const settings = '.claude/settings.local.json';
    const made = await make({ workers: [{ id: 'alpha' }], git: { ignoredFiles: { [copyOf('alpha')]: [settings] } } });
    const dry = await outputOf(made, { words: ['alpha'] });
    expect(dry.failed).toBe(false);
    expect(textOf(dry)).toContain(settings);
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
    expect(removals(made)).toEqual([`worktree remove -- ${copyOf('alpha')}`]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('keeps the branch, runs no branch command, and prints the command that deletes it', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const text = textOf(await outputOf(made, { words: ['alpha'], yes: true }));
    expect(made.git.commands().filter((command) => command.startsWith('branch') && command !== 'branch --show-current')).toEqual([]);
    expect(text).toContain(`git -C ${cloneOf('web')} branch -D worker/alpha`);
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

  it('never ends its own pane, also with --force', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const own: FakeDeps = { ...made.deps, env: { ...made.deps.env, FACTORY_SESSION: 'demo', TMUX_PANE: paneOf(made, 'alpha').id } };
    const error = await errorOf({ ...made, deps: own }, { words: ['alpha'], yes: true, force: true });
    expect(error.message).toContain('from its own pane');
    await expectNothingChanged(made, ['alpha']);
  });

  it('works with no terminal window, as the other commands with --yes do', async () => {
    const made = await make({ workers: [{ id: 'alpha', pane: false }] });
    expect(made.deps.stdinIsTTY).toBe(false);
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
  });

  it('leaves the work copy and the record when git refuses the removal, and says what ended before', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { worktreeRemoveFails: { [cloneOf('web')]: 'fatal: contains modified or untracked files' } } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('contains modified or untracked files');
    expect(error.message).toContain('pane');
    expect(error.hint).toContain('dismiss alpha');
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(lineExists(made, 'alpha')).toBe(true);
  });

  it('names the unlock command for a locked work copy, and the steps by hand for a work copy with submodules, when git refuses the removal', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { worktreeRemoveFails: { [cloneOf('web')]: 'fatal: cannot remove a locked working tree' } } });
    const lineFile = `${layoutOf(HOME).heartbeatDir}/${made.sessions.get('alpha') ?? ''}`;
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    const hint = error.hint ?? '';
    expect(hint).toContain(`git -C ${cloneOf('web')} worktree unlock ${copyOf('alpha')}`);
    expect(hint).toContain('dismiss alpha" again');
    expect(hint).toContain(`git -C ${cloneOf('web')} worktree remove --force ${copyOf('alpha')}`);
    expect(hint).toContain('check each submodule for changed files and for commits that are not pushed');
    expect(hint).not.toContain('its work is pushed');
    expect(hint).toContain(`${lineFile} and ${workerPathsOf(HOME, 'alpha').dir} by hand`);
    expect(removals(made)).toEqual([`worktree remove -- ${copyOf('alpha')}`]);
  });

  it('names no last-seen line to delete by hand when the worker has none', async () => {
    const made = await make({ workers: [{ id: 'alpha', event: null, pane: false }], git: { worktreeRemoveFails: { [cloneOf('web')]: 'fatal: contains submodules' } } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.hint).toContain(`Then delete ${workerPathsOf(HOME, 'alpha').dir} by hand`);
  });

  it.each<[string, 'line' | 'record']>([
    ['the last-seen line', 'line'],
    ['the record folder', 'record'],
  ])('names the paths to delete by hand, not a run of dismiss, when %s can not be deleted after the work copy is gone', async (_name, fails) => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const recordDir = workerPathsOf(HOME, 'alpha').dir;
    const lineFile = `${layoutOf(HOME).heartbeatDir}/${made.sessions.get('alpha') ?? ''}`;
    const failing = fails === 'line' ? lineFile : recordDir;
    const broken: FakeDeps = {
      ...made.deps,
      fs: { ...made.deps.fs, remove: async (path) => (path === failing ? failure('cannot remove it: EACCES') : made.deps.fs.remove(path)) },
    };
    const result = await runDismiss(broken, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    if (result.ok) throw new Error('the free did not fail');
    const { message, hint } = result.error;
    expect(removals(made)).toEqual([`worktree remove -- ${copyOf('alpha')}`]);
    expect(message).toContain(`removed the work copy ${copyOf('alpha')}`);
    expect(hint).toContain('by hand');
    expect(hint).toContain(recordDir);
    expect(hint).not.toContain('again.');
    if (fails === 'line') {
      expect(hint).toContain(lineFile);
    } else {
      expect(message).toContain('deleted the last-seen line');
      expect(hint).not.toContain(lineFile);
    }
  });
});

describe('dismiss ID: a worker that must not end', () => {
  /** A stop: exit 1 in every form of the command, one STUCK line that holds `reason`, and nothing ends. */
  const expectStops = async (made: Made, ...parts: readonly string[]): Promise<void> => {
    for (const change of [{}, { yes: true }, { yes: true, force: true }]) {
      const output = await outputOf(made, { words: ['alpha'], ...change });
      expect(output.exitCode).toBe(1);
      const stuck = output.lines.find((line) => line.text.startsWith('STUCK:'))?.text ?? '';
      for (const part of parts) expect(stuck).toContain(part);
      expect(textOf(output)).toContain('run "factory dismiss alpha" again');
    }
    await expectNothingChanged(made, ['alpha']);
    expect(hasPane(made, 'alpha')).toBe(true);
  };

  it('stops for a session that works', async () => {
    await expectStops(await make({ workers: [{ id: 'alpha', event: 'UserPromptSubmit' }] }), 'busy');
  });

  it('stops for a session that shows a dialog, and names its pane', async () => {
    const made = await make({ workers: [{ id: 'alpha', event: 'Notification' }] });
    await expectStops(made, 'dialog', `the pane ${paneOf(made, 'alpha').id}`);
  });

  it('stops for a session with a state that is not known, and names its pane', async () => {
    const made = await make({ workers: [{ id: 'alpha', event: null }] });
    await expectStops(made, 'cannot tell', `the pane ${paneOf(made, 'alpha').id}`);
  });

  it('needs consent for an open item, and says after the free that the item still names the worker', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const port = portOf({ alpha: knownItem('B-7', { open: ['B-7', 'B-9'] }) });
    const stuck = await outputOf(made, { words: ['alpha'], yes: true }, port);
    expect(stuck.exitCode).toBe(1);
    expect(textOf(stuck)).toContain('STUCK: the worker alpha has open work: B-7.');
    expect(textOf(stuck)).toContain('factory dismiss alpha --yes --force');
    await expectNothingChanged(made, ['alpha']);
    const freed = await outputOf(made, { words: ['alpha'], yes: true, force: true }, port);
    expect(freed.failed).toBe(false);
    expect(freed.json).toMatchObject({ freed: true, workers: [{ pushed: true, openItems: ['B-7', 'B-9'] }] });
    for (const item of ['B-7', 'B-9']) {
      expect(textOf(freed)).toContain(`The item ${item} still names the worker alpha. To change that, run "factory item unassign ${item}".`);
    }
  });

  it('does not stop for a work item that is not known, and never shows it as no open work', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    for (const yes of [false, true]) {
      const output = await outputOf(made, { words: ['alpha'], yes });
      expect(output.failed).toBe(false);
      expect(textOf(output)).toContain('The board does not say if the worker alpha has open work.');
      expect(output.json).toMatchObject({ workers: [{ openItems: null }] });
    }
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('refuses a worker that turns busy after the first read of its state, ends nothing, and names the command to run again', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], atFetch: (turned) => turned.turnBusy('alpha') });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('failure');
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('busy');
    expect(error.message).toContain('Nothing was freed');
    expect(error.hint).toContain('dismiss alpha');
    await expectNothingChanged(made, ['alpha']);
    expect(hasPane(made, 'alpha')).toBe(true);
    expect(lineExists(made, 'alpha')).toBe(true);
  });

  it('does not refuse a stopped worker whose last event is busy: it has no process to end', async () => {
    const made = await make({ workers: [{ id: 'alpha', event: 'UserPromptSubmit', pane: false }] });
    const output = await outputOf(made, { words: ['alpha'], yes: true });
    expect(output.failed).toBe(false);
  });

  it('is a security stop and ends nothing when another folder owns the session of the node, so that session keeps running', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], tmux: { sessions: { [NODE]: '/other/node' } } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('safety');
    expect(made.tmux.sessions().has(NODE)).toBe(true);
    await expectNothingChanged(made, ['alpha']);
    expect(hasPane(made, 'alpha')).toBe(true);
  });
});

describe('dismiss ID: the path of the work copy', () => {
  it('is a security stop for a record whose work copy is outside work-copies/', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const file = workerPathsOf(HOME, 'alpha').recordFile;
    made.deps.seed(file, (made.deps.files.get(file) ?? '').replace(copyOf('alpha'), '/elsewhere/alpha'));
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('safety');
    expect(made.git.commands()).toEqual([]);
    await expectNothingChanged(made, []);
  });

  it('is a security stop when a folder above the work copy is a link, and the primary clone is untouched', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [`${HOME}/work-copies/web`]: cloneOf('web') } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('safety');
    expect(made.git.commands()).toEqual([]);
    await expectNothingChanged(made, ['alpha']);
  });

  it('is a security stop when the real path of the work copy leaves work-copies/, whatever the checks of the path said', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [`${HOME}/work-copies/web`]: '/elsewhere/web' } });
    // The link appears after the check of the path: lstat still says folder, and the real path leads outside.
    const hidden: FakeDeps = { ...made.deps, fs: { ...made.deps.fs, lstat: async (path) => (path === `${HOME}/work-copies/web` ? ok('dir' as const) : made.deps.fs.lstat(path)) } };
    made.deps.seedDir('/elsewhere/web/alpha');
    const result = await runDismiss(hidden, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('safety');
    expect(made.git.commands()).toEqual([]);
    await expectNothingChanged(made, ['alpha']);
  });

  it('is a security stop when the clone of the project is a link into the work copy, so the clone is never freed', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [cloneOf('web')]: copyOf('alpha') } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('safety');
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(made.git.commands().some((command) => command.startsWith('fetch'))).toBe(false);
    await expectNothingChanged(made, ['alpha']);
  });

  it('removes the work copy by the real path that the checks proved, not by the path of the record rule', async () => {
    // The folder of the node is a link: every real path lies below another folder than the path of the record rule.
    const real = (path: string): string => (path.startsWith(HOME) ? `/real/node${path.slice(HOME.length)}` : path);
    const made = await make({ workers: [{ id: 'alpha' }], git: { heads: { [real(copyOf('alpha'))]: HEAD } } });
    made.deps.seedDir(real(layoutOf(HOME).locksDir));
    const back = (path: string): string => (path.startsWith('/real/node') ? `${HOME}${path.slice('/real/node'.length)}` : path);
    const linked: FakeDeps = {
      ...made.deps,
      fs: {
        ...made.deps.fs,
        realpath: async (path) => {
          const resolved = await made.deps.fs.realpath(back(path));
          return resolved.ok ? ok(real(resolved.value)) : resolved;
        },
        lstat: (path) => made.deps.fs.lstat(back(path)),
        readTextLimited: (path, maxBytes) => made.deps.fs.readTextLimited(back(path), maxBytes),
      },
    };
    const result = await runDismiss(linked, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.failed).toBe(false);
    expect(removals(made)).toEqual([`worktree remove -- ${real(copyOf('alpha'))}`]);
    expect(textOf(result.value)).toContain(`Removed the work copy ${real(copyOf('alpha'))}`);
  });

  it('is a failure when the work copy is not a folder, and nothing changes', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.dirs.delete(copyOf('alpha'));
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('failure');
    expect(error.hint).toContain('dismiss alpha');
    await expectNothingChanged(made, ['alpha']);
  });

  it('is a failure when the project of the worker is not in the config', async () => {
    const made = await make({ workers: [{ id: 'alpha', project: 'api' }] });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('failure');
    await expectNothingChanged(made, ['alpha']);
  });
});

describe('dismiss ID: the git link of the work copy', () => {
  const alpha = copyOf('alpha');
  const link = `${alpha}/.git`;
  /** The git calls that run in the work copy. */
  const readsOf = (made: Made): readonly RunCall[] => made.git.calls.filter((call) => call.args[0] === '-C' && call.args[1] === alpha);

  it('reads the work copy from the git folder that the clone keeps for it, with the file monitor off, and reads the stash and the commits in the clone', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const output = await outputOf(made, { words: ['alpha'] });
    expect(output.failed).toBe(false);
    const reads = readsOf(made);
    expect(reads.map((call) => call.args[8])).toEqual(['rev-parse', 'symbolic-ref', 'status', 'status']);
    for (const call of reads) {
      expect(call.args.slice(2, 8)).toEqual(['-c', FILE_MONITOR_OFF_WORD, '--git-dir', adminOf('alpha'), '--work-tree', alpha]);
    }
  });

  it.each<[string, (made: Made) => void]>([
    [
      'names a folder inside the work copy that holds a matching back link',
      (made) => {
        made.deps.seed(link, `gitdir: ${alpha}/x\n`);
        made.deps.seed(`${alpha}/x/gitdir`, `${link}\n`);
      },
    ],
    [
      'names a relative folder inside the work copy that holds a matching back link',
      (made) => {
        made.deps.seed(link, 'gitdir: ./x\n');
        made.deps.seed(`${alpha}/x/gitdir`, `${link}\n`);
      },
    ],
    [
      'names the git folder of the clone itself',
      (made) => {
        made.deps.seed(link, `gitdir: ${cloneOf('web')}/.git\n`);
        made.deps.seed(`${cloneOf('web')}/.git/gitdir`, `${link}\n`);
      },
    ],
    [
      'names a folder that the clone keeps for another work copy',
      (made) => {
        made.deps.seed(link, `gitdir: ${adminOf('beta')}\n`);
      },
    ],
    [
      'names a folder of the clone whose back link names another file',
      (made) => {
        made.deps.seed(`${adminOf('alpha')}/gitdir`, `${copyOf('beta')}/.git\n`);
      },
    ],
    [
      'names a folder that does not exist',
      (made) => {
        made.deps.seed(link, `gitdir: ${cloneOf('web')}/.git/worktrees/ghost\n`);
      },
    ],
    [
      'holds no gitdir line',
      (made) => {
        made.deps.seed(link, 'not a link to a git folder\n');
      },
    ],
    [
      'is a folder',
      (made) => {
        made.deps.files.delete(link);
        made.deps.seedDir(link);
      },
    ],
    [
      'is missing',
      (made) => {
        made.deps.files.delete(link);
      },
    ],
  ])('is a security stop, with no git read of the work copy and no change, when the .git entry of the work copy %s', async (_name, change) => {
    const made = await make({ workers: [{ id: 'alpha' }, { id: 'beta' }] });
    change(made);
    for (const yes of [false, true]) {
      const error = await errorOf(made, { words: ['alpha'], yes });
      expect(error.kind).toBe('safety');
      expect(exitCodeOf[error.kind]).toBe(4);
      expect(error.hint).toContain('dismiss alpha');
    }
    expect(readsOf(made)).toEqual([]);
    expect(made.git.commands().some((command) => command.startsWith('fetch'))).toBe(false);
    await expectNothingChanged(made, ['alpha', 'beta']);
    expect(hasPane(made, 'alpha')).toBe(true);
  });

  it('is a security stop when the .git entry of the work copy is a link', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [link]: `${adminOf('alpha')}/../../.git` } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.kind).toBe('safety');
    expect(readsOf(made)).toEqual([]);
    await expectNothingChanged(made, ['alpha']);
  });

  it('stops with exit 4 and runs no git read in the work copy when the owner picks a worker with a bad git link, so nothing ends', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], terminal: { answer: 'alpha' } });
    made.deps.seed(link, `gitdir: ${alpha}/x\n`);
    made.deps.seed(`${alpha}/x/gitdir`, `${link}\n`);
    const error = await errorOf(made, { idle: true }, portOf({ alpha: NONE }));
    expect(error.kind).toBe('safety');
    expect(readsOf(made)).toEqual([]);
    await expectNothingChanged(made, ['alpha']);
  });
});

describe('dismiss ID: the refusals of the path checks speak the words of dismiss', () => {
  const alpha = copyOf('alpha');
  const AGAIN = 'Run "factory dismiss alpha" again.';

  it('says dismiss in the failure for a work copy that is not a folder', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.dirs.delete(alpha);
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toBe(`the work copy ${alpha} of the worker alpha is not a folder`);
    expect(error.hint).toBe(`Restore the folder. ${AGAIN}`);
  });

  it('says dismiss in the failure for a project that the config does not list', async () => {
    const made = await make({ workers: [{ id: 'alpha', project: 'api' }] });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toBe('the project api of the worker alpha is not in the config of this node');
    expect(error.hint).toBe(`Add the project to the config. ${AGAIN}`);
  });

  it('says dismiss in the stop for a .git entry that does not name the folder of the clone', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    made.deps.seed(`${alpha}/.git`, 'not a link to a git folder\n');
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toBe(
      `the file .git of the work copy ${alpha} of the worker alpha does not name the folder that the clone ${cloneOf('web')} keeps for it, so dismiss runs no git command there`,
    );
    expect(error.hint).toBe(`Check the file .git in the work copy. ${AGAIN}`);
  });

  it('says dismiss in the stop for a clone that lies inside the work copy', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [cloneOf('web')]: alpha } });
    const error = await errorOf(made, { words: ['alpha'], yes: true });
    expect(error.message).toBe(
      `the clone ${cloneOf('web')} of the project web lies inside the work copy of the worker alpha, so dismiss does not free it`,
    );
    expect(error.hint).toBe(`Check the path of the project in the config. ${AGAIN}`);
  });

  it('says dismiss in the stop for a work copy whose real path leaves work-copies/', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], links: { [`${HOME}/work-copies/web`]: '/elsewhere/web' } });
    const hidden: FakeDeps = { ...made.deps, fs: { ...made.deps.fs, lstat: async (path) => (path === `${HOME}/work-copies/web` ? ok('dir' as const) : made.deps.fs.lstat(path)) } };
    made.deps.seedDir('/elsewhere/web/alpha');
    const result = await runDismiss(hidden, optionsOf({ words: ['alpha'], yes: true }), recipes, unknownPort);
    if (result.ok) throw new Error('the command did not fail');
    expect(result.error.message).toBe(
      `the work copy ${alpha} of the worker alpha is not a folder of work-copies/<project>/alpha, so dismiss does not free it`,
    );
    expect(result.error.hint).toBe(`Check the folder and the links in its path. ${AGAIN}`);
  });
});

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

  it('lists the idle workers with their state and whether the work is pushed, and changes nothing', async () => {
    const made = await idleFleet({ git: { status: { [copyOf('beta')]: ' M b.ts\0' } } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    const rows = rowsOf(made, 3);
    expect(rows[0]).toEqual(Object.values(dismissWords.columns));
    expect(rows.slice(1)).toEqual([
      ['alpha', 'web', 'at prompt', 'yes', '0'],
      ['beta', 'web', 'at prompt', 'no', '-'],
      ['gamma', 'api', 'at prompt', 'yes', '0'],
    ]);
    expect(output.failed).toBe(false);
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
    expect(made.deps.prompts).toEqual([]);
  });

  describe('the ignored files in the table', () => {
    const FILES = ['cache/run.log', 'dist/'];
    const MANY = Array.from({ length: dismissWords.maxIgnoredShown + 4 }, (_, index) => `cache/file-${String(index).padStart(2, '0')}.log`);

    it('keeps both panes when an ignored file changes while the user picks', async () => {
      const files = ['first.log'];
      const made = await idleFleet({
        git: { ignoredFiles: { [copyOf('beta')]: files } },
        terminal: { answer: 'alpha beta' },
        atPrompt: () => { files[0] = 'second.log'; },
      });
      const error = await errorOf(made, { idle: true }, portOf(items));
      expect(error.message).toContain('the list of ignored files of the worker beta changed');
      expect(error.hint).toContain('dismiss --idle');
      await expectNothingChanged(made, ['alpha', 'beta']);
    });

    describe('for a worker with no count', () => {
      /** The work of beta is not pushed at the table, and it is pushed when the user gave the pick. */
      const pushedLate = (files: readonly string[]): Promise<Made> => {
        const status: Record<string, string> = { [copyOf('beta')]: ' M b.ts\0' };
        return idleFleet({
          git: { status, ignoredFiles: { [copyOf('beta')]: files } },
          terminal: { answer: 'alpha beta' },
          atPrompt: () => { delete status[copyOf('beta')]; },
        });
      };

      it('stops before the first change when the free deletes a file that the table did not count', async () => {
        const made = await pushedLate(['first.log']);
        const error = await errorOf(made, { idle: true }, portOf(items));
        expect(rowsOf(made, 3)[2]).toEqual(['beta', 'web', 'at prompt', 'no', '-']);
        expect(exitCodeOf[error.kind]).toBe(1);
        expect(error.message).toBe('the list of ignored files of the worker beta changed');
        expect(error.hint).toBe('Run "factory dismiss --idle" again.');
        await expectNothingChanged(made, ['alpha', 'beta']);
      });

      it('stops in the same way when the list of the table was not readable', async () => {
        const fails: Record<string, string> = { [copyOf('beta')]: 'fatal: unable to read the index' };
        const made = await idleFleet({
          git: { ignoredFiles: { [copyOf('beta')]: ['first.log'] }, ignoredReadFails: fails },
          terminal: { answer: 'alpha beta' },
          atPrompt: () => { delete fails[copyOf('beta')]; },
        });
        const error = await errorOf(made, { idle: true }, portOf(items));
        expect(rowsOf(made, 3)[2]).toEqual(['beta', 'web', 'at prompt', 'yes', '-']);
        expect(error.message).toBe('the list of ignored files of the worker beta changed');
        await expectNothingChanged(made, ['alpha', 'beta']);
      });

      it('frees the worker when there is no ignored file', async () => {
        const made = await pushedLate([]);
        const output = await outputOf(made, { idle: true }, portOf(items));
        expect(rowsOf(made, 3)[2]).toEqual(['beta', 'web', 'at prompt', 'no', '-']);
        expect(output.failed).toBe(false);
        expect(await recordState(made, 'alpha')).toBe('absent');
        expect(await recordState(made, 'beta')).toBe('absent');
      });
    });

    it('shows the count of the ignored files that the free of each worker deletes', async () => {
      const made = await idleFleet({ git: { ignoredFiles: { [copyOf('alpha')]: FILES } } });
      const output = await outputOf(made, { idle: true }, portOf(items));
      expect(rowsOf(made, 3)[0]).toEqual(['ID', 'PROJECT', 'STATE', 'PUSHED', 'IGNORED']);
      expect(rowsOf(made, 3).slice(1).map((row) => [row[0], row[4]])).toEqual([
        ['alpha', '2'],
        ['beta', '0'],
        ['gamma', '0'],
      ]);
      expect(output.json).toMatchObject({
        workers: expect.arrayContaining([
          expect.objectContaining({ id: 'alpha', ignoredCount: 2, ignoredMore: false }),
          expect.objectContaining({ id: 'beta', ignoredCount: 0, ignoredMore: false }),
        ]),
      });
      await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
    });

    it('says "more than" the cap for a list that reached the cap', async () => {
      const made = await idleFleet({ git: { ignoredFiles: { [copyOf('alpha')]: MANY } } });
      const output = await outputOf(made, { idle: true }, portOf(items));
      expect(rowsOf(made, 3)[1]).toEqual(['alpha', 'web', 'at prompt', 'yes', `more than ${dismissWords.maxIgnoredShown}`]);
      expect(output.json).toMatchObject({
        workers: expect.arrayContaining([expect.objectContaining({ id: 'alpha', ignoredCount: dismissWords.maxIgnoredShown, ignoredMore: true })]),
      });
    });

    it('shows no count for a worker whose work is not pushed, and reads no ignored files of it', async () => {
      const made = await idleFleet({ git: { status: { [copyOf('beta')]: ' M b.ts\0' }, ignoredFiles: { [copyOf('beta')]: FILES } } });
      const output = await outputOf(made, { idle: true }, portOf(items));
      expect(rowsOf(made, 3)[2]).toEqual(['beta', 'web', 'at prompt', 'no', '-']);
      expect(output.json).toMatchObject({ workers: expect.arrayContaining([expect.objectContaining({ id: 'beta', ignoredCount: null, ignoredMore: false })]) });
    });

    it('does not stop the list when the read of the ignored files of one worker fails: its cell shows no count', async () => {
      const made = await idleFleet({ git: { ignoredFiles: { [copyOf('beta')]: FILES }, ignoredReadFails: { [copyOf('alpha')]: 'fatal: unable to read the index' } } });
      const output = await outputOf(made, { idle: true }, portOf(items));
      expect(output.failed).toBe(false);
      expect(rowsOf(made, 3).slice(1)).toEqual([
        ['alpha', 'web', 'at prompt', 'yes', '-'],
        ['beta', 'web', 'at prompt', 'yes', '2'],
        ['gamma', 'api', 'at prompt', 'yes', '0'],
      ]);
      expect(output.json).toMatchObject({
        workers: expect.arrayContaining([
          expect.objectContaining({ id: 'alpha', pushed: true, ignoredCount: null, ignoredMore: false }),
          expect.objectContaining({ id: 'beta', ignoredCount: 2 }),
        ]),
      });
      await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
    });

    it('writes the table before it asks which workers to dismiss', async () => {
      let shown = '';
      const made = await idleFleet({
        terminal: { answer: '' },
        git: { ignoredFiles: { [copyOf('alpha')]: FILES } },
        atPrompt: (typing) => {
          shown = typing.deps.written.join('');
        },
      });
      const output = await outputOf(made, { idle: true }, portOf(items));
      expect(shown).toContain('IGNORED');
      expect(shown.split('\n').find((line) => line.startsWith('alpha'))).toMatch(/yes\s+2$/);
      expect(textOf(output)).toContain('Nothing picked');
      expect(textOf(output)).not.toContain('IGNORED');
    });

    it('shows the table once also after a pick: the free lines follow it', async () => {
      const made = await idleFleet({ terminal: { answer: 'alpha' }, git: { ignoredFiles: { [copyOf('alpha')]: FILES } } });
      const output = await outputOf(made, { idle: true }, portOf(items));
      expect(made.deps.written.join('').match(/IGNORED/g)).toHaveLength(1);
      expect(textOf(output)).toContain('The removal deleted 2 ignored files: cache/run.log, dist/.');
    });
  });

  it('says so when no worker is idle', async () => {
    const made = await idleFleet();
    const output = await outputOf(made, { idle: true });
    expect(textOf(output)).toContain('No idle');
    expect(output.failed).toBe(false);
  });

  const fetchedBy = (made: Made): string[] => made.git.calls.filter((call) => call.args[2] === 'fetch').map((call) => call.args[1] ?? '').sort();

  it('fetches once for each clone to list the workers', async () => {
    const made = await idleFleet();
    await outputOf(made, { idle: true }, portOf(items));
    expect(fetchedBy(made)).toEqual([cloneOf('api'), cloneOf('web')]);
  });

  it('fetches again, once for each clone of a pick, after the pick, so the pushed test judges the remote of that time', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha beta' } });
    await outputOf(made, { idle: true }, portOf(items));
    expect(fetchedBy(made)).toEqual([cloneOf('api'), cloneOf('web'), cloneOf('web')]);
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

  it('prints STUCK with the command for one worker when a picked worker needs consent, and frees the others', async () => {
    const made = await idleFleet({
      terminal: { answer: 'alpha gamma' },
      git: { remotes: { [cloneOf('web')]: { copies: {} }, [cloneOf('api')]: { copies: { 'worker/gamma': HEAD } } }, stashes: { [cloneOf('api')]: 1 } },
    });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.exitCode).toBe(1);
    expect(textOf(output)).toMatch(/^STUCK: the branch worker\/alpha is not on the remote/m);
    expect(textOf(output)).toContain('factory dismiss alpha --yes --force');
    expect(output.json).toMatchObject({ picked: ['alpha', 'gamma'], stuck: ['alpha'] });
    expect(output.warnings).toEqual([expect.stringContaining('the stash of the repo holds 1 entry')]);
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(await recordState(made, 'gamma')).toBe('absent');
  });

  it('lists a worker as pushed, and frees it, when its head is the recorded head of a closed item', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha' }, git: { remotes: { [cloneOf('web')]: { copies: {} } } } });
    const port = portOf({ alpha: knownItem(null, { closed: ['B-1'], mergedPrHeads: [HEAD] }) });
    const output = await outputOf(made, { idle: true }, port);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ freed: true, workers: [{ id: 'alpha', pushed: true }] });
  });

  it('refuses the pick of its own pane before the first change, also as the second worker of the pick', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha beta' } });
    const own: FakeDeps = { ...made.deps, env: { ...made.deps.env, FACTORY_SESSION: 'demo', TMUX_PANE: paneOf(made, 'beta').id } };
    const error = await errorOf({ ...made, deps: own }, { idle: true }, portOf(items));
    expect(error.message).toContain('from its own pane');
    await expectNothingChanged(made, ['alpha', 'beta']);
  });

  it('checks each picked worker again right before its removal', async () => {
    let reads = 0;
    const port: WorkItemPort = {
      itemsOf: async (_deps, _home, ids) => {
        reads += 1;
        return ok(new Map(ids.map((id) => [id, reads === 3 ? busyWith('B-9') : NONE] as const)));
      },
    };
    const made = await make({ workers: [{ id: 'alpha' }], terminal: { answer: 'alpha' } });
    const error = await errorOf(made, { idle: true }, port);
    expect(error.message).toContain('has new open work: B-9');
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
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
    expect(removals(made).sort()).toEqual([`worktree remove -- ${copyOf('alpha')}`, `worktree remove -- ${copyOf('gamma', 'api')}`].sort());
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

  it('changes nothing for an empty answer', async () => {
    const made = await idleFleet({ terminal: { answer: '   ' } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(textOf(output)).toContain('Nothing picked');
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
  });

  it('keeps the pane of a picked worker whose work is not pushed, prints STUCK, and still frees the others', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha beta' }, git: { status: { [copyOf('beta')]: ' M b.ts\0' } } });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(1);
    expect(output.lines.filter((line) => line.text.startsWith(dismissWords.stuck))).toHaveLength(1);
    expect(hasPane(made, 'beta')).toBe(true);
    expect(await recordState(made, 'beta')).toBe('valid');
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('reads the state of the workers again after the pick, and refuses a pick that turned busy while the owner typed, with nothing ended', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha beta' }, atPrompt: (turned) => turned.turnBusy('alpha') });
    const error = await errorOf(made, { idle: true }, portOf(items));
    expect(error.kind).toBe('failure');
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('alpha');
    expect(error.hint).toContain('dismiss --idle');
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
    expect(hasPane(made, 'alpha')).toBe(true);
    expect(hasPane(made, 'beta')).toBe(true);
  });

  it('checks the pushed test again after the pick: work that the owner left changed while typing keeps its pane, and the others are freed', async () => {
    const status: Record<string, string> = {};
    const made = await idleFleet({
      terminal: { answer: 'alpha beta' },
      git: { status },
      atPrompt: () => {
        status[copyOf('beta')] = '?? late.md\0';
      },
    });
    const output = await outputOf(made, { idle: true }, portOf(items));
    expect(output.failed).toBe(true);
    expect(output.exitCode).toBe(1);
    expect(output.lines.filter((line) => line.text.startsWith(dismissWords.stuck)).map((line) => line.text).join('\n')).toContain('late.md');
    expect(hasPane(made, 'beta')).toBe(true);
    expect(await recordState(made, 'beta')).toBe('valid');
    expect(hasPane(made, 'alpha')).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it.each<[string, string, Seed, string]>([
    ['a worker that is not listed', 'ghost', { id: 'alpha' }, 'status'],
    ['a worker that is not idle', 'delta', { id: 'delta', recent: true }, 'status'],
    ['a busy worker', 'alpha', { id: 'alpha', event: 'UserPromptSubmit' }, 'dismiss --idle'],
    ['a worker whose state is not known', 'alpha', { id: 'alpha', event: null, percentOnly: true }, 'status'],
    ['a worker with no live pane', 'alpha', { id: 'alpha', pane: false }, 'status'],
  ])('refuses the pick of %s with a remedy, exit 1, and ends nothing', async (_name, pick, seed, remedy) => {
    const made = await make({ workers: [seed, { id: 'zed' }], terminal: { answer: `${pick} zed` } });
    const error = await errorOf(made, { idle: true }, portOf({ alpha: NONE, delta: NONE, zed: NONE }));
    expect(error.kind).toBe('failure');
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toContain(remedy);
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
      expect(rowsOf(made, 1).slice(1)).toEqual([['alpha', 'web', 'at prompt', 'yes', '0']]);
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

    it('reads the work items again at the pick, and refuses a worker whose work item is unknown then', async () => {
      let reads = 0;
      const port: WorkItemPort = {
        itemsOf: async (_deps, _home, ids) => {
          reads += 1;
          return ok(new Map(reads === 1 ? ids.map((id) => [id, NONE] as const) : []));
        },
      };
      const made = await make({ workers: TWO, terminal: { answer: 'alpha' } });
      const error = await errorOf(made, { idle: true }, port);
      expect(reads).toBe(2);
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('alpha');
      await expectNothingChanged(made, ['alpha', 'beta']);
    });
  });

  it('ends nothing when another folder owns the session of the node, so that session keeps running', async () => {
    const made = await idleFleet({ terminal: { answer: 'alpha' }, tmux: { sessions: { [NODE]: '/other/node' } } });
    const error = await errorOf(made, { idle: true }, portOf(items));
    expect(error.kind).toBe('safety');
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

  it('reads the board file once to list the idle workers, once after the pick, and once right before the removal', async () => {
    const listed = await withBoard(BOARD);
    const listReads = countReadsOf(listed.deps, BOARD_FILE);
    await runDismiss(listReads.deps, optionsOf({ idle: true }), recipes, BOARD_PORT);
    expect(listReads.count()).toBe(1);
    const picked = await withBoard(BOARD, { terminal: { answer: 'alpha' } });
    const pickReads = countReadsOf(picked.deps, BOARD_FILE);
    const result = await runDismiss(pickReads.deps, optionsOf({ idle: true }), recipes, BOARD_PORT);
    expect(result.ok).toBe(true);
    expect(pickReads.count()).toBe(3);
  });

  it('refuses a pick of a worker that got an item in progress while the owner typed, with nothing ended', async () => {
    const made = await withBoard(BOARD, {
      terminal: { answer: 'alpha gamma' },
      atPrompt: (typing) => typing.deps.seed(BOARD_FILE, boardText([itemRecord('B-1', { status: 'doing', lane: 'alpha' })])),
    });
    const error = await errorOf(made, { idle: true }, BOARD_PORT);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('alpha');
    await expectNothingChanged(made, ['alpha', 'beta', 'gamma']);
  });
});

describe('the accepted heads of the pushed test', () => {
  const alpha = copyOf('alpha');
  /** The merge commit of a squash merge: a commit that the work copy never held. */
  const MERGE = 'c'.repeat(40);
  /** The remote dropped the branch of the worker after the squash merge, and its head is not below the default branch. */
  const squashed: GitFixture = {
    repos: { [cloneOf('web')]: { originHead: 'origin/main' } },
    remotes: { [cloneOf('web')]: { copies: { main: MERGE } } },
  };

  const planOf = async (made: Made): Promise<DismissPlan> => {
    const plan = await planDismiss(made.deps, HOME, sampleConfig(), { id: 'alpha', project: 'web' });
    if (!plan.ok) throw new Error(plan.error.message);
    const fetched = await fetchClone(made.deps, plan.value);
    if (!fetched.ok) throw new Error(fetched.error.message);
    return plan.value;
  };

  const reasonsOf = async (made: Made, accepted: readonly string[] = []): Promise<readonly string[]> => {
    const checked = await checkPushed(made.deps, await planOf(made), { acceptedHeads: accepted });
    if (!checked.ok) throw new Error(checked.error.message);
    const { stops, unpushed } = checked.value;
    return [...stops.map(({ reason }) => reason), ...(unpushed === null ? [] : [unpushed])];
  };

  it('gives a reason for a head that is on no remote branch when no head is accepted', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: squashed });
    expect(await reasonsOf(made)).toEqual([expect.stringContaining('is not on the remote')]);
  });

  it('dismiss ID frees a squash-merged branch that the remote dropped, with no question, only when its head is the recorded head', async () => {
    const recorded = (head: string) => portOf({ alpha: knownItem(null, { closed: ['B-1'], mergedPrHeads: [head] }) });
    const other = await make({ workers: [{ id: 'alpha' }], git: squashed });
    const stuck = await outputOf(other, { words: ['alpha'], yes: true }, recorded(MERGE));
    expect(stuck.exitCode).toBe(1);
    expect(textOf(stuck)).toContain('STUCK: the branch worker/alpha is not on the remote');
    await expectNothingChanged(other, ['alpha']);

    const same = await make({ workers: [{ id: 'alpha' }], git: squashed, terminal: { answer: 'n' } });
    const output = await outputOf(same, { words: ['alpha'], yes: true }, recorded(HEAD));
    expect(output.failed).toBe(false);
    expect(same.deps.prompts).toEqual([]);
    expect(await recordState(same, 'alpha')).toBe('absent');
  });

  it('passes a head that equals an accepted head', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: squashed });
    expect(await reasonsOf(made, [OLDER, HEAD])).toEqual([]);
  });

  it('gives a reason for a head that is not an accepted head, the merge commit included', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: squashed });
    expect(await reasonsOf(made, [MERGE])).toEqual([expect.stringContaining('is not on the remote')]);
    expect(await reasonsOf(made, [])).toEqual([expect.stringContaining('is not on the remote')]);
  });

  it('does not clear the clean test: an accepted head with a changed file is still stuck', async () => {
    const dirty = await make({ workers: [{ id: 'alpha' }], git: { ...squashed, status: { [alpha]: ' M src/changed.ts\0' } } });
    expect(await reasonsOf(dirty, [HEAD])).toEqual([expect.stringContaining('src/changed.ts')]);
  });

  it('does not clear a work copy with no commit', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], git: { ...squashed, heads: {} } });
    expect(await reasonsOf(made, [HEAD])).toEqual(['the work copy has no commit']);
  });
});

describe('dismiss: a session whose last event says nothing about it now', () => {
  const settingsFile = `${copyOf('alpha')}/.claude/settings.local.json`;
  const turnHooksOff = (made: Made): void => void made.deps.seed(settingsFile, '{"disableAllHooks":true}');
  const free = portOf({ alpha: NONE });
  const LATER = Date.parse('2030-01-02T04:00:00.000Z');

  it('ends nothing with every hook off, and names the setting and the step that works', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    turnHooksOff(made);
    const output = await outputOf(made, { words: ['alpha'], yes: true, force: true }, free);
    expect(output.exitCode).toBe(1);
    expect(textOf(output)).toContain(`cannot tell if the worker alpha waits at its prompt or works: disableAllHooks is true in ${settingsFile}`);
    expect(textOf(output)).toContain('When it waits at its prompt, end that pane.');
    expect(textOf(output)).not.toContain('next hook event');
    await expectKept(made);
  });

  it('ends nothing for an event of an earlier process', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], startOf: () => LATER });
    const output = await outputOf(made, { words: ['alpha'], yes: true, force: true }, free);
    expect(output.exitCode).toBe(1);
    expect(textOf(output)).toContain('cannot tell if the worker alpha waits at its prompt or works');
    await expectKept(made);
  });

  it('does not list the worker in the pick step', async () => {
    const off = await make({ workers: [{ id: 'alpha' }] });
    expect((await outputOf(off, { idle: true }, free)).json).toMatchObject({ workers: [{ id: 'alpha' }] });
    turnHooksOff(off);
    expect((await outputOf(off, { idle: true }, free)).json).toMatchObject({ workers: [] });
    const old = await make({ workers: [{ id: 'alpha' }], startOf: () => LATER });
    expect((await outputOf(old, { idle: true }, free)).json).toMatchObject({ workers: [] });
  });

  it('checks the settings again right before the signal', async () => {
    const made = await make({ workers: [{ id: 'alpha' }], atFetch: turnHooksOff });
    const error = await errorOf(made, { words: ['alpha'], yes: true }, free);
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(`disableAllHooks is true in ${settingsFile}`);
    await expectKept(made);
  });

  it('frees the worker after the step of the remedy: its pane ended', async () => {
    const made = await make({ workers: [{ id: 'alpha', pane: false }] });
    turnHooksOff(made);
    expect((await outputOf(made, { words: ['alpha'], yes: true }, free)).failed).toBe(false);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });
});

describe('freeWorker: the check before the removal', () => {
  const requestOf = async (made: Made, beforeRemoval: FreeRequest['beforeRemoval']): Promise<FreeRequest> => {
    const plan = await planDismiss(made.deps, HOME, sampleConfig(), { id: 'alpha', project: 'web' });
    if (!plan.ok) throw new Error(plan.error.message);
    const panes = await readPanes(made.deps, NODE, HOME);
    if (!panes.ok) throw new Error(panes.error.message);
    return { home: HOME, session: NODE, plan: plan.value, panes: panes.value, lineSession: made.sessions.get('alpha') ?? null, beforeRemoval };
  };

  it('runs after the pane ends and before the work copy is removed', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const seen: string[][] = [];
    const freed = await freeWorker(made.deps, await requestOf(made, async () => (seen.push([...made.events]), ok(undefined))));
    expect(freed.ok).toBe(true);
    expect(seen).toEqual([['terminate']]);
    expect(made.events).toEqual(['terminate', 'worktree-remove']);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it('keeps the work copy and the record when the check fails, and names what ended before', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const freed = await freeWorker(made.deps, await requestOf(made, async () => failure('the board changed')));
    expect(freed.ok).toBe(false);
    if (freed.ok) return;
    expect(freed.error.kind).toBe('failure');
    expect(exitCodeOf[freed.error.kind]).toBe(1);
    expect(freed.error.message).toContain('the board changed');
    expect(freed.error.message).toContain('Done before this fault: ended the pane');
    expect(freed.error.hint).toContain('dismiss alpha');
    expect(made.events).toEqual(['terminate']);
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(lineExists(made, 'alpha')).toBe(true);
  });

  it('keeps the remedy that the check gives', async () => {
    const made = await make({ workers: [{ id: 'alpha' }] });
    const freed = await freeWorker(made.deps, await requestOf(made, async () => failure('the board changed', 'Ask the owner.')));
    expect(!freed.ok && freed.error.hint).toBe('Ask the owner.');
  });
});

const BOARD_FILE = join(layoutOf(HOME).stateDir, files.board);
const BOARD_PORT = boardWorkItems(recipes);
/** The board of a worker that finished: its one item is closed, and it can hold the head of the merged pull request. */
const closedBoard = (more: Readonly<Record<string, unknown>> = {}): string => boardText([itemRecord('B-1', { status: 'done', lane: 'alpha', ...more })]);
const withOpen = (...ids: readonly string[]): string =>
  boardText([itemRecord('B-1', { status: 'done', lane: 'alpha' }), ...ids.map((id) => itemRecord(id, { status: 'doing', lane: 'alpha' }))]);

/** The machine changes with `change` right after the pane of the worker ended, before the second check. */
const changingDeps = (made: Made, change: (made: Made) => void): FakeDeps => ({
  ...made.deps,
  terminate: (pid) => {
    change(made);
    return made.deps.terminate(pid);
  },
});

describe('dismiss ID --yes: the check right before the removal', () => {
  const alpha = copyOf('alpha');

  const world = async (setup: Partial<Setup> = {}, board: string | null = closedBoard()): Promise<Made> => {
    const made = await make({ workers: [{ id: 'alpha' }], config: sampleConfigWithBoard(), ...setup });
    if (board !== null) made.deps.seed(BOARD_FILE, board);
    return made;
  };

  const expectStopped = async (made: Made, change: (made: Made) => void, reason: string, options: Partial<DismissOptions> = {}): Promise<void> => {
    const error = await errorOf({ ...made, deps: changingDeps(made, change) }, { words: ['alpha'], yes: true, ...options }, BOARD_PORT);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(reason);
    expect(error.message).toContain('the worker alpha was not freed');
    expect(error.message).toContain('Done before this fault: ended the pane');
    expect(removals(made)).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('valid');
    expect(lineExists(made, 'alpha')).toBe(true);
  };

  it('stops when the board gives the worker an open item after the first check, also with --force', async () => {
    for (const force of [false, true]) {
      await expectStopped(await world(), ({ deps }) => deps.seed(BOARD_FILE, withOpen('B-2')), 'has new open work: B-2', { force });
    }
  });

  it('stops for one more open item when the user agreed to free the worker with another open item', async () => {
    const made = await world({}, withOpen('B-2'));
    await expectStopped(made, ({ deps }) => deps.seed(BOARD_FILE, withOpen('B-2', 'B-3')), 'has new open work: B-3', { force: true });
  });

  it('stops when the board cannot be read the second time', async () => {
    await expectStopped(await world(), ({ deps }) => deps.seed(BOARD_FILE, 'not json'), 'cannot read the board');
  });

  it('stops when the config no longer names the worker field at the second read of the board', async () => {
    const { worker_field: _field, ...board } = sampleBoard();
    await expectStopped(await world(), ({ deps }) => seedConfig(deps, HOME, sampleConfigWithBoard(board)),
      'the board no longer says what work the worker alpha has');
  });

  it('frees a worker when the board cannot be read in both checks', async () => {
    const made = await world({}, 'not json');
    const output = await outputOf(made, { words: ['alpha'], yes: true }, BOARD_PORT);
    expect(output.failed).toBe(false);
    expect(textOf(output)).toContain('The board does not say if the worker alpha has open work.');
    expect(output.warnings).toEqual([expect.stringContaining(files.board)]);
  });

  it('stops when the head moves after the first check, also when the remote branch holds the new head, and also with --force', async () => {
    for (const force of [false, true]) {
      const heads: Record<string, string> = { [alpha]: HEAD };
      const made = await world({ git: { heads, ancestors: { [HEAD]: [OLDER] } } });
      const move = (): void => {
        heads[alpha] = OLDER;
      };
      await expectStopped(made, move, `the head of the work copy moved from ${HEAD} to ${OLDER} after the first check`, { force });
    }
  });

  it('stops when the recorded head that cleared the first check leaves the board before the second check', async () => {
    const made = await world({ git: { remotes: { [cloneOf('web')]: { copies: {} } } } }, closedBoard({ [boardKeys.mergedPrHead]: HEAD }));
    await expectStopped(made, ({ deps }) => deps.seed(BOARD_FILE, closedBoard()), 'the branch worker/alpha is not on the remote');
  });

  it('stops when the work copy gets a changed file after the first check, also with --force', async () => {
    for (const force of [false, true]) {
      const status: Record<string, string> = {};
      const late = (): void => {
        status[alpha] = ' M late.ts\0';
      };
      await expectStopped(await world({ git: { status } }), late, 'late.ts', { force });
    }
  });

  it('keeps the work copy if the branch changes at the same head, also with --force', async () => {
    const headBranches: Record<string, string> = { [alpha]: 'worker/alpha' };
    const change = (): void => {
      headBranches[alpha] = 'other';
    };
    await expectStopped(await world({ git: { headBranches } }), change, 'the branch of the work copy changed', { force: true });
  });

  it('keeps a record that now names a worker in another project', async () => {
    const file = workerPathsOf(HOME, 'alpha').recordFile;
    await expectStopped(await world(), ({ deps }) => {
      deps.seed(file, (deps.files.get(file) ?? '').replace(alpha, copyOf('alpha', 'api')).replace('"web"', '"api"'));
    }, 'the project of the worker changed');
  });

  it('keeps the record when the session pointer changes after the pane ends', async () => {
    await expectStopped(await world(), ({ deps }) => {
      deps.seed(workerPathsOf(HOME, 'alpha').lastSessionFile, `${sessionOf(1)}\n`);
    }, 'the session of the worker changed');
  });

  it('keeps an inbox file that arrived after the first check', async () => {
    const made = await world();
    const file = `${workerPathsOf(HOME, 'alpha').inboxDir}/late.md`;
    await expectStopped(made, ({ deps }) => deps.seed(file, 'notes'), 'the list of inbox files changed', { force: true });
    expect(made.deps.files.get(file)).toBe('notes');
  });

  it('keeps a notes file that arrived after the first check', async () => {
    const made = await world();
    const file = workerPathsOf(HOME, 'alpha').notesFile;
    await expectStopped(made, ({ deps }) => deps.seed(file, 'notes'), 'the notes file changed', { force: true });
    expect(made.deps.files.get(file)).toBe('notes');
  });

  it('keeps a new ignored file that the first check did not list', async () => {
    const files: string[] = [];
    const made = await world({ git: { ignoredFiles: { [alpha]: files } } });
    await expectStopped(made, () => files.push('late.log'), 'the list of ignored files changed');
  });

  it('keeps the work copy if its git folder changes with a valid back link', async () => {
    const other = adminOf('beta');
    await expectStopped(await world(), ({ deps }) => {
      deps.seed(`${alpha}/.git`, `gitdir: ${other}\n`);
      deps.seed(`${other}/gitdir`, `${alpha}/.git\n`);
    }, 'the work copy changed');
  });

  it('stops when HEAD leaves its branch for a commit on no branch after the first check', async () => {
    const headBranches: Record<string, string | null> = {};
    const leave = (): void => {
      headBranches[alpha] = null;
    };
    await expectStopped(await world({ git: { headBranches } }), leave, 'is on no branch', { force: true });
  });

  describe('the state lock of the free', () => {
    const LOCK_FILE = join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
    const recordDir = workerPathsOf(HOME, 'alpha').dir;

    it('holds the lock from the second read of the board to the delete of the record', async () => {
      const made = await world();
      const lineFile = `${layoutOf(HOME).heartbeatDir}/${made.sessions.get('alpha') ?? ''}`;
      const trail: string[] = [];
      const note = (step: string): void => {
        trail.push(`${step}:${made.deps.files.has(LOCK_FILE) ? 'held' : 'free'}`);
      };
      const deps: FakeDeps = {
        ...made.deps,
        run: (command, args, options) => {
          if (command === 'git' && args.includes('worktree') && args.includes('remove')) note('remove the work copy');
          return made.deps.run(command, args, options);
        },
        fs: {
          ...made.deps.fs,
          readTextLimited: (path, maxBytes, decode) => {
            if (path === BOARD_FILE) note('read the board');
            return made.deps.fs.readTextLimited(path, maxBytes, decode);
          },
          remove: (path) => {
            if (path === lineFile) note('delete the line');
            if (path === recordDir) note('delete the record');
            return made.deps.fs.remove(path);
          },
        },
      };
      const output = await outputOf({ ...made, deps }, { words: ['alpha'], yes: true }, BOARD_PORT);
      expect(output.failed).toBe(false);
      expect(trail).toEqual([
        'read the board:free',
        'read the board:held',
        'remove the work copy:held',
        'delete the line:held',
        'delete the record:held',
      ]);
      expect(made.deps.files.has(LOCK_FILE)).toBe(false);
    });

    it('makes a board writer wait while the work copy is removed, so no item can name the worker before its record is gone', async () => {
      const made = await world();
      const write = (): Promise<boolean> => withStateLock(made.deps, layoutOf(HOME), async () => ok(undefined)).then((result) => result.ok);
      const blocked: boolean[] = [];
      const deps: FakeDeps = {
        ...made.deps,
        run: async (command, args, options) => {
          if (command === 'git' && args.includes('worktree') && args.includes('remove')) blocked.push(!(await write()));
          return made.deps.run(command, args, options);
        },
      };
      await outputOf({ ...made, deps }, { words: ['alpha'], yes: true }, BOARD_PORT);
      expect(blocked).toEqual([true]);
      expect(await write()).toBe(true);
    });

    it('frees nothing more when another process holds the lock, and names the pane that ended', async () => {
      const made = await world();
      made.deps.seed(LOCK_FILE, 'another-holder\n');
      const error = await errorOf(made, { words: ['alpha'], yes: true }, BOARD_PORT);
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('another process holds the lock');
      expect(error.message).toContain('Done before this fault: ended the pane');
      expect(removals(made)).toEqual([]);
      expect(await recordState(made, 'alpha')).toBe('valid');
      expect(lineExists(made, 'alpha')).toBe(true);
    });
  });

  it('gives the same result whatever the display data of a work item claims', async () => {
    const claim: WorkItemDisplay = { title: 'Merged', stage: 'merged', stageAt: '2030-01-02T10:11:12.345Z', status: 'done' };
    const run = async (work: WorkItem): Promise<CommandOutput> =>
      outputOf(await make({ workers: [{ id: 'alpha' }] }), { words: ['alpha'], yes: true }, portOf({ alpha: work }));
    expect(await run(knownItem('B-7', { display: claim }))).toEqual(await run(busyWith('B-7')));
    expect(await run(knownItem(null, { display: claim }))).toEqual(await run(NONE));
  });
});

describe('the checks of dismiss', () => {
  const alpha = copyOf('alpha');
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

  const isFreed = async (made: Made): Promise<boolean> => (await recordState(made, 'alpha')) === 'absent';

  describe('the checks of a free', () => {
    it('dismiss ID --yes keeps a worker whose branch is not on the remote', async () => {
      const made = await listedMake({ git: { remotes: { [cloneOf('web')]: { copies: {} } } } });
      const result = await runOn(made, ['alpha', '--yes']);
      expect(result.code, result.err).toBe(1);
      expect(await isFreed(made)).toBe(false);
    });

    it('dismiss ID --yes keeps a worker that has open work', async () => {
      const made = await listedMake({ config: sampleConfigWithBoard() });
      made.deps.seed(BOARD_FILE, boardText([itemRecord('B-1', { status: 'doing', lane: 'alpha' })]));
      const result = await runOn(made, ['alpha', '--yes']);
      expect(result.code, result.err).toBe(1);
      expect(await isFreed(made)).toBe(false);
    });

    it('the dry run lists ignored files', async () => {
      const made = await listedMake({ git: { ignoredFiles: { [alpha]: ['cache/a.log'] } } });
      const result = await runOn(made, ['alpha']);
      expect(result.code, result.err).toBe(0);
      expect(result.out).toContain('The removal deletes 1 ignored file: cache/a.log.');
      await expectNothingChanged(made, ['alpha']);
    });

    it('dismiss --idle lists the ignored count', async () => {
      const made = await listedMake({ config: sampleConfigWithBoard(), git: { ignoredFiles: { [alpha]: ['cache/a.log'] } } });
      made.deps.seed(BOARD_FILE, boardText([itemRecord('B-1', { status: 'done', lane: 'alpha' })]));
      const result = await runOn(made, ['--idle', '--json']);
      expect(result.code, result.err).toBe(0);
      const json = JSON.parse(result.out) as { readonly workers: readonly unknown[] };
      expect(json.workers).toEqual([expect.objectContaining({ id: 'alpha', pushed: true, ignoredCount: 1 })]);
      await expectNothingChanged(made, ['alpha']);
    });
  });

  const freeWords = (mode: string): readonly string[] => {
    if (mode === '--idle') return [mode];
    return mode === 'dry run' ? ['alpha'] : ['alpha', mode];
  };
  const freeModeSetup = (mode: string): Setup => ({
    config: sampleConfigWithBoard(),
    ...(mode === '--idle' ? { terminal: { answer: 'alpha' } } : {}),
  });

  describe('the files that a free deletes', () => {
    it.each(['--yes', '--idle'])('lists the ignored files that a free deletes with %s', async (mode) => {
      const made = await listedMake({
        ...freeModeSetup(mode), git: { ignoredFiles: { [alpha]: ['cache/a.log'] } },
      });
      seedClosedItem(made);
      const result = await runOn(made, freeWords(mode));
      expect(result.code, result.err).toBe(0);
      expect(result.out).toContain('The removal deleted 1 ignored file: cache/a.log.');
      expect(await isFreed(made)).toBe(true);
    });

    it.each(['dry run', '--yes', '--idle'])('stops on a fault of the ignored file list with %s', async (mode) => {
      const made = await listedMake({
        ...freeModeSetup(mode), git: { ignoredReadFails: { [alpha]: 'fatal: unable to read the index' } },
      });
      seedClosedItem(made);
      const result = await runOn(made, freeWords(mode));
      expect(result.code).toBe(1);
      expect(result.err).toContain('unable to read the index');
      await expectNothingChanged(made, ['alpha']);
    });

    it('dismiss ID --yes stops with exit 4 for a record whose work copy is outside the work copies folder, and nothing changes', async () => {
      const made = await listedMake();
      const file = workerPathsOf(HOME, 'alpha').recordFile;
      made.deps.seed(file, (made.deps.files.get(file) ?? '').replace(alpha, '/elsewhere/alpha'));
      const result = await runOn(made, ['alpha', '--yes']);
      expect(result.code, result.out).toBe(4);
      expect(made.git.commands()).toEqual([]);
      await expectNothingChanged(made, []);
    });
  });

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
    const made = await listedMake({ config: sampleConfigWithBoard(), piped: `alpha\n${'é'.repeat(100)}` });
    seedClosedItem(made);
    const result = await runOn(made, ['--idle']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('larger than 200 bytes');
    await expectNothingChanged(made, ['alpha']);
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
        atPrompt: ({ deps }) => deps.seed(record, (deps.files.get(record) ?? '').replace(alpha, nextCopy).replace('"web"', '"api"')),
      });
      made.deps.seed(`${nextCopy}/.git`, `gitdir: ${nextAdmin}\n`);
      made.deps.seed(`${nextAdmin}/gitdir`, `${nextCopy}/.git\n`);
      seedClosedItem(made);
      const result = await runOn(made, ['--idle']);
      expect(made.deps.written.join('')).toMatch(/\nalpha\s+web\s/);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain('the worker alpha is not in the list');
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

    it('dismiss --idle reads and checks each pick again after the answer: a worker that turns busy while the owner types is not freed', async () => {
      const made = await listedMake({
        config: sampleConfigWithBoard(),
        terminal: { answer: 'alpha' },
        atPrompt: (current) => current.turnBusy('alpha'),
      });
      seedClosedItem(made);
      const result = await runOn(made, ['--idle']);
      expect(result.code, result.out).toBe(1);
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
      id: 'alpha', project: null, folder: FOLDER, openItems: null, stuck: [], needsConsent: [], settingsFile: SETTINGS,
      settingsBackup: BACKUP, backupNamedBy: null, backupCopy: null, settingsState: 'as-before', givenBack: ['statusLine', 'idleCompaction'],
      stays: [], notGivenBack: null, inbox: [],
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
    expect(workerOf(output)).toMatchObject({ ended: true, givenBack: ['statusLine', 'idleCompaction'] });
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
    // The list of factories names each project clone of a node, so a folder in a clone is no reserved part of it.
    registerRoot(made.deps, HOME, sampleConfig().core.node.id, [cloneOf('web')]);
    const before = filesUnder(made, folder);
    await free(made);
    expect(filesUnder(made, folder)).toEqual(new Map([...before, [settingsOf(folder), OLD]]));
    expect(made.git.commands()).toEqual([]);
    expect(await recordState(made, 'alpha')).toBe('absent');
  });

  it.each([
    { name: 'is gone', links: undefined, target: {} },
    { name: 'became a link', links: { [FOLDER]: '/owner/moved' }, target: { '/owner/moved/keep.txt': 'keep\n', '/owner/moved/.claude/settings.local.json': launched() } },
  ])('ends an idle pane and removes the record when the folder $name, and writes nothing there', async ({ links, target }) => {
    const made = await folderNode({ settings: null, userFiles: target, ...(links === undefined ? {} : { links }) });
    const before = filesUnder(made, '/owner');
    const output = await free(made);
    expect(textOf(output)).toContain(`No value is given back, and factory writes nothing in ${SETTINGS}:`);
    expect(filesUnder(made, '/owner')).toEqual(before);
    expect(await recordState(made, 'alpha')).toBe('absent');
    expect(hasPane(made, 'alpha')).toBe(false);
  });

  it.each<{ readonly name: string; readonly setup: FolderSetup; readonly reason: string }>([
    { name: 'the settings file is empty', setup: { settings: '' }, reason: 'is not a JSON object' },
    { name: 'the settings file starts with a byte order mark', setup: { settings: `\uFEFF${launched()}` }, reason: 'is not a JSON object' },
    { name: 'the settings file is not JSON', setup: { settings: 'not JSON\n' }, reason: 'is not a JSON object' },
    { name: 'the settings file holds a list', setup: { settings: '[]\n' }, reason: 'is not a JSON object' },
    { name: 'the settings file is a link', setup: { settings: null, links: { [SETTINGS]: '/owner/other.json' } }, reason: 'is a link' },
    { name: 'the backup is gone', setup: { old: null }, reason: 'is gone' },
    { name: 'the backup is not JSON', setup: { old: 'not JSON\n' }, reason: 'is not a JSON object' },
    { name: 'the backup is a link', setup: { links: { [BACKUP]: '/owner/old.json' } }, reason: 'is a link' },
    {
      name: 'the folder is now a settings folder of Claude Code',
      setup: { env: { HOME: '/owner', CLAUDE_CONFIG_DIR: `${FOLDER}/.claude` }, alpha: { pane: false } },
      reason: 'settings folder of Claude Code',
    },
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

  it('ends nothing and changes nothing for a session that works', async () => {
    const made = await folderNode({ alpha: { event: 'UserPromptSubmit' } });
    const before = [...made.deps.files];
    const output = await free(made, { force: true });
    expect(output.failed).toBe(true);
    expect(textOf(output)).toContain('STUCK: the worker alpha is busy');
    expect([...made.deps.files]).toEqual(before);
    expect(made.events).toEqual([]);
    expect(hasPane(made, 'alpha')).toBe(true);
  });

  it.each([
    { name: 'an inbox file', path: `${workerPathsOf(HOME, 'alpha').inboxDir}/late.md`, late: 'late', reason: 'the list of inbox files changed' },
    { name: 'a notes file', path: workerPathsOf(HOME, 'alpha').notesFile, late: 'late', reason: 'the notes file changed' },
    { name: 'a session pointer', path: workerPathsOf(HOME, 'alpha').lastSessionFile, late: `${sessionOf(2)}\n`, reason: 'the session of the worker changed' },
    { name: 'an open item', path: BOARD_FILE, late: withOpen('B-2'), reason: 'the worker alpha has new open work: B-2' },
  ])('keeps the record, the settings file and $name that comes after the first check', async ({ path, late, reason }) => {
    const made = await folderNode({ config: sampleConfigWithBoard() });
    made.deps.seed(BOARD_FILE, closedBoard());
    const deps = changingDeps(made, (machine) => machine.deps.seed(path, late));
    const error = await errorOf({ ...made, deps }, { words: ['alpha'], yes: true, force: true }, BOARD_PORT);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(reason);
    expect(error.message).toContain('the worker alpha was not freed');
    expect(error.message).toContain('Done before this fault: ended the pane');
    expect(made.deps.files.get(path)).toBe(late);
    expect(made.deps.files.get(SETTINGS)).toBe(launched());
    expect(made.deps.files.get(BACKUP)).toBe(OLD);
    expect(await recordState(made, 'alpha')).toBe('valid');
  });

  /** The same node on a machine where `lstat` fails for `denied` and for each path below it, as for a folder with no permission. */
  const withUnreadable = (made: Made, denied: string): Made => {
    const { lstat } = made.deps.fs;
    const fs = {
      ...made.deps.fs,
      lstat: async (path: string) => (path === denied || path.startsWith(`${denied}/`) ? failure(`cannot read ${path}: EACCES`) : lstat(path)),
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

  it.each(UNREADABLE)('ends no live pane when $name cannot be read, because the hooks can be off', async ({ denied }) => {
    const made = await folderNode();
    const before = [...made.deps.files];
    const output = await free(withUnreadable(made, denied), { force: true });
    expect(output.failed).toBe(true);
    expect(textOf(output)).toContain('STUCK: cannot tell if the worker alpha waits at its prompt or works');
    expect([...made.deps.files]).toEqual(before);
    expect(made.events).toEqual([]);
    expect(hasPane(made, 'alpha')).toBe(true);
  });

  const WITH_ITEM = portOf({ alpha: busyWith('B-7') });

  it('needs a consent for an open item, and changes nothing without it', async () => {
    const made = await folderNode();
    const before = [...made.deps.files];
    const output = await free(made, {}, WITH_ITEM);
    expect(output.failed).toBe(true);
    expect(textOf(output)).toContain('STUCK: the worker alpha has open work: B-7.');
    expect(textOf(output)).toContain('To free it all the same, run "factory dismiss alpha --yes --force". Its folder stays.');
    expect([...made.deps.files]).toEqual(before);
    expect(made.events).toEqual([]);
  });

  it('asks one question for an open item, and frees the worker after a yes', async () => {
    const made = await folderNode({ terminal: { answer: 'y' } });
    const output = await free(made, {}, WITH_ITEM);
    expect(made.deps.prompts.join('\n')).toContain('Free the worker alpha all the same? Its folder stays. [y/N]');
    expect(textOf(output)).toContain('The item B-7 still names the worker alpha.');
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
      const made = await folderNode({ ...TWO, links: { [BACKUP]: '/owner/old.json' } });
      const output = await dismissOf(made, 'alpha');
      expect(textOf(output)).toContain('The worker gamma gets no copy of the backup: cannot read the backup');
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
    const atWrite = (made: Made, method: 'writeTextExclusive' | 'remove', match: (path: string) => boolean, act: () => CliResult<never> | undefined): Made => {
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
    const isTemporarySettings = (path: string): boolean => path.startsWith(`${SETTINGS}.tmp-`);

    it('keeps the record and the values when the settings write fails, and a second run finishes', async () => {
      const made = await folderNode();
      const failing = atWrite(made, 'writeTextExclusive', isTemporarySettings, () => failure('disk full'));
      const error = await errorOf(failing, { words: ['alpha'], yes: true });
      expect(error.message).toContain('disk full');
      expect(error.message).toContain('Done before this fault: ended the pane');
      expect(error.message).toContain('Left: give back the settings file, and delete the record of the worker alpha.');
      expect(error.hint).toBe('Run "factory dismiss alpha --yes" again.');
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect(await recordState(made, 'alpha')).toBe('valid');
      await free(made);
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
      expect(await recordState(made, 'alpha')).toBe('absent');
    });

    it('names the copy of the backup and the steps left in full sentences when the other record cannot change', async () => {
      const made = await folderNode({ others: [{ id: 'gamma', folder: FOLDER }] });
      const failing = atWrite(made, 'writeTextExclusive', (path) => path.startsWith(`${recordFileOf('gamma')}.tmp-`), () => failure('disk full'));
      const error = await errorOf(failing, { words: ['alpha'], yes: true });
      expect(error.message).toMatch(/^disk full\. A copy of the file is in \S+-claude-settings-worker-gamma\.json\. Done before this fault: /);
      expect(made.deps.files.get(SETTINGS)).toBe(launched());
      expect(backupNameOf(made, 'gamma')).toBeUndefined();
      expect(await recordState(made, 'alpha')).toBe('valid');
    });

    it('does not write over a change that comes just before the write', async () => {
      const made = await folderNode();
      const later = launched({ model: 'sonnet' });
      const racing = atWrite(made, 'writeTextExclusive', isTemporarySettings, () => {
        made.deps.seed(SETTINGS, later);
        return undefined;
      });
      const error = await errorOf(racing, { words: ['alpha'], yes: true });
      expect(error.message).toContain('the file changed');
      expect(made.deps.files.get(SETTINGS)).toBe(later);
      expect(await recordState(made, 'alpha')).toBe('valid');
    });

    it('finishes with a second run when the record removal fails after the give back', async () => {
      const made = await folderNode();
      const failing = atWrite(made, 'remove', (path) => path === workerPathsOf(HOME, 'alpha').dir, () => failure('cannot remove'));
      const error = await errorOf(failing, { words: ['alpha'], yes: true });
      expect(error.message).toContain('gave back your value of statusLine and idleCompaction');
      expect(error.message).toContain('Left: delete the record of the worker alpha.');
      const output = await free(made);
      expect(textOf(output)).toContain(`The settings file ${SETTINGS} is back as it was.`);
      expect(made.deps.files.get(SETTINGS)).toBe(OLD);
      expect(made.deps.files.has(BACKUP)).toBe(false);
      expect(await recordState(made, 'alpha')).toBe('absent');
    });
  });
});
