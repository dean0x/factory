import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { strictRequestOf } from '../../src/board/decide.js';
import { parseWaiting } from '../../src/board/files.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runRequest, type RequestOptions } from '../../src/commands/request.js';
import { ok } from '../../src/core/result.js';
import { guardSourceOf } from '../../src/guards/effective.js';
import { files as fileNames, guardIds } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { boardNode } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';

const USER_HOME = '/person';
const FOLDER = '/exports/guides';
const FILE = `${FOLDER}/plan.md`;
const PAGE = 'https://example.test/guide?tab=1#top';
const NOW = '2030-01-02T03:04:05.678Z';

type Entry = Record<string, unknown>;

const ENTRY: Entry = {
  id: 'D-1', title: 'Pick a plan', question: 'Which plan do we build?', options: [{ key: 'a', text: 'Plan A' }],
  opened_at: '2030-01-01T00:00:00.000Z', group: 'now', kind: 'decision',
};
const LINKED: Entry = { ...ENTRY, docs: ['docs/plan.md'] };
const waitingText = (...items: readonly Entry[]): string => `${JSON.stringify({ intro: '', groups: [], items }, null, 2)}\n`;

const BASE: RequestOptions = {
  home: HOME, words: [], title: undefined, question: undefined, kind: undefined, fields: [], whys: [], docs: [], options: [],
  recommend: undefined, decider: undefined, decision: undefined, relayed: false, later: false,
};

interface Setup {
  readonly folder?: string | null;
  readonly entry?: Entry;
  readonly off?: readonly string[];
}

const nodeWith = async ({ folder = FOLDER, entry = LINKED, off = [] }: Setup = {}): Promise<BoardRepo> => {
  const sample = sampleConfigWithBoard();
  const config = { ...sample, core: { ...sample.core, ...(folder === null ? {} : { doc_folders: { guides: folder } }) } };
  const made = await boardNode({
    waiting: waitingText(entry), config, env: { PATH: '/bin', HOME: USER_HOME, XDG_STATE_HOME: '/state' },
  });
  const values = Object.fromEntries(off.map((id) => [id, 'off' as const]));
  const repo = off.length === 0 ? made : { ...made, deps: { ...made.deps, guards: guardSourceOf({ home: HOME, values, state: null }) } };
  repo.deps.seed(join(HOME, 'docs/plan.md'), '# Plan\n');
  repo.deps.seed(FILE, '# Guide\n');
  return repo;
};

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};
const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

type Act = (repo: BoardRepo, text: string, deps?: FakeDeps) => Promise<CliResult<CommandOutput>>;

const add: Act = (repo, text, deps = repo.deps) =>
  runRequest(deps, { ...BASE, words: ['add'], title: 'New', question: 'Go?', options: ['a=Yes'], docs: [text] }, recipes);
const link: Act = (repo, text, deps = repo.deps) => runRequest(inPane(deps, '%0'), { ...BASE, words: ['doc', 'D-1', text] }, recipes);
const remove: Act = (repo, text, deps = repo.deps) =>
  runRequest(inPane(deps, '%0'), { ...BASE, words: ['doc', 'D-1', text], remove: true }, recipes);
const ACTS: readonly (readonly [string, Act, string])[] = [
  ['request add', add, 'factory request add --doc'], ['request doc', link, 'factory request doc ID'],
];

const entriesOf = (repo: BoardRepo): Entry[] => (JSON.parse(repo.textOf(fileNames.waiting) ?? '') as { items: Entry[] }).items;

/** Run a refused command: the exit code and the reason are exact, no machine path shows, and no file and no commit changed. */
const expectRefusal = async (repo: BoardRepo, act: () => Promise<CliResult<unknown>>, exit: number, reason: string): Promise<CliError> => {
  const before = new Map(repo.deps.files);
  const commits = repo.commits.length;
  const error = errorOf(await act());
  expect(error.message).toContain(reason);
  expect(exitCodeOf[error.kind]).toBe(exit);
  expect(error.message).not.toContain('/exports');
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toHaveLength(commits);
  return error;
};

