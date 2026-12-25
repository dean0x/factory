import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LocalBoard } from '../../src/board/contract.js';
import { strictRequestOf } from '../../src/board/decide.js';
import { parseWaiting } from '../../src/board/files.js';
import { createLocalBoard } from '../../src/board/local.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runRequest, type RequestOptions } from '../../src/commands/request.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { guardSourceOf } from '../../src/guards/effective.js';
import { files as fileNames, guardIds, stateLock } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { softwareBoard } from '../../src/recipes/software/board.js';
import { softwareQueueKey } from '../../src/recipes/software/words.js';
import { boardNode, boardText, itemRecord, type BoardNodeOptions } from '../helpers/board-node.js';
import { LAYOUT, type BoardRepo } from '../helpers/board-repo.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleBoard, sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';

const NOW = '2030-01-02T03:04:05.678Z';
const OPENED = '2030-01-01T00:00:00.000Z';
const STORE_PATH = '/state/factory/owner-decisions.json';
const LOCK_FILE = join(LAYOUT.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
const DOC = 'docs/plan.md';
const NEW_DOC = 'docs/new.md';
const OLD_DOC = 'docs/old.md';

type Entry = Record<string, unknown>;

const ENTRY: Entry = {
  id: 'D-1',
  title: 'Pick a plan',
  question: 'Which plan do we build?',
  options: [{ key: 'a', text: 'Plan A', rec: true, why: 'It is short' }, { key: 'b', text: 'Plan B' }],
  opened_at: OPENED,
  group: 'now',
  kind: 'decision',
  fields: [{ label: 'Scope', text: 'Web' }],
  docs: [DOC],
};

/** A second request that no test changes. A hand edit gave it an unknown key and left parts out. */
const DECOY: Entry = { id: 'D-2', title: ' Other ', extra: { keep: [1, 'two'] } };

/** The extra line at the end shows a rewrite with equal content. */
const waitingText = (...items: readonly Entry[]): string => `${JSON.stringify({ intro: 'Keep', groups: [{ name: 'Keep' }], items }, null, 2)}\n\n`;

const BASE: RequestOptions = {
  home: HOME, words: ['update', 'D-1'], title: undefined, question: undefined, kind: undefined, fields: [], whys: [], docs: [], options: [],
  recommend: undefined, decider: undefined, decision: undefined, relayed: false, later: false,
};

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

const nodeWith = async (entry: Entry = ENTRY, options: BoardNodeOptions = {}): Promise<BoardRepo> => {
  const repo = await boardNode({ waiting: waitingText(entry, DECOY), ...options });
  for (const path of [DOC, NEW_DOC, OLD_DOC]) repo.deps.seed(join(HOME, path), '# Text\n');
  return repo;
};

const update = (repo: BoardRepo, change: Partial<RequestOptions>, deps: FakeDeps = repo.deps): Promise<CliResult<CommandOutput>> =>
  runRequest(deps, { ...BASE, ...change }, recipes);

const linkDoc = (repo: BoardRepo, path = NEW_DOC, deps: FakeDeps = repo.deps): Promise<CliResult<CommandOutput>> =>
  runRequest(inPane(deps, '%0'), { ...BASE, words: ['doc', 'D-1', path] }, recipes);

const removeDoc = (repo: BoardRepo, text = DOC, deps: FakeDeps = repo.deps): Promise<CliResult<CommandOutput>> =>
  runRequest(inPane(deps, '%0'), { ...BASE, words: ['doc', 'D-1', text], remove: true }, recipes);

const relay = (repo: BoardRepo, since?: string): Promise<CliResult<CommandOutput>> =>
  runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['close', 'D-1'], relayed: true, decision: 'a', since }, recipes);

const entriesOf = (repo: BoardRepo): Entry[] => (JSON.parse(repo.textOf(fileNames.waiting) ?? '') as { items: Entry[] }).items;
const entryOf = (repo: BoardRepo): Entry => entriesOf(repo)[0] ?? {};

/** Run a refused command: the exit code and the reason are exact, and no file and no commit changed. */
const expectRefusal = async (repo: BoardRepo, act: () => Promise<CliResult<unknown>>, exit: number, reason: string): Promise<CliError> => {
  const before = new Map(repo.deps.files);
  const commits = repo.commits.length;
  const error = errorOf(await act());
  expect(error.message).toContain(reason);
  expect(exitCodeOf[error.kind]).toBe(exit);
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toHaveLength(commits);
  return error;
};