describe('the new docs of a request', () => {
  it.each(ACTS)('%s stores a folder link and a web link as typed, and only the text output has the real file', async (name, act) => {
    const repo = await nodeWith();
    const output = valueOf(await act(repo, 'guides:plan.md'));
    const page = valueOf(await act(repo, PAGE));
    const lines = plainText(output).trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('File: /exports/guides/plan.md');
    expect(plainText(page).trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.stringify(output.json)).not.toContain('/exports');
    const docs = entriesOf(repo).flatMap((entry) => entry['docs']);
    expect(docs).toEqual(['docs/plan.md', 'guides:plan.md', PAGE]);
    expect(repo.textOf(fileNames.waiting)).not.toContain('/exports');
    expect(repo.commits.map(({ staged }) => staged)).toEqual([['waiting.json'], ['waiting.json']]);
    for (const { message } of repo.commits) expect(message).not.toMatch(/guides|example/);
    if (name === 'request doc') {
      expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', path: 'guides:plan.md', changed: true });
    }
  });

  it('gives a request with each form a hash that the strict read accepts, and an update keeps the docs', async () => {
    const repo = await nodeWith();
    for (const text of ['guides:plan.md', PAGE]) valueOf(await link(repo, text));
    valueOf(await runRequest(repo.deps, { ...BASE, words: ['update', 'D-1'], title: 'Pick one plan' }, recipes));
    const request = valueOf(strictRequestOf(valueOf(parseWaiting(repo.textOf(fileNames.waiting) ?? '')), 'D-1'));
    expect(request.docs).toEqual(['docs/plan.md', 'guides:plan.md', PAGE]);
    expect(request.canonical).toContain('"docs":["docs/plan.md","guides:plan.md","https://example.test/guide?tab=1#top"]');
  });

  it('makes no commit for a repeat of each form', async () => {
    const repo = await nodeWith({ entry: { ...ENTRY, docs: ['guides:plan.md', PAGE] } });
    const before = repo.textOf(fileNames.waiting);
    for (const text of ['guides:plan.md', PAGE]) expect(valueOf(await link(repo, text)).json).toMatchObject({ changed: false });
    expect(repo.textOf(fileNames.waiting)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it('shows a long web address with no cut', async () => {
    const page = `https://example.test/${'plan-'.repeat(50)}end`;
    const repo = await nodeWith();
    expect(plainText(valueOf(await link(repo, page))).trimEnd()).toBe(`Linked ${page} to D-1.`);
  });

  it('refuses the same web address twice in one add and does not repeat it', async () => {
    const repo = await nodeWith();
    const act = () => runRequest(repo.deps, { ...BASE, words: ['add'], title: 'New', question: 'Go?', options: ['a=Yes'], docs: [PAGE, PAGE] }, recipes);
    expect((await expectRefusal(repo, act, 2, 'a web address is used twice')).message).not.toContain('example');
  });

  const allOff = [guardIds.boardEdits, guardIds.secrets];

  it.each([[HOME], [`${HOME}/docs`], ['/'], [USER_HOME], ['/state/factory'], [`${USER_HOME}/.claude/docs`]])(
    'refuses the protected folder %s on add and link, also with the guards off', async (folder) => {
      for (const off of [[], allOff]) for (const [, act] of ACTS) {
        const repo = await nodeWith({ folder, off });
        repo.deps.seedDir(folder);
        const error = await expectRefusal(repo, () => act(repo, 'guides:plan.md'), 4, 'folder guides is in a protected place or contains one');
        expect(error.hint).toContain('Run "factory doctor" to check the folder.');
      }
    },
  );

  it.each(ACTS)('%s refuses a folder whose real path is a protected place', async (_name, act) => {
    const repo = await nodeWith();
    const { fs } = repo.deps;
    const deps = { ...repo.deps, fs: { ...fs, realpath: (path: string) => path === FOLDER ? Promise.resolve(ok(HOME)) : fs.realpath(path) } };
    await expectRefusal(repo, () => act(repo, 'guides:plan.md', deps), 4, 'is in a protected place or contains one');
  });

  it.each(ACTS)('%s refuses a link below the folder and names itself in the remedy', async (_name, act, again) => {
    const repo = await nodeWith();
    const { fs } = repo.deps;
    const deps = { ...repo.deps, fs: { ...fs, lstat: (path: string) => path === FILE ? Promise.resolve(ok('link' as const)) : fs.lstat(path) } };
    const error = await expectRefusal(repo, () => act(repo, 'guides:plan.md', deps), 4, 'is a link');
    expect(error.hint).toContain(`Then run "${again} NAME:PATH".`);
  });

  it.each(ACTS)('%s refuses each bad link text and place', async (_name, act, again) => {
    for (const off of [[], allOff]) {
      const repo = await nodeWith({ off });
      for (const path of ['.private/plan.md', '../plan.md', 'docs/FACTORY.local.yaml']) {
        const error = await expectRefusal(repo, () => act(repo, `guides:${path}`), 4, 'the doc folder path has a refused part');
        expect(error.hint).toContain(`Then run "${again} NAME:PATH".`);
      }
      await expectRefusal(repo, () => act(repo, 'docs/.private/plan.md'), 4, 'starts with a dot');
      await expectRefusal(repo, () => act(repo, 'other:plan.md'), 2, 'folder other is not set here');
      await expectRefusal(repo, () => act(repo, 'guides:none.md'), 2, 'is not a file of doc folder guides');
      for (const [page, reason] of [
        ['http://example.test/x', 'must start with https://'], ['https://me@example.test/x', 'must not include a user name'],
        ['https:/old/plan.md', 'must start with https://'],
      ] as const) {
        expect((await expectRefusal(repo, () => act(repo, page), 2, reason)).message).not.toContain('example');
      }
    }
    const missing = await nodeWith({ folder: '/exports/none' });
    await expectRefusal(missing, () => act(missing, 'guides:plan.md'), 4, 'folder guides is missing');
  });

  it.each(ACTS)('%s refuses a token in a factory file, in a folder file and in an address, and takes them with the token guard off', async (_name, act, again) => {
    const page = `https://example.test/${FAKE_GITHUB_TOKEN}`;
    const cases = [
      ['docs/plan.md', 'token', 'Remove the token from the doc file.'], ['guides:plan.md', 'token', 'Remove the token from the doc file.'],
      [page, 'the web address looks like a token', `Then run "${again} TEXT" again.`],
    ] as const;
    for (const [text, reason, remedy] of cases) {
      const seeded = async (off: readonly string[]): Promise<BoardRepo> => {
        const repo = await nodeWith({ entry: ENTRY, off });
        for (const path of [join(HOME, 'docs/plan.md'), FILE]) repo.deps.seed(path, `Key ${FAKE_GITHUB_TOKEN}\n`);
        return repo;
      };
      const on = await seeded([]);
      const error = await expectRefusal(on, () => act(on, text), 4, reason);
      expect(`${error.message} ${error.hint ?? ''}`).not.toContain(FAKE_GITHUB_TOKEN);
      expect(error.hint).toContain(remedy);
      expect(error.hint).not.toContain('factory item');
      const off = await seeded([guardIds.secrets]);
      expect(valueOf(await act(off, text))).toBeDefined();
      expect(off.commits).toHaveLength(1);
    }
  });

  it.each(ACTS)('%s refuses a factory file name of the folder form, set or not', async (_name, act, again) => {
    for (const [folder, reason] of [[null, 'the factory file name has the form of a doc folder link'], [FOLDER, 'the doc entry is not clear']] as const) {
      const repo = await nodeWith({ folder });
      repo.deps.seed(join(HOME, 'guides:plan.md'), '# Old\n');
      const error = await expectRefusal(repo, () => act(repo, 'guides:plan.md'), 2, reason);
      expect(error.hint).toBe(`Rename the factory file. Then run "${again} PATH" with the new path.`);
    }
  });
});

describe('a stored doc of version 0.7.0', () => {
  /** Version 0.7.0 read each of these texts as a file name of the factory folder. */
  const OLD = {
    id: 'D-1', title: 'Pick a plan', question: 'Which plan do we build?', options: [{ key: 'a', text: 'Plan A' }],
    docs: ['guide:plan.md', 'guide:.private/x.md', 'https:/old/plan.md', 'docs/plan.md'],
  };

  it('keeps its form, its canonical text and its hash, with a config or without one', () => {
    const request = valueOf(strictRequestOf(valueOf(parseWaiting(waitingText(OLD))), 'D-1'));
    expect(request.docs).toEqual(OLD.docs);
    expect(request.canonical).toBe(
      '{"request":{"docs":["guide:plan.md","guide:.private/x.md","https:/old/plan.md","docs/plan.md"],"id":"D-1","options":[{"key":"a","text":"Plan A"}],"question":"Which plan do we build?","title":"Pick a plan"},"tag":"factory.decision-request","version":1}',
    );
    expect(request.hash).toBe('6870b34a6233cf083d0b7e051ff2a6b274951255860bf5e1d669d6ce34ece251');
  });

  it('stays next to a new link and after an update of the title', async () => {
    const repo = await nodeWith({ entry: OLD });
    valueOf(await link(repo, PAGE));
    valueOf(await runRequest(repo.deps, { ...BASE, words: ['update', 'D-1'], title: 'New' }, recipes));
    expect(entriesOf(repo)[0]?.['docs']).toEqual([...OLD.docs, PAGE]);
  });

  it('goes away with a remove of its exact text', async () => {
    const repo = await nodeWith({ entry: OLD });
    for (const text of OLD.docs) valueOf(await remove(repo, text));
    expect(entriesOf(repo)[0]).not.toHaveProperty('docs');
    expect(repo.commits).toHaveLength(4);
  });
});

describe('request doc --remove', () => {
  it('removes the exact text, sets the change time, makes one commit and does not print the text', async () => {
    const repo = await nodeWith({ entry: { ...ENTRY, docs: ['docs/plan.md', 'docs/plan.md ', PAGE] } });
    const output = valueOf(await remove(repo, 'docs/plan.md'));
    expect(entriesOf(repo)).toEqual([{ ...ENTRY, docs: ['docs/plan.md ', PAGE], changed_at: NOW }]);
    expect(repo.commits).toEqual([{ message: 'chore: remove a doc from request D-1', staged: ['waiting.json'] }]);
    expect(plainText(output)).toBe('Removed a doc from D-1.\n');
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', remove: true, changed: true });
  });

  it('runs from the command line, and deletes the key with the last doc', async () => {
    const repo = await nodeWith();
    const sink = captureSink();
    expect(await runCli(['request', 'doc', 'D-1', 'docs/plan.md', '--remove', '--home', HOME], inPane(repo.deps, '%0'), sink), sink.errors.join('')).toBe(0);
    expect(entriesOf(repo)).toEqual([{ ...ENTRY, changed_at: NOW }]);
  });

  it('changes nothing for a text that is not there', async () => {
    const repo = await nodeWith();
    const before = repo.textOf(fileNames.waiting);
    for (const text of ['docs/Plan.md', 'docs/plan.md ', '']) {
      const output = valueOf(await remove(repo, text));
      expect(plainText(output)).toBe('No change.\n');
      expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', remove: true, changed: false });
    }
    expect(repo.textOf(fileNames.waiting)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it('needs no file and no folder, and looks at none', async () => {
    const texts = ['docs/gone.md', 'other:gone.md', '../bad.md', `https://example.test/${FAKE_GITHUB_TOKEN}`];
    const repo = await nodeWith({ entry: { ...ENTRY, docs: texts } });
    const touched: string[] = [];
    const deps = withFsWatch(repo.deps, (_method, path) => touched.push(path));
    for (const text of texts) {
      const output = valueOf(await remove(repo, text, deps));
      expect(plainText(output) + JSON.stringify(output.json)).not.toContain(text);
    }
    expect(entriesOf(repo)[0]).not.toHaveProperty('docs');
    expect(touched.filter((path) => path.includes('gone') || path.includes('bad.md') || path.startsWith('/exports'))).toEqual([]);
  });

  it.each([11, 12])('works on a stored list of %i docs, also with another part and the size over the limit', async (count) => {
    const docs = Array.from({ length: count }, (_, at) => `docs/d${at}.md`);
    const entry = { ...ENTRY, title: 't'.repeat(101), extra: 'x'.repeat(50_000), docs };
    const repo = await nodeWith({ entry });
    valueOf(await remove(repo, 'docs/d0.md'));
    expect(entriesOf(repo)).toEqual([{ ...entry, docs: docs.slice(1), changed_at: NOW }]);
  });

  it('stops for a list that is not text and keeps it', async () => {
    const repo = await nodeWith({ entry: { ...ENTRY, docs: ['docs/plan.md', 7] } });
    await expectRefusal(repo, () => remove(repo, 'docs/plan.md'), 1, 'the "docs" of D-1 is not a list of text');
  });

  it('keeps the caller rule of the doc link', async () => {
    const repo = await nodeWith();
    const act = () => runRequest(repo.deps, { ...BASE, words: ['doc', 'D-1', 'docs/plan.md'], remove: true }, recipes);
    const error = await expectRefusal(repo, act, 2, '');
    expect(error.hint).toContain('factory request doc D-1 TEXT --remove');
  });

  it('is no flag of another action', async () => {
    const repo = await nodeWith();
    const act = () => runRequest(repo.deps, { ...BASE, words: ['update', 'D-1'], title: 'New', remove: true }, recipes);
    await expectRefusal(repo, act, 2, 'the flag --remove is not for factory request update');
  });
});

describe('a full doc list', () => {
  it('names the remove in the remedy, and takes a new doc after it', async () => {
    const docs = Array.from({ length: 10 }, (_, at) => `docs/d${at}.md`);
    const repo = await nodeWith({ entry: { ...ENTRY, docs } });
    const error = await expectRefusal(repo, () => link(repo, PAGE), 2, 'holds 10 docs already');
    expect(error.hint).toBe('Run "factory request doc D-1 TEXT --remove" with the exact stored text to remove one doc.');
    valueOf(await remove(repo, 'docs/d9.md'));
    valueOf(await link(repo, PAGE));
    expect(entriesOf(repo)[0]?.['docs']).toEqual([...docs.slice(0, 9), PAGE]);
  });

  it('takes a doc at the longest text of each form, and refuses one character more', async () => {
    const path = `${'my-notes/'.repeat(21)}my-note1.md`;
    const repo = await nodeWith({ entry: ENTRY });
    repo.deps.seed(`${FOLDER}/${path}`, '# Long\n');
    valueOf(await link(repo, `guides:${path}`));
    const page = `https://example.test/${'a-'.repeat(200)}`.slice(0, 300);
    valueOf(await link(repo, page));
    valueOf(await link(repo, 'docs/plan.md'));
    expect(entriesOf(repo)[0]?.['docs']).toEqual([`guides:${path}`, page, 'docs/plan.md']);
    await expectRefusal(repo, () => link(repo, `guides:${path}x`), 2, 'at most 200 characters');
    await expectRefusal(repo, () => link(repo, `${page}a`), 2, 'more than 300 characters');
  });
});