const storeText = (id = 'D-1'): string =>
  `${JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, id, option: 'a', hash: 'a'.repeat(64), at: NOW }] }, null, 2)}\n`;

describe('request update: the parts', () => {
  const CHANGES: readonly (readonly [string, Partial<RequestOptions>, Entry])[] = [
    ['--title', { title: ' Pick one plan ' }, { title: 'Pick one plan' }],
    ['--question', { question: 'Which one?' }, { question: 'Which one?' }],
    ['--kind', { kind: 'command' }, { kind: 'command' }],
    ['--later', { later: true }, { group: 'later' }],
    ['--option', { options: ['c=Plan C'] }, { options: [{ key: 'c', text: 'Plan C' }] }],
    ['--option with --recommend and --why', { options: ['a=Plan A', 'c=Plan C'], recommend: 'c', whys: ['c=It fits'] },
      { options: [{ key: 'a', text: 'Plan A' }, { key: 'c', text: 'Plan C', rec: true, why: 'It fits' }] }],
    ['--field', { fields: ['Cost=Small', 'Risk=Low=now'] }, { fields: [{ label: 'Cost', text: 'Small' }, { label: 'Risk', text: 'Low=now' }] }],
  ];

  it.each(CHANGES)('changes only the part of %s, keeps the number and makes one commit', async (_flag, change, expected) => {
    const repo = await nodeWith();
    const output = valueOf(await update(repo, change));
    const items = entriesOf(repo);
    expect(items).toEqual([{ ...ENTRY, ...expected, changed_at: NOW }, DECOY]);
    expect(Object.keys(items[0] ?? {})).toEqual(['id', 'title', 'question', 'options', 'opened_at', 'group', 'kind', 'fields', 'docs', 'changed_at']);
    expect(repo.commits).toEqual([{ message: 'chore: change request D-1', staged: ['waiting.json'] }]);
    const title = change.title === undefined ? 'Pick a plan' : 'Pick one plan';
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'update', id: 'D-1', title, changedAt: NOW, changed: true });
    expect(Object.keys(output.json)).toEqual(['schema', 'action', 'id', 'title', 'changedAt', 'changed']);
    expect(plainText(output)).toBe(`Updated D-1: ${title}\n`);
  });

  it('passes each flag from the command line and changes all parts in one commit, with no caller rule', async () => {
    const repo = await nodeWith({ ...ENTRY, group: 'later' });
    const sink = captureSink();
    const code = await runCli([
      'request', 'update', 'D-1', '--title', 'New', '--question', 'Go?', '--kind', 'information', '--now', '--option', 'x=Yes', '--option', 'y=No',
      '--recommend', 'y', '--why', 'x=Fast', '--field', 'Cost=Small', '--home', HOME,
    ], repo.deps, sink);
    expect(sink.errors.join('')).toBe('');
    expect(code).toBe(0);
    expect(entryOf(repo)).toEqual({
      ...ENTRY, title: 'New', question: 'Go?', kind: 'information', group: 'now',
      options: [{ key: 'x', text: 'Yes', why: 'Fast' }, { key: 'y', text: 'No', rec: true }], fields: [{ label: 'Cost', text: 'Small' }], changed_at: NOW,
    });
    expect(repo.commits).toHaveLength(1);
  });

  it('adds a list to a request that has none', async () => {
    const { fields: _fields, ...plain } = ENTRY;
    const repo = await nodeWith(plain);
    valueOf(await update(repo, { fields: ['Cost=Small'] }));
    expect(entryOf(repo)).toEqual({ ...plain, fields: [{ label: 'Cost', text: 'Small' }], changed_at: NOW });
  });

  it.each<[string, Partial<RequestOptions>]>([
    ['the title', { title: 'Pick a plan' }],
    ['all parts', {
      title: 'Pick a plan', question: 'Which plan do we build?', kind: 'decision', now: true, options: ['a=Plan A', 'b=Plan B'], recommend: 'a',
      whys: ['a=It is short'], fields: ['Scope=Web'],
    }],
  ])('makes no commit and keeps the bytes when %s has the stored values', async (_name, change) => {
    const repo = await nodeWith();
    const before = repo.textOf(fileNames.waiting);
    const output = valueOf(await update(repo, change));
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'update', id: 'D-1', title: 'Pick a plan', changedAt: null, changed: false });
    expect(plainText(output)).toBe('No change to D-1: Pick a plan\n');
    expect(repo.textOf(fileNames.waiting)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it('gives the stored change time when nothing changes', async () => {
    const repo = await nodeWith({ ...ENTRY, changed_at: '2030-01-01T10:00:00.000Z' });
    expect(valueOf(await update(repo, { title: 'Pick a plan' })).json).toMatchObject({ changedAt: '2030-01-01T10:00:00.000Z', changed: false });
    expect(repo.commits).toEqual([]);
  });

  it.each<[string, Partial<RequestOptions>, string]>([
    ['no flag', {}, 'update needs one or more of --title, --question, --kind, --now, --later, --option, --field'],
    ['no id', { words: ['update'], title: 'New' }, 'update takes one argument'],
    ['two ids', { words: ['update', 'D-1', 'D-2'], title: 'New' }, 'update takes one argument'],
    ['a bad id', { words: ['update', 'B-1'], title: 'New' }, 'B-1'],
    ['an unknown id', { words: ['update', 'D-9'], title: 'New' }, 'waiting.json has no request "D-9"'],
    ['both groups', { now: true, later: true }, '--now and --later do not go together'],
    ['a recommended key with no option', { title: 'New', recommend: 'a' }, '--recommend names "a", and no --option has that key'],
    ['a reason with no option', { title: 'New', whys: ['a=Fast'] }, '--why names "a", and no --option has that key'],
    ['the doc flag', { docs: [DOC] }, '--doc is not for'],
    ['the item flag', { title: 'New', item: 'B-1' }, '--item is not for'],
    ['the since flag', { title: 'New', since: OPENED }, '--since is not for'],
    ['the decision flag', { title: 'New', decision: 'a' }, '--decision is not for'],
    ['an empty title', { title: '' }, 'the title is empty'],
    ['a title over the limit', { title: 'x'.repeat(101) }, 'the title is longer than 100 characters'],
    ['a question over the limit', { question: 'x'.repeat(501) }, 'the question is longer than 500 characters'],
    ['a question with a line break', { question: 'One\ntwo' }, 'the question is not one line'],
    ['an unknown kind', { kind: 'other' }, 'unknown request kind "other"'],
    ['ten options', { options: Array.from({ length: 10 }, (_, at) => `k${at}=Plan`) }, 'needs 1 to 9 options'],
    ['an option key twice', { options: ['a=One', 'a=Two'] }, 'the option key "a" is used twice'],
    ['an option text over the limit', { options: [`a=${'x'.repeat(501)}`] }, 'the text of option a is longer than 500 characters'],
    ['a reason over the limit', { options: ['a=One'], whys: [`a=${'x'.repeat(501)}`] }, 'the why of option a is longer than 500 characters'],
    ['thirteen fields', { fields: Array.from({ length: 13 }, (_, at) => `Field ${at}=Text`) }, 'at most 12 fields'],
    ['a field label twice', { fields: ['Cost=Small', 'Cost=Large'] }, 'the field label "Cost" is used twice'],
    ['a field text over the limit', { fields: [`Cost=${'x'.repeat(501)}`] }, 'the field text is longer than 500 characters'],
  ])('refuses %s with exit 2 and changes nothing', async (_name, change, reason) => {
    const repo = await nodeWith();
    await expectRefusal(repo, () => update(repo, change), 2, reason);
  });

  it.each<[string, readonly string[]]>([
    ['add', ['add']], ['list', ['list']], ['close', ['close', 'D-1']], ['log', ['log']], ['doc', ['doc', 'D-1', NEW_DOC]],
  ])('refuses --now for request %s', async (name, words) => {
    const repo = await nodeWith();
    await expectRefusal(repo, () => update(repo, { words, now: true }), 2, `the flag --now is not for factory request ${name}`);
  });

  it('refuses another kind for an information request with no option, and takes the kind with an option', async () => {
    const repo = await nodeWith({ ...ENTRY, kind: 'information', options: [] });
    const error = await expectRefusal(repo, () => update(repo, { kind: 'decision' }), 2, 'a decision needs 1 to 9 options');
    expect(error.hint).toBe('Run "factory request update D-1 --kind decision --option KEY=TEXT" to give the options too.');
    valueOf(await update(repo, { title: 'Read this' }));
    expect(entryOf(repo)).toMatchObject({ title: 'Read this', kind: 'information', options: [] });
    valueOf(await update(repo, { kind: 'decision', options: ['a=Yes'] }));
    expect(entryOf(repo)).toMatchObject({ kind: 'decision', options: [{ key: 'a', text: 'Yes' }] });
  });
});

describe('request update: a stored part with a fault', () => {
  const options = (part: 'text' | 'why') => [{ key: 'a', text: 'Yes', [part]: 'x'.repeat(501) }];
  const FAULTS: readonly (readonly [string, Entry, string, Partial<RequestOptions> | null])[] = [
    ['title', { title: 'x'.repeat(101) }, 'D-1: the title is longer than 100 characters', { title: 'Short' }],
    ['question', { question: 'x'.repeat(501) }, 'D-1: the question is longer than 500 characters', { question: 'Short?' }],
    ['option text', { options: options('text') }, 'D-1: the text of option a is longer than 500 characters', { options: ['a=Yes'] }],
    ['reason', { options: options('why') }, 'D-1: the why of option a is longer than 500 characters', { options: ['a=Yes'] }],
    ['field text', { fields: [{ label: 'Scope', text: 'x'.repeat(501) }] }, 'D-1: the field text is longer than 500 characters', { fields: ['Scope=Web'] }],
    ['field count', { fields: Array.from({ length: 13 }, (_, at) => ({ label: `Field ${at}`, text: 'Text' })) }, 'D-1: a request holds at most 12 fields', { fields: ['Scope=Web'] }],
    ['group', { group: 'soon' }, 'D-1: the "group" has a wrong form', { later: true }],
    ['options form', { options: 'none' }, 'D-1: the "options" has a wrong form', { options: ['a=Yes'] }],
    ['doc count', { docs: Array.from({ length: 11 }, (_, at) => `docs/${at}.md`) }, 'D-1: a request holds at most 10 docs', null],
  ];

  it.each(FAULTS)('names a faulty %s that was not given with exit 1, and a new value repairs it', async (part, fault, reason, repair) => {
    const repo = await nodeWith({ ...ENTRY, ...fault });
    const other: Partial<RequestOptions> = part === 'title' ? { question: 'Go?' } : { title: 'New' };
    await expectRefusal(repo, () => update(repo, other), 1, `waiting.json: ${reason}`);
    if (repair === null) return;
    valueOf(await update(repo, repair));
    expect(entryOf(repo)['changed_at']).toBe(NOW);
    expect(repo.commits).toHaveLength(1);
  });
});

describe('request update and request doc: the owner store', () => {
  const ACTS = [['update', (repo: BoardRepo, deps?: FakeDeps) => update(repo, { title: 'New' }, deps)], ['doc', (repo: BoardRepo, deps?: FakeDeps) => linkDoc(repo, NEW_DOC, deps)],
    ['doc --remove', (repo: BoardRepo, deps?: FakeDeps) => removeDoc(repo, DOC, deps)]] as const;

  it.each(ACTS)('refuses %s with exit 2 for a request that has an owner record', async (_name, act) => {
    const repo = await nodeWith();
    repo.deps.seed(STORE_PATH, storeText());
    await expectRefusal(repo, () => act(repo), 2, 'request "D-1" was answered by the owner, so it cannot change');
  });

  it.each(ACTS)('takes %s when only another request has an owner record', async (_name, act) => {
    const repo = await nodeWith();
    repo.deps.seed(STORE_PATH, storeText('D-2'));
    valueOf(await act(repo));
    expect(repo.commits).toHaveLength(1);
  });

  it.each(ACTS)('stops %s with exit 1 when the owner store can not be read', async (_name, act) => {
    const repo = await nodeWith();
    repo.deps.seed(STORE_PATH, 'not json');
    await expectRefusal(repo, () => act(repo), 1, 'owner-decisions.json');
  });

  // The command needs a state folder to find the node, so this case calls the connector.
  it.each<[string, (board: LocalBoard) => Promise<CliResult<unknown>>]>([
    ['update', (board) => board.updateRequest('D-1', { title: 'New' })],
    ['doc', (board) => board.linkRequestDoc({ id: 'D-1', path: NEW_DOC })],
    ['doc remove', (board) => board.linkRequestDoc({ id: 'D-1', path: DOC, remove: true })],
  ])('stops %s with exit 1 when the owner store has no place', async (_name, act) => {
    const repo = await nodeWith();
    const board = createLocalBoard({ ...repo.deps, env: { PATH: '/bin' } }, LAYOUT, {
      queueKey: softwareQueueKey, recipe: softwareBoard, config: sampleBoard(), command: 'request', tracker: 'local', node: 'demo',
    });
    await expectRefusal(repo, () => act(board), 1, 'there is no place for the owner store: no variable names a state folder');
  });

  it.each(ACTS)('stops %s when the owner record arrives before the lock', async (_name, act) => {
    const repo = await nodeWith();
    let arrived = false;
    const deps = withFsWatch(repo.deps, (_method, path) => {
      if (path !== LOCK_FILE || arrived) return;
      arrived = true;
      repo.deps.seed(STORE_PATH, storeText());
    });
    const before = repo.textOf(fileNames.waiting);
    const error = errorOf(await act(repo, deps));
    expect(arrived).toBe(true);
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('was answered by the owner');
    expect(repo.textOf(fileNames.waiting)).toBe(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request update: the reserved form of a worker request', () => {
  it.each<[string, Entry]>([
    ['title', { title: 'free  the worker w-1' }],
    ['field label', { fields: [{ label: 'worker to  free', text: 'w-1' }] }],
  ])('refuses each change of a request with the reserved %s', async (_name, form) => {
    const repo = await nodeWith({ ...ENTRY, ...form });
    for (const change of [{ title: 'New' }, { fields: ['Scope=Web'] }, { later: true }]) {
      await expectRefusal(repo, () => update(repo, change), 2, 'request D-1 is a worker free request, so it does not change');
    }
  });

  it.each<[string, Partial<RequestOptions>]>([
    ['title', { title: 'Free the worker w-1' }],
    ['field label', { fields: ['Scope=Web', 'Worker to free=w-1'] }],
  ])('refuses a new %s that is reserved', async (_name, change) => {
    const repo = await nodeWith();
    await expectRefusal(repo, () => update(repo, change), 2, 'the title or field label is reserved for a worker free request');
  });
});

describe('request update: a linked approval request', () => {
  const HEAD = '1'.repeat(40);
  // The order differs from the order of request add, so a rebuilt list fails.
  const LINK = [
    { label: 'link head', text: HEAD }, { label: 'link reference', text: '12' }, { label: 'link item', text: 'B-1' }, { label: 'link point', text: 'merge' },
  ];
  const LINKED: Entry = {
    ...ENTRY, options: [{ key: 'approve', text: 'Yes' }, { key: 'stop', text: 'No' }], fields: [LINK[0], { label: 'Scope', text: 'Web' }, ...LINK.slice(1)],
  };
  const linkedNode = (): Promise<BoardRepo> => nodeWith(LINKED, { board: boardText([itemRecord('B-1')]) });

  it.each<[string, Partial<RequestOptions>]>([
    ['options', { options: ['approve=Yes', 'stop=Never'] }],
    ['kind', { kind: 'command' }],
  ])('refuses a new value for the %s', async (_name, change) => {
    const repo = await linkedNode();
    await expectRefusal(repo, () => update(repo, change), 2, 'request D-1 is linked to an approval, so its options and its request kind do not change');
  });

  it.each(['link head', 'Link Item'])('refuses the link label %s as a field', async (label) => {
    const repo = await linkedNode();
    await expectRefusal(repo, () => update(repo, { fields: [`${label}=B-2`] }), 2, 'is reserved for a request link');
  });

  it('keeps the link fields, their order and their values when the free fields change', async () => {
    const repo = await linkedNode();
    valueOf(await update(repo, { fields: ['Cost=Small', 'Risk=Low'] }));
    expect(entryOf(repo)).toEqual({ ...LINKED, fields: [...LINK, { label: 'Cost', text: 'Small' }, { label: 'Risk', text: 'Low' }], changed_at: NOW });
  });

  it('keeps the whole field list when another part changes, and the relay still copies the link', async () => {
    const repo = await linkedNode();
    valueOf(await update(repo, { title: 'New', question: 'Go?', later: true }));
    expect(entryOf(repo)).toEqual({ ...LINKED, title: 'New', question: 'Go?', group: 'later', changed_at: NOW });
    valueOf(await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['close', 'D-1'], relayed: true, decision: 'approve', since: NOW }, recipes));
    const log = JSON.parse(repo.textOf(fileNames.decisionLog) ?? '') as { rows: Entry[] };
    expect(log.rows[0]).toMatchObject({ point: 'merge', board_item: 'B-1', ref: '12', head: HEAD });
  });

  it('counts the link fields with the new free fields', async () => {
    const repo = await linkedNode();
    const fields = Array.from({ length: 9 }, (_, at) => `Field ${at}=Text`);
    await expectRefusal(repo, () => update(repo, { fields }), 2, 'a request holds at most 12 fields');
    valueOf(await update(repo, { fields: fields.slice(1) }));
    expect(entryOf(repo)['fields']).toHaveLength(12);
  });

  it('stops with exit 1 for a stored link with a fault', async () => {
    const repo = await nodeWith({ ...LINKED, fields: LINK.slice(1) });
    await expectRefusal(repo, () => update(repo, { fields: ['Cost=Small'] }), 1, 'request "D-1": the request link has no head text');
  });
});

describe('request update: the checks of new text', () => {
  const PARTS: readonly (readonly [string, (text: string) => Partial<RequestOptions>])[] = [
    ['title', (text) => ({ title: text })],
    ['question', (text) => ({ question: text })],
    ['option text', (text) => ({ options: [`a=${text}`] })],
    ['option reason', (text) => ({ options: ['a=Yes'], whys: [`a=${text}`] })],
    ['field label', (text) => ({ fields: [`${text}=Web`] })],
    ['field text', (text) => ({ fields: [`Scope=${text}`] })],
  ];
  const KEY_PART = ['option key', (text: string): Partial<RequestOptions> => ({ options: [`${text}=Yes`] })] as const;

  it.each([...PARTS, KEY_PART])('stops a token in the %s with exit 4 and does not repeat it', async (part, change) => {
    const repo = await nodeWith();
    const error = await expectRefusal(repo, () => update(repo, change(FAKE_GITHUB_TOKEN)), 4, `the ${part} looks like a token`);
    expect(JSON.stringify(error)).not.toContain(FAKE_GITHUB_TOKEN);
  });

  it.each(PARTS)('refuses a hidden character in the %s with exit 2', async (part, change) => {
    const repo = await nodeWith();
    await expectRefusal(repo, () => update(repo, change(`Pl${String.fromCodePoint(0x200b)}an`)), 2, `the ${part} holds a character that the screen does not show`);
  });

  it.each(PARTS)('refuses the owner prefix in the %s with exit 2, also with all text guards off', async (part, change) => {
    const base = sampleConfigWithBoard();
    const off = [guardIds.secrets, guardIds.ownerGo, guardIds.sessionChecks];
    const owned: FactoryConfig = { ...base, core: { ...base.core, owner: { ...base.core.owner, display: 'Ada', prefix: '[From {owner}, by {node}, {date}]' } } };
    const repo = await nodeWith(ENTRY, { config: owned });
    const guards = guardSourceOf({ home: HOME, values: Object.fromEntries(off.map((id) => [id, 'off' as const])), state: null });
    await expectRefusal(repo, () => update(repo, change('[From  Ada, by any, today] yes'), { ...repo.deps, guards }), 2, `the ${part} must not include the owner prefix`);
  });
});

describe('the change time of a request', () => {
  it('goes up by one millisecond at each change while the clock stands still, for update, doc and doc remove', async () => {
    const repo = await nodeWith({ ...ENTRY, opened_at: NOW });
    valueOf(await update(repo, { title: 'One' }));
    expect(entryOf(repo)['changed_at']).toBe('2030-01-02T03:04:05.679Z');
    valueOf(await linkDoc(repo));
    expect(entryOf(repo)['changed_at']).toBe('2030-01-02T03:04:05.680Z');
    valueOf(await update(repo, { title: 'Two' }));
    expect(entryOf(repo)['changed_at']).toBe('2030-01-02T03:04:05.681Z');
    valueOf(await removeDoc(repo));
    expect(entryOf(repo)['changed_at']).toBe('2030-01-02T03:04:05.682Z');
    repo.deps.advance(1000);
    valueOf(await linkDoc(repo, OLD_DOC));
    expect(entryOf(repo)).toMatchObject({ opened_at: NOW, changed_at: '2030-01-02T03:04:06.678Z' });
  });

  it.each<[string, Entry]>([
    ['change time', { changed_at: '2031-06-01T00:00:00.999Z' }],
    ['open time', { opened_at: '2031-06-01T00:00:00.999Z' }],
  ])('is later than a stored %s that is after the clock', async (_name, times) => {
    for (const act of [(repo: BoardRepo) => update(repo, { title: 'New' }), (repo: BoardRepo) => linkDoc(repo), (repo: BoardRepo) => removeDoc(repo)]) {
      const repo = await nodeWith({ ...ENTRY, ...times });
      valueOf(await act(repo));
      expect(entryOf(repo)['changed_at']).toBe('2031-06-01T00:00:01.000Z');
    }
  });

  it('takes the clock for an old request with no time', async () => {
    const { opened_at: _opened, ...old } = ENTRY;
    const repo = await nodeWith(old);
    valueOf(await update(repo, { title: 'New' }));
    expect(entryOf(repo)).toEqual({ ...old, title: 'New', changed_at: NOW });
  });

  it('stays on a repeat of an update and of a doc link, and on a remove of a doc that is not there', async () => {
    const repo = await nodeWith({ ...ENTRY, changed_at: '2030-01-01T10:00:00.000Z' });
    const before = repo.textOf(fileNames.waiting);
    repo.deps.advance(5000);
    valueOf(await update(repo, { title: 'Pick a plan' }));
    valueOf(await linkDoc(repo, DOC));
    valueOf(await removeDoc(repo, NEW_DOC));
    expect(repo.textOf(fileNames.waiting)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it.each(['2030-01-01', '2030-01-01T10:00:00Z', '', 7, null])('stops update, doc and relay for the wrong change time %j next to a valid open time', async (changedAt) => {
    const repo = await nodeWith({ ...ENTRY, changed_at: changedAt });
    const reason = 'waiting.json: the "changed_at" of D-1 is not an exact ISO time in UTC';
    await expectRefusal(repo, () => update(repo, { title: 'New' }), 1, reason);
    await expectRefusal(repo, () => linkDoc(repo), 1, reason);
    await expectRefusal(repo, () => removeDoc(repo), 1, reason);
    await expectRefusal(repo, () => relay(repo), 1, reason);
    await expectRefusal(repo, () => relay(repo, OPENED), 1, reason);
    await expectRefusal(repo, () => relay(repo, String(changedAt)), 1, reason);
  });

  it('stops update, doc and a pinned relay for a wrong open time', async () => {
    const repo = await nodeWith({ ...ENTRY, opened_at: '2030-01-01' });
    const reason = 'waiting.json: the "opened_at" of D-1 is not an exact ISO time in UTC';
    await expectRefusal(repo, () => update(repo, { title: 'New' }), 1, reason);
    await expectRefusal(repo, () => linkDoc(repo), 1, reason);
    await expectRefusal(repo, () => relay(repo, '2030-01-01'), 1, reason);
  });

  it('stops when no later time can be written', async () => {
    const repo = await nodeWith({ ...ENTRY, changed_at: '9999-12-31T23:59:59.999Z' });
    await expectRefusal(repo, () => update(repo, { title: 'New' }), 1, 'the next time of D-1 is after the year 9999');
  });
});

describe('request rank', () => {
  const OTHER: Entry = { ...ENTRY, id: 'D-3', title: 'Pick a \u00e9 name', changed_at: '2030-01-01T10:00:00.000Z' };
  const START = [ENTRY, DECOY, OTHER];
  const rankNode = (entries: readonly Entry[] = START): Promise<BoardRepo> => nodeWith(ENTRY, { waiting: waitingText(...entries) });
  const idsOf = (repo: BoardRepo): unknown[] => entriesOf(repo).map((item) => item['id']);
  const hashOf = (repo: BoardRepo, id: string): string => {
    const waiting = valueOf(parseWaiting(repo.textOf(fileNames.waiting) ?? ''));
    return valueOf(strictRequestOf(waiting, id)).hash;
  };
  /** The text of each entry as the file holds it, by id. */
  const blocksOf = (repo: BoardRepo): Readonly<Record<string, string>> => {
    const text = repo.textOf(fileNames.waiting) ?? '';
    const list = text.slice(text.indexOf('"items": [') + '"items": [\n'.length, text.lastIndexOf('\n  ]'));
    return Object.fromEntries(list.split(/,\n(?= {4}\{)/).map((block) => [/"id": "(D-\d+)"/.exec(block)?.[1] ?? '', block]));
  };

  it.each<[string, string, Partial<RequestOptions>, readonly string[], Entry]>([
    ['--first', 'D-3', { first: true }, ['D-3', 'D-1', 'D-2'], { after: null, place: 'first' }],
    ['--last', 'D-1', { last: true }, ['D-2', 'D-3', 'D-1'], { after: null, place: 'last' }],
    ['--after, down the list', 'D-1', { after: 'D-2' }, ['D-2', 'D-1', 'D-3'], { after: 'D-2', place: 'after' }],
    ['--after, up the list', 'D-3', { after: 'D-1' }, ['D-1', 'D-3', 'D-2'], { after: 'D-1', place: 'after' }],
  ])('moves one request with %s and keeps the value, the bytes and the hash of each entry', async (_name, id, place, order, json) => {
    // The file text has the form that factory writes, so the bytes of each entry can stay.
    const written = waitingText(...START).replace('\u00e9', '\\u00e9');
    const repo = await nodeWith(ENTRY, { waiting: written });
    const blocks = blocksOf(repo);
    const hashes = [hashOf(repo, 'D-1'), hashOf(repo, 'D-3')];
    const output = valueOf(await update(repo, { words: ['rank', id], ...place }));
    expect(idsOf(repo)).toEqual(order);
    expect(entriesOf(repo)).toEqual(order.map((name) => START.find((item) => item['id'] === name)));
    expect(Object.keys(blocks)).toEqual(['D-1', 'D-2', 'D-3']);
    expect(blocksOf(repo)).toEqual(blocks);
    expect([hashOf(repo, 'D-1'), hashOf(repo, 'D-3')]).toEqual(hashes);
    expect(repo.commits).toEqual([{ message: `chore: rank request ${id}`, staged: ['waiting.json'] }]);
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'rank', id, ...json, changed: true });
    expect(plainText(output)).toBe(`${id} rank: ${json['place']}${json['after'] === null ? '' : ` ${String(json['after'])}`}\n`);
  });

  it.each<[string, string, Partial<RequestOptions>]>([
    ['the first place', 'D-1', { first: true }], ['the last place', 'D-3', { last: true }], ['the place after its neighbor', 'D-2', { after: 'D-1' }],
  ])('makes no commit and keeps the bytes for a request that has %s', async (_name, id, place) => {
    const repo = await rankNode();
    const before = repo.textOf(fileNames.waiting);
    const output = valueOf(await update(repo, { words: ['rank', id], ...place }));
    expect(output.json).toMatchObject({ id, changed: false });
    expect(plainText(output)).toContain('(no change)');
    expect(repo.textOf(fileNames.waiting)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it('moves a request that the owner answered and a worker request, because no value changes', async () => {
    const worker = { ...ENTRY, id: 'D-3', title: 'Free the worker w-1' };
    const repo = await rankNode([ENTRY, DECOY, worker]);
    repo.deps.seed(STORE_PATH, storeText());
    valueOf(await update(repo, { words: ['rank', 'D-3'], first: true }));
    valueOf(await update(repo, { words: ['rank', 'D-1'], last: true }));
    expect(entriesOf(repo)).toEqual([worker, DECOY, ENTRY]);
  });

  it('shows the new order in request list, also from the command line', async () => {
    const repo = await rankNode();
    expect(await runCli(['request', 'rank', 'D-3', '--after', 'D-1', '--home', HOME], repo.deps, captureSink())).toBe(0);
    expect(await runCli(['request', 'rank', 'D-2', '--first', '--home', HOME], repo.deps, captureSink())).toBe(0);
    expect(await runCli(['request', 'rank', 'D-1', '--last', '--home', HOME], repo.deps, captureSink())).toBe(0);
    const { requests } = valueOf(await update(repo, { words: ['list'] })).json as unknown as { requests: { id: string }[] };
    expect(requests.map(({ id }) => id)).toEqual(['D-2', 'D-3', 'D-1']);
  });

  it.each<[string, readonly string[], Partial<RequestOptions>, string]>([
    ['no place', ['rank', 'D-1'], {}, 'rank needs one of --after, --first and --last'],
    ['two places', ['rank', 'D-1'], { first: true, last: true }, 'rank takes one of --after, --first and --last, not more than one'],
    ['a place and an empty target', ['rank', 'D-1'], { last: true, after: '' }, 'not more than one'],
    ['no id', ['rank'], { last: true }, 'rank takes one argument'],
    ['a bad id', ['rank', 'B-1'], { last: true }, 'B-1'],
    ['an unknown id', ['rank', 'D-9'], { last: true }, 'waiting.json has no request "D-9"'],
    ['a bad target', ['rank', 'D-1'], { after: 'B-1' }, 'B-1'],
    ['an unknown target', ['rank', 'D-1'], { after: 'D-9' }, 'waiting.json has no request "D-9"'],
    ['itself as the target', ['rank', 'D-1'], { after: 'D-1' }, 'the request "D-1" can not go after itself'],
    ['a flag of update', ['rank', 'D-1'], { last: true, title: 'New' }, '--title is not for'],
    ['a place for update', ['update', 'D-1'], { title: 'New', first: true }, '--first is not for'],
  ])('refuses %s with exit 2 and changes nothing', async (_name, words, change, reason) => {
    const repo = await rankNode();
    await expectRefusal(repo, () => update(repo, { words, ...change }), 2, reason);
  });
});
