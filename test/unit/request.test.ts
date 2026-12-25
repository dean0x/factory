import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { commandTable, parseFlags, renderCommandHelp } from '../../src/cli/table.js';
import { runRequest, type RequestOptions } from '../../src/commands/request.js';
import {
  boardTextLimits,
  commands,
  commandText,
  decisionKeys,
  files as fileNames,
  requestGroups,
  requestWords,
} from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';

const BASE: RequestOptions = {
  home: HOME,
  words: [],
  title: undefined,
  question: undefined,
  kind: undefined,
  fields: [],
  whys: [],
  docs: [],
  options: [],
  recommend: undefined,
  madeBy: undefined,
  decision: undefined,
  later: false,
};

const ADD: Partial<RequestOptions> = {
  words: ['add'],
  title: 'Pick a plan',
  question: 'Which plan do we build?',
  options: ['a=Plan A', 'b=Plan B'],
  recommend: 'a',
};

const LOG: Partial<RequestOptions> = {
  words: ['log'],
  title: 'Pick a plan',
  madeBy: 'coordinator',
  decision: 'Use plan A',
};

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

const run = (repo: BoardRepo, overrides: Partial<RequestOptions>): Promise<CliResult<CommandOutput>> =>
  runRequest(repo.deps, { ...BASE, ...overrides }, recipes);

const linesOf = (output: CliResult<CommandOutput>): string[] => plainText(valueOf(output)).trimEnd().split('\n');

/** The rows of the JSON document of `request list`. */
const listedRows = async (repo: BoardRepo): Promise<readonly Record<string, unknown>[]> => {
  const requests = valueOf(await run(repo, { words: ['list'] })).json['requests'];
  return Array.isArray(requests) ? (requests as Record<string, unknown>[]) : [];
};

const entry = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: `Request ${id}`,
  question: 'A question?',
  options: [{ key: 'a', text: 'Yes' }],
  ...extra,
});

const waitingText = (items: readonly Record<string, unknown>[]): string => `${JSON.stringify({ intro: '', groups: [], items }, null, 2)}\n`;

const logText = (rows: readonly Record<string, unknown>[]): string => `${JSON.stringify({ rows }, null, 2)}\n`;

const logRow = (id: string): Record<string, unknown> => ({ item: `${id}: An old decision`, decision: 'B', who: 'Someone', date: '2030-01-01' });

const waitingOf = (repo: BoardRepo): { items: Record<string, unknown>[] } => JSON.parse(repo.textOf(fileNames.waiting) ?? '') as { items: Record<string, unknown>[] };

const logOf = (repo: BoardRepo): { rows: Record<string, unknown>[] } => JSON.parse(repo.textOf(fileNames.decisionLog) ?? '') as { rows: Record<string, unknown>[] };

const FILES = [fileNames.board, fileNames.waiting, fileNames.decisionLog];

/** The text of the three board files now, for a test that checks that a refused command changed none of them. */
const filesOf = (repo: BoardRepo): (string | undefined)[] => FILES.map((file) => repo.textOf(file));

describe('request add', () => {
  it('adds a request about a worker to free as any other request', async () => {
    const repo = await boardNode();
    valueOf(await run(repo, { ...ADD, title: 'Free the worker alpha', fields: ['Worker to free=alpha'] }));
    expect(waitingOf(repo).items).toMatchObject([{ title: 'Free the worker alpha', fields: [{ label: 'Worker to free', text: 'alpha' }] }]);
  });

  it('stores the decision with the first D-n, prints one line, and makes one commit that holds only the waiting file', async () => {
    const repo = await boardNode();
    const at = repo.deps.now().toISOString();
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-1: Pick a plan']);
    expect(waitingOf(repo).items).toEqual([
      {
        id: 'D-1',
        title: 'Pick a plan',
        question: 'Which plan do we build?',
        options: [
          { key: 'a', text: 'Plan A', rec: true },
          { key: 'b', text: 'Plan B' },
        ],
        [decisionKeys.openedAt]: at,
        [decisionKeys.group]: requestGroups.now,
        [decisionKeys.kind]: 'decision',
      },
    ]);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.waiting]]);
  });

  it('stores the time of each add, so a later add has a later open time', async () => {
    const repo = await boardNode();
    const first = repo.deps.now().toISOString();
    valueOf(await run(repo, ADD));
    repo.deps.advance(60_000);
    const second = repo.deps.now().toISOString();
    valueOf(await run(repo, { ...ADD, title: 'Other' }));
    expect(waitingOf(repo).items.map((item) => item[decisionKeys.openedAt])).toEqual([first, second]);
    expect(first).not.toBe(second);
  });

  it('puts a request in the group now when the later flag is absent, and in the group later when it is given', async () => {
    const repo = await boardNode();
    valueOf(await run(repo, ADD));
    valueOf(await run(repo, { ...ADD, title: 'Other', later: true }));
    expect(waitingOf(repo).items.map((item) => item[decisionKeys.group])).toEqual([requestGroups.now, requestGroups.later]);
  });

  it('prints the same line and the same JSON document for a request in the group later', async () => {
    const repo = await boardNode();
    const output = valueOf(await run(repo, { ...ADD, later: true }));
    expect(plainText(output).trimEnd()).toBe('Added D-1: Pick a plan');
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'add', id: 'D-1', title: 'Pick a plan' });
  });

  it('takes the number after the highest D-n of the waiting file and of the decision log', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-3'), entry('D-9')]), decisionLog: logText([logRow('D-12'), logRow('D-2')]) });
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-13: Pick a plan']);
  });

  it('takes the number after the highest D-n of the waiting file when the decision log is empty', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-4')]) });
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-5: Pick a plan']);
  });

  it('takes the number after the highest D-n of the decision log when the waiting file is empty', async () => {
    const repo = await boardNode({ decisionLog: logText([logRow('D-7')]) });
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-8: Pick a plan']);
  });

  it('refuses an update with no new value, and a second add leaves the first request as it was', async () => {
    const repo = await boardNode();
    valueOf(await run(repo, ADD));
    const first = waitingOf(repo).items[0];
    const error = errorOf(await run(repo, { words: ['update', 'D-1'] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('update needs one or more of --title');
    repo.deps.advance(60_000);
    valueOf(await run(repo, { ...ADD, title: 'Other', options: ['x=Plan X'], recommend: undefined }));
    expect(waitingOf(repo).items).toHaveLength(2);
    expect(waitingOf(repo).items[0]).toEqual(first);
  });

  it('gives two adds that run at the same time two different numbers', async () => {
    const repo = await boardNode();
    const both = await Promise.all([run(repo, ADD), run(repo, { ...ADD, title: 'Other' })]);
    expect(both.every((result) => result.ok)).toBe(true);
    expect(waitingOf(repo).items.map((item) => item['id']).sort()).toEqual(['D-1', 'D-2']);
    expect(repo.commits).toHaveLength(2);
  });
});

describe('request add: context flags', () => {
  it.each(['decision', 'command', 'information'])('stores kind %s with the same options and close forms', async (kind) => {
    const repo = await boardNode();
    valueOf(await run(repo, { ...ADD, kind }));
    expect(waitingOf(repo).items[0]?.['kind']).toBe(kind);
    const output = valueOf(await run(repo, { words: ['close', 'D-1'], madeBy: 'delegate', decision: 'Use plan A' }));
    expect(output.json['given_by']).toBe('delegate');
    expect(logOf(repo).rows[0]).toMatchObject({ given_by: 'delegate', decision: 'Use plan A' });
  });

  it('adds, lists and closes an information request with no options', async () => {
    const repo = await boardNode();
    const added = await run(repo, { ...ADD, kind: 'information', options: [], recommend: undefined });
    expect(added.ok).toBe(true);
    expect(waitingOf(repo).items[0]).toMatchObject({ kind: 'information', options: [] });
    expect(await listedRows(repo)).toMatchObject([{ id: 'D-1', kind: 'information', options: [] }]);
    expect((await run(repo, { words: ['close', 'D-1'] })).ok).toBe(true);
    expect(logOf(repo).rows[0]).toMatchObject({ decision: 'closed with no answer' });
    expect(repo.commits).toHaveLength(2);
  });

  it.each(['decision', 'command'])('refuses an add of kind %s without options', async (kind) => {
    const repo = await boardNode();
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await run(repo, { ...ADD, kind, options: [], recommend: undefined }), 'usage', 'needs at least one --option');
  });

  it('keeps field order and splits fields and reasons at the first equals sign', async () => {
    const repo = await boardNode();
    valueOf(await run(repo, { ...ADD, fields: ['Scope=Web=API', 'Cost=Small'], whys: ['b=Fits=now'] }));
    expect(waitingOf(repo).items[0]).toMatchObject({
      fields: [{ label: 'Scope', text: 'Web=API' }, { label: 'Cost', text: 'Small' }],
      options: [{ key: 'a', text: 'Plan A', rec: true }, { key: 'b', text: 'Plan B', why: 'Fits=now' }],
    });
  });

  it('stores docs in flag order and accepts all context caps', async () => {
    const repo = await boardNode();
    const docs = Array.from({ length: 10 }, (_, at) => `docs/plan${at}.md`);
    for (const path of docs) repo.deps.seed(join(HOME, path), '# Plan\n');
    const fields = Array.from({ length: 12 }, (_, at) => `${String(at).padEnd(60, 'x')}=${'y'.repeat(500)}`);
    const options = [{ key: 'a', text: 'x'.repeat(500), rec: true, why: 'w'.repeat(500) }, ...optionsOfCount(8)];
    valueOf(await run(repo, { ...ADD, fields, options: options.map(({ key, text }) => `${key}=${text}`), whys: [`a=${'w'.repeat(500)}`], docs }));
    expect(waitingOf(repo).items[0]).toMatchObject({ docs, options });
    expect(waitingOf(repo).items[0]?.['fields']).toHaveLength(12);
  });

  const BAD: readonly (readonly [string, Partial<RequestOptions>])[] = [
    ['an unknown kind', { kind: 'other' }],
    ['a field with no equals sign', { fields: ['Scope'] }],
    ['a field with no label', { fields: ['=Web'] }],
    ['an empty field text', { fields: ['Scope='] }],
    ['a repeated field label', { fields: ['Scope=Web', 'Scope=API'] }],
    ['a label over 60 characters', { fields: [`${'x'.repeat(61)}=Web`] }],
    ['a hidden character in a label', { fields: [`Sc${String.fromCodePoint(0x200b)}ope=Web`] }],
    ['a hidden character in field text', { fields: [`Scope=We${String.fromCodePoint(0x202e)}b`] }],
    ['a why with no equals sign', { whys: ['a'] }],
    ['a why with no key', { whys: ['=Small'] }],
    ['an empty why', { whys: ['a='] }],
    ['a why for an unknown key', { whys: ['z=Small'] }],
    ['a repeated why key', { whys: ['a=Small', 'a=Fast'] }],
    ['a hidden character in why', { whys: [`a=Fa${String.fromCodePoint(0x200b)}st`] }],
    ['a repeated doc path', { docs: ['docs/plan.md', 'docs/plan.md'] }],
  ];

  it.each(BAD)('refuses %s with exit 2 and writes nothing', async (_name, overrides) => {
    const repo = await boardNode();
    const before = filesOf(repo);
    expect(await run(repo, { ...ADD, ...overrides })).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

const LINK_HEAD = '1'.repeat(40);
const LINKED_ADD = { ...ADD, item: 'B-1', ref: '12', head: LINK_HEAD, options: ['approve=Yes', 'stop=No'], recommend: undefined };

const nodeWithItem = (item = itemRecord('B-1')) => boardNode({ board: boardText([item]) });

const fieldsOfCount = (count: number) => Array.from({ length: count }, (_, at) => ({ label: `Field ${at}`, text: 'Context' }));
const docsOfCount = (count: number) => Array.from({ length: count }, (_, at) => `docs/plan${at}.md`);
const optionsOfCount = (count: number) => Array.from({ length: count }, (_, at) => ({ key: `k${at}`, text: 'Plan' }));
const toFlags = (fields: readonly { label: string; text: string }[]) => fields.map(({ label, text }) => `${label}=${text}`);
const expectRefusal = (repo: BoardRepo, before: ReadonlyMap<string, string>, result: CliResult<unknown>, kind: 'usage' | 'failure', message: string) => {
  expect(result).toMatchObject({ ok: false, error: { kind, message: expect.stringContaining(message) } });
  expect([...repo.deps.files].every(([path, text]) => before.get(path) === text) && repo.deps.files.size === before.size).toBe(true);
  expect(repo.commits).toEqual([]);
};

const largeEntry = (bytes: number, docs: readonly string[] = [], changedAt?: string) => {
  const base = {
    id: 'D-1', title: 'Pick a plan', question: 'Which plan do we build?',
    options: optionsOfCount(9).map((option) => ({ ...option, text: 'é'.repeat(500), why: 'é'.repeat(380) })),
    opened_at: '2030-01-02T03:04:05.678Z', group: 'now', kind: 'decision',
    ...(docs.length === 0 ? {} : { docs }),
    ...(changedAt === undefined ? {} : { changed_at: changedAt }),
  };
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n')
    + (JSON.stringify(value).match(/é/g)?.length ?? 0) * 4;
  const gap = bytes - size(base);
  const options = base.options.map((option, index) => ({
    ...option,
    why: option.why + 'é'.repeat(Math.min(100, Math.max(0, Math.floor(gap / 6) - index * 100)))
      + (index === 0 ? 'x'.repeat(gap % 6) : ''),
  }));
  const row = { ...base, options };
  expect(size(row)).toBe(bytes);
  return row;
};

describe('request entry limits', () => {
  it.each([
    ['fields', { fields: toFlags(fieldsOfCount(9)) }, 'at most 12 fields'],
    ['docs', { docs: docsOfCount(11) }, 'at most 10 docs'],
    ['field text', { fields: [`Scope=${'x'.repeat(501)}`] }, 'field text is longer than 500 characters'],
    ['option text', { options: [`approve=${'x'.repeat(501)}`, 'stop=No'] }, 'text of option approve is longer than 500 characters'],
    ['reason', { whys: [`approve=${'x'.repeat(501)}`] }, 'why of option approve is longer than 500 characters'],
  ] as const)('refuses a linked add with over-limit %s', async (_part, change, message) => {
    const repo = await nodeWithItem();
    if ('docs' in change) for (const path of change.docs) repo.deps.seed(join(HOME, path), '# Context\n');
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await run(repo, { ...LINKED_ADD, ...change }), 'usage', message);
  });

  it('refuses 10 options on add and on a close with an answer', async () => {
    const options = optionsOfCount(10);
    const repo = await boardNode({ waiting: `${waitingText([entry('D-1', { options })])}\n` });
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await run(repo, { ...ADD, recommend: undefined, options: options.map(({ key, text }) => `${key}=${text}`) }), 'usage', 'needs 1 to 9 options');
    expectRefusal(repo, before, await run(repo, { words: ['close', 'D-1'], madeBy: 'coordinator', decision: 'Use a plan' }), 'usage', 'at most 9 options');
  });

  it.each([49152, 49153])('checks %i bytes of the escaped entry on add', async (bytes) => {
    const row = largeEntry(bytes);
    const repo = await boardNode();
    const before = new Map(repo.deps.files);
    const result = await run(repo, {
      ...ADD, recommend: undefined,
      options: row.options.map(({ key, text }) => `${key}=${text}`), whys: row.options.map(({ key, why }) => `${key}=${why}`),
    });
    if (bytes === 49153) expectRefusal(repo, before, result, 'usage', '49152 bytes');
    else {
      expect(result.ok).toBe(true);
      expect(repo.commits).toHaveLength(1);
      expect(waitingOf(repo).items[0]).toEqual(row);
    }
  });

  it.each([49152, 49153])('checks %i bytes of the escaped entry after a doc link', async (bytes) => {
    const path = 'docs/new.md';
    const row = largeEntry(bytes, [path], '2030-01-02T03:04:05.679Z');
    const { docs: _docs, changed_at: _time, ...beforeLink } = row;
    const repo = await boardNode({ waiting: `${waitingText([beforeLink])}\n` });
    repo.deps.seed(join(HOME, path), '# Plan\n');
    const before = new Map(repo.deps.files);
    const result = await run(repo, { words: ['doc', 'D-1', path] });
    if (bytes === 49153) expectRefusal(repo, before, result, 'usage', '49152 bytes');
    else {
      expect(result.ok).toBe(true);
      expect(repo.commits).toHaveLength(1);
      expect(waitingOf(repo).items[0]).toEqual(row);
    }
  });

  it.each([49152, 49153])('checks %i bytes of the escaped entry after an update', async (bytes) => {
    const row = largeEntry(bytes, [], '2030-01-02T03:04:05.679Z');
    const { changed_at: _time, ...stored } = { ...row, title: 'Old' };
    const repo = await boardNode({ waiting: `${waitingText([stored])}\n` });
    const before = new Map(repo.deps.files);
    const result = await run(repo, { words: ['update', 'D-1'], title: 'Pick a plan' });
    if (bytes === 49153) expectRefusal(repo, before, result, 'usage', '49152 bytes');
    else {
      expect(result.ok).toBe(true);
      expect(repo.commits).toHaveLength(1);
      expect(waitingOf(repo).items[0]).toEqual(row);
    }
  });

  it('refuses with exit 1 an update that leaves a stored entry over the size limit, and takes one that brings it under', async () => {
    const repo = await boardNode({ waiting: `${waitingText([largeEntry(49400)])}\n` });
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await run(repo, { words: ['update', 'D-1'], title: 'New' }), 'failure', '49152 bytes');
    expect((await run(repo, { words: ['update', 'D-1'], options: ['a=Yes'] })).ok).toBe(true);
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses a new doc when an unchanged stored field is too long', async () => {
    const path = 'docs/new.md';
    const repo = await boardNode({ waiting: `${waitingText([entry('D-1', { fields: [{ label: 'Scope', text: 'x'.repeat(501) }] })])}\n` });
    repo.deps.seed(join(HOME, path), '# Plan\n');
    const before = new Map(repo.deps.files);
    const result = await run(repo, { words: ['doc', 'D-1', path] });
    expectRefusal(repo, before, result, 'failure', 'field text is longer than 500 characters');
  });

  it('closes a stored request with a decision when only the total size is over the limit', async () => {
    const repo = await boardNode({ waiting: waitingText([largeEntry(49153)]) });
    expect((await run(repo, { words: ['close', 'D-1'], madeBy: 'coordinator', decision: 'Use the plan' })).ok).toBe(true);
    expect(repo.commits).toHaveLength(1);
  });

  it.each([7, 13, 100])('closes a request with %i fields without an answer', async (count) => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { fields: fieldsOfCount(count) })]) });
    expect((await run(repo, { words: ['close', 'D-1'] })).ok).toBe(true);
    expect(logOf(repo).rows[0]).toMatchObject({ decision: 'closed with no answer' });
    expect(repo.commits).toHaveLength(1);
  });
});

describe('request add: approval links', () => {
  it('stores the link fields first, then the free fields in their order', async () => {
    const repo = await nodeWithItem();
    const result = await run(repo, { ...LINKED_ADD, fields: ['Scope=Web', 'Cost=Small'] });
    expect(result).toMatchObject({ ok: true });
    const fields = [
      { label: 'link point', text: recipes[0].recordCheck?.point }, { label: 'link item', text: 'B-1' },
      { label: 'link reference', text: '12' }, { label: 'link head', text: LINK_HEAD },
      { label: 'Scope', text: 'Web' }, { label: 'Cost', text: 'Small' },
    ];
    expect(waitingOf(repo).items[0]?.['fields']).toEqual(fields);
  });
});

describe('request add: an id that exists', () => {
  it('never gives a number that the waiting file or the decision log holds, so a taken number cannot reach the write', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-5')]), decisionLog: logText([logRow('D-5')]) });
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-6: Pick a plan']);
    expect(waitingOf(repo).items.map((item) => item['id'])).toEqual(['D-5', 'D-6']);
  });

  it('exits 1 and names the waiting file for a D-n that the file holds twice, and writes nothing', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-3'), entry('D-3')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, ADD));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(fileNames.waiting);
    expect(error.message).toContain('D-3');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('exits 1 and names the decision log for a D-n that the log holds twice, and writes nothing', async () => {
    const repo = await boardNode({ decisionLog: logText([logRow('D-4'), logRow('D-4')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, ADD));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(fileNames.decisionLog);
    expect(error.message).toContain('D-4');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request add: the text of the question', () => {
  it('exits 1 and names the waiting file for a question with a line break, and writes nothing', async () => {
    const repo = await boardNode();
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { ...ADD, question: 'One line\nand another' }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(fileNames.waiting);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  const BAD: readonly (readonly [string, Partial<RequestOptions>])[] = [
    ['a title with a line break', { title: 'Two\nlines' }],
    ['an empty title', { title: ' ' }],
    ['a title with a zero-width space', { title: `Pick${String.fromCodePoint(0x200b)} a plan` }],
    ['a question with a zero-width space', { question: `Which${String.fromCodePoint(0x200b)} plan?` }],
    ['option text with a zero-width space', { options: [`a=Plan${String.fromCodePoint(0x200b)} A`] }],
    ['an option key that is not a token', { options: ['bad key=Plan'], recommend: undefined }],
    ['an option key that is used twice', { options: ['a=Plan A', 'a=Plan B'] }],
    ['an option text of more than the most characters', { options: [`a=${'x'.repeat(501)}`], recommend: undefined }],
    ['ten options', { options: Array.from({ length: 10 }, (_, at) => `k${at}=Plan ${at}`), recommend: undefined }],
  ];

  it.each(BAD)('refuses %s with exit 2 and changes no file', async (_name, overrides) => {
    const repo = await boardNode();
    const before = filesOf(repo);
    expect(exitCodeOf[errorOf(await run(repo, { ...ADD, ...overrides })).kind]).toBe(2);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('the words and the flags of request', () => {
  const BAD_WORDS: readonly (readonly [string, Partial<RequestOptions>, string])[] = [
    ['no subcommand', { words: [] }, 'needs a subcommand'],
    ['an unknown subcommand', { words: ['remove', 'D-1'] }, 'unknown subcommand'],
    ['add with an argument', { ...ADD, words: ['add', 'D-1'] }, 'takes no argument'],
    ['add with no title', { ...ADD, title: undefined }, '--title'],
    ['add with no question', { ...ADD, question: undefined }, '--question'],
    ['add with no option', { ...ADD, options: [], recommend: undefined }, '--option'],
    ['add with an option that has no text', { ...ADD, options: ['a'], recommend: undefined }, 'KEY=TEXT'],
    ['add with an option that has no key', { ...ADD, options: ['=Plan'], recommend: undefined }, 'KEY=TEXT'],
    ['add that recommends a key that no option has', { ...ADD, recommend: 'z' }, '--recommend'],
    ['close with no id', { words: ['close'] }, 'one argument'],
    ['close with two ids', { words: ['close', 'D-1', 'D-2'] }, 'one argument'],
    ['close with the title flag', { words: ['close', 'D-1'], title: 'Other' }, '--title is not for'],
    ['close with the option flag', { words: ['close', 'D-1'], options: ['a=Plan'] }, '--option is not for'],
    ['close with a name and no decision', { words: ['close', 'D-1'], madeBy: 'Ada' }, '--made-by needs --decision'],
    ['add with a name', { ...ADD, madeBy: 'Ada' }, '--made-by is not for'],
    ['list with a name', { words: ['list'], madeBy: 'Ada' }, '--made-by is not for'],
    ['list with the decision flag', { words: ['list'], decision: 'Yes' }, '--decision is not for'],
    ['list with an argument', { words: ['list', 'D-1'] }, 'takes no argument'],
    ['list with the question flag', { words: ['list'], question: 'Why?' }, '--question is not for'],
    ['list with the recommend flag', { words: ['list'], recommend: 'a' }, '--recommend is not for'],
    ['log with the since flag', { ...LOG, since: '2030-01-02T03:04:05.678Z' }, '--since is not for'],
    ['list with the later flag', { words: ['list'], later: true }, '--later is not for'],
    ['close with the later flag', { words: ['close', 'D-1'], later: true }, '--later is not for'],
    ['log with the later flag', { ...LOG, later: true }, '--later is not for'],
    ['log with no title', { ...LOG, title: undefined }, '--title'],
    ['log with no decision', { ...LOG, decision: undefined }, '--decision'],
    ['log with an argument', { ...LOG, words: ['log', 'D-1'] }, 'takes no argument'],
    ['log with the question flag', { ...LOG, question: 'Why?' }, '--question is not for'],
    ['close with the since flag and no answer', { words: ['close', 'D-1'], since: '2030-01-02T03:04:05.678Z' }, '--since needs --decision'],
  ];

  it.each(BAD_WORDS)('%s exits 2 and touches no file', async (_name, overrides, message) => {
    const repo = await boardNode();
    const touched: string[] = [];
    const error = errorOf(await runRequest(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, ...overrides }, recipes));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(message);
    expect(error.hint).toContain(commandText(commands.request));
    expect(touched).toEqual([]);
  });
});

describe('request doc with other action flags', () => {
  const FLAGS: readonly (readonly [string, Partial<RequestOptions>])[] = [
    ['--title', { title: 'Other' }],
    ['--question', { question: 'Why?' }],
    ['--option', { options: ['a=Plan'] }],
    ['--recommend', { recommend: 'a' }],
    ['--later', { later: true }],
    ['--made-by', { madeBy: 'Ada' }],
    ['--decision', { decision: 'Yes' }],
  ];

  it.each(FLAGS)('refuses %s before a file read', async (flag, options) => {
    const repo = await boardNode();
    const touched: string[] = [];
    const result = await runRequest(
      withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)),
      { ...BASE, words: ['doc', 'D-1', 'docs/plan.md'], ...options },
      recipes,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining(`${flag} is not for`) } });
    expect(touched).toEqual([]);
  });
});

describe('request context flags in other actions', () => {
  const CONTEXT: readonly (readonly [string, Partial<RequestOptions>])[] = [
    ['--kind', { kind: 'decision' }], ['--field', { fields: ['Scope=Web'] }],
    ['--why', { whys: ['a=Small'] }], ['--doc', { docs: ['docs/plan.md'] }],
    ['--item', { item: 'B-1' }], ['--ref', { ref: '12' }], ['--head', { head: LINK_HEAD }],
  ];
  const WORDS = [['list'], ['close', 'D-1'], ['log'], ['doc', 'D-1', 'docs/plan.md']];
  it.each(WORDS.flatMap((words) => CONTEXT.map(([flag, context]) => [words, flag, context] as const)))(
    'refuses %j with %s before a file read', async (words, flag, context) => {
      const repo = await boardNode();
      const touched: string[] = [];
      const result = await runRequest(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, words, ...context }, recipes);
      expect(result).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining(`${flag} is not for`) } });
      expect(touched).toEqual([]);
    },
  );
});

describe('request flag wiring and help', () => {
  const command = commandTable.find((entry) => entry.name === 'request');

  it('passes each new flag through the command table with repeated values in order', async () => {
    if (command === undefined) throw new Error('no request command');
    const repo = await boardNode();
    repo.deps.seed(join(HOME, 'docs/plan.md'), '# Plan\n');
    repo.deps.seed(join(HOME, 'docs/other.md'), '# Other\n');
    const parsed = parseFlags([
      'add', '--home', HOME, '--title', 'Pick', '--question', 'Which?', '--option', 'a=Yes', '--option', 'b=No', '--kind', 'information',
      '--field', 'Scope=Web=API', '--field', 'Cost=Small', '--why', 'a=Fits=now', '--why', 'b=More work',
      '--doc', 'docs/plan.md', '--doc', 'docs/other.md',
    ], command.options, command.positionals);
    expect(parsed).toMatchObject({ ok: true });
    valueOf(await command.run(valueOf(parsed), repo.deps));
    expect(waitingOf(repo).items[0]).toMatchObject({
      kind: 'information', fields: [{ label: 'Scope', text: 'Web=API' }, { label: 'Cost', text: 'Small' }],
      options: [{ key: 'a', text: 'Yes', why: 'Fits=now' }, { key: 'b', text: 'No', why: 'More work' }], docs: ['docs/plan.md', 'docs/other.md'],
    });
  });

  it('passes all three link flags from the command line to the request', async () => {
    if (command === undefined) throw new Error('no request command');
    const repo = await nodeWithItem();
    const parsed = parseFlags([
      'add', '--home', HOME, '--title', 'Approve?', '--question', 'Do we go?', '--option', 'stop=No', '--option', 'approve=Yes',
      '--item', 'B-1', '--ref', '12', '--head', LINK_HEAD,
    ], command.options, command.positionals);
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    expect(await command.run(parsed.value, repo.deps)).toMatchObject({ ok: true });
    expect(waitingOf(repo).items[0]?.['fields']).toEqual(expect.arrayContaining([
      { label: 'link item', text: 'B-1' }, { label: 'link reference', text: '12' }, { label: 'link head', text: LINK_HEAD },
    ]));
  });

  it('names the doc action, the kind words and the free label in help', () => {
    if (command === undefined) throw new Error('no request command');
    const text = renderCommandHelp(command);
    expect(text).toContain('factory request doc ID PATH|NAME:PATH|https://...');
    expect(text).toContain('factory request doc ID TEXT --remove');
    expect(text).toContain('decision|command|information');
    expect(text).toContain('free label');
    expect(text).toContain('--field LABEL=TEXT');
    expect(text).toContain('--why KEY=TEXT');
    expect(text).toContain('--doc DOC');
  });
});

describe('request list', () => {
  it('lists the open requests with their numbers, titles and option keys, and makes no commit', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1'), entry('D-2', { options: [{ key: 'a', text: 'Yes' }, { key: 'b', text: 'No' }] })]) });
    const lines = linesOf(await run(repo, { words: ['list'] }));
    expect(lines[0]).toBe('2 open requests.');
    expect(lines.slice(1).map((line) => line.split(/ {2,}/))).toEqual([
      ['ID', 'TITLE', 'OPTIONS'],
      ['D-1', 'Request D-1', 'a'],
      ['D-2', 'Request D-2', 'a,b'],
    ]);
    expect(repo.commits).toEqual([]);
  });

  it('says that no request is open for an empty waiting file', async () => {
    const repo = await boardNode();
    expect(linesOf(await run(repo, { words: ['list'] }))).toEqual(['0 open requests.']);
  });

  it('lists a request that a hand edit left with no title and no options', async () => {
    const repo = await boardNode({ waiting: waitingText([{ id: 'D-1' }]) });
    expect(linesOf(await run(repo, { words: ['list'] })).slice(1).map((line) => line.split(/ {2,}/))).toEqual([['ID', 'TITLE', 'OPTIONS'], ['D-1', '-', '-']]);
  });

  it('prints a title with a bidi mark and a line break as one clean line', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { title: `Pick${bidi}\na plan` })]) });
    const text = plainText(valueOf(await run(repo, { words: ['list'] })));
    expect(text).not.toContain(bidi);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('Pick a plan');
  });

  it('prints at most 20 lines for a long waiting file, and a last line that says how many requests are not shown', async () => {
    const repo = await boardNode({ waiting: waitingText(Array.from({ length: 25 }, (_, at) => entry(`D-${at + 1}`))) });
    const lines = linesOf(await run(repo, { words: ['list'] }));
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe('25 open requests.');
    expect(lines[19]).toBe('8 more requests.');
  });

  it('keeps the old JSON keys and adds the default kind and the stored question for an old row', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1')]) });
    expect(valueOf(await run(repo, { words: ['list'] })).json).toEqual({
      schema: 'factory.request-list/v1',
      requests: [{ id: 'D-1', title: 'Request D-1', options: ['a'], openedAt: null, group: 'now', kind: 'decision', question: 'A question?', changedAt: null }],
    });
  });

  it('gives the open time and the group of each request that request add stored', async () => {
    const repo = await boardNode();
    const first = repo.deps.now().toISOString();
    valueOf(await run(repo, ADD));
    repo.deps.advance(60_000);
    const second = repo.deps.now().toISOString();
    valueOf(await run(repo, { ...ADD, title: 'Other', later: true }));
    expect(valueOf(await run(repo, { words: ['list'] })).json).toEqual({
      schema: 'factory.request-list/v1',
      requests: [
        { id: 'D-1', title: 'Pick a plan', options: ['a', 'b'], openedAt: first, group: requestGroups.now, kind: 'decision', question: ADD.question, changedAt: null },
        { id: 'D-2', title: 'Other', options: ['a', 'b'], openedAt: second, group: requestGroups.later, kind: 'decision', question: ADD.question, changedAt: null },
      ],
    });
  });

  it.each([
    ['missing', undefined, 'decision'],
    ['unknown', 'other', 'decision'],
    ['not text', 7, 'decision'],
    ['decision', 'decision', 'decision'],
    ['command', 'command', 'command'],
    ['information', 'information', 'information'],
  ])('reads a %s kind (%j) as %s without a new text column', async (_name, stored, expected) => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { kind: stored })]) });
    expect((await listedRows(repo))[0]?.['kind']).toBe(expected);
    expect(linesOf(await run(repo, { words: ['list'] })).slice(1).map((line) => line.split(/ {2,}/))).toEqual([
      ['ID', 'TITLE', 'OPTIONS'], ['D-1', 'Request D-1', 'a'],
    ]);
  });

  it.each([
    ['missing', undefined, null],
    ['not text', 7, null],
    ['empty text', '', ''],
    ['text', '  Which plan?  ', '  Which plan?  '],
  ])('reads a %s question as text or null', async (_name, stored, expected) => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { question: stored })]) });
    expect((await listedRows(repo))[0]?.['question']).toBe(expected);
  });

  it.each([
    ['a time that is not an exact time', '2030-01-02', null],
    ['a time with no millisecond part', '2030-01-02T03:04:05Z', null],
    ['a time that is no text', 1893553445678, null],
    ['an exact time', '2030-01-02T03:04:05.678Z', '2030-01-02T03:04:05.678Z'],
  ])('reads %s of a hand edited row as %j', async (_name, stored, expected) => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { [decisionKeys.openedAt]: stored })]) });
    const rows = await listedRows(repo);
    expect(rows[0]?.['openedAt']).toBe(expected);
  });

  it.each([
    ['a group that is no word of the list', 'soon'],
    ['a group that is no text', 3],
    ['a group in capital letters', 'LATER'],
    ['the group now', requestGroups.now],
  ])('reads %s of a hand edited row as now', async (_name, stored) => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { [decisionKeys.group]: stored })]) });
    const rows = await listedRows(repo);
    expect(rows[0]?.['group']).toBe(requestGroups.now);
  });

  it.each([
    ['2030-01-02T03:04:05.678Z', '2030-01-02T03:04:05.678Z'],
    ['2030-01-02', null],
    [7, null],
    [undefined, null],
  ])('gives the change time %j of a row as %j, in the last key', async (stored, expected) => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { changed_at: stored })]) });
    const [row = {}] = await listedRows(repo);
    expect(row['changedAt']).toBe(expected);
    expect(Object.keys(row)).toEqual(['id', 'title', 'options', 'openedAt', 'group', 'kind', 'question', 'changedAt']);
  });

  it('reads the group later of a row', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { [decisionKeys.group]: requestGroups.later })]) });
    const rows = await listedRows(repo);
    expect(rows[0]?.['group']).toBe(requestGroups.later);
  });

  it('prints the text of a list with no open time and no group, so the table keeps its columns', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { [decisionKeys.openedAt]: '2030-01-02T03:04:05.678Z', [decisionKeys.group]: requestGroups.later })]) });
    expect(linesOf(await run(repo, { words: ['list'] })).slice(1).map((line) => line.split(/ {2,}/))).toEqual([['ID', 'TITLE', 'OPTIONS'], ['D-1', 'Request D-1', 'a']]);
  });
});

describe('request close', () => {
  const OPEN = (): Promise<BoardRepo> => boardNode({ waiting: waitingText([entry('D-1'), entry('D-2', { extra: { kept: true } })]) });

  it('takes the request off the waiting file, adds a log row that names no one who answered, and makes one commit of the two files', async () => {
    const repo = await OPEN();
    expect(linesOf(await run(repo, { words: ['close', 'D-2'] }))).toEqual(['Closed D-2: Request D-2']);
    expect(waitingOf(repo).items.map((item) => item['id'])).toEqual(['D-1']);
    expect(logOf(repo).rows).toEqual([{ item: 'D-2: Request D-2', decision: requestWords.closedDecision, date: '2030-01-02' }]);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.waiting, fileNames.decisionLog]]);
  });

  it('keeps the other requests and the other log rows as they are', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { extra: { kept: true } }), entry('D-2')]), decisionLog: logText([logRow('D-7')]) });
    valueOf(await run(repo, { words: ['close', 'D-2'] }));
    expect(waitingOf(repo).items).toEqual([entry('D-1', { extra: { kept: true } })]);
    expect(logOf(repo).rows[0]).toEqual(logRow('D-7'));
    expect(logOf(repo).rows).toHaveLength(2);
  });

  it('keeps the open time and the group of the other open requests', async () => {
    const kept = entry('D-1', { [decisionKeys.openedAt]: '2030-01-02T03:04:05.678Z', [decisionKeys.group]: requestGroups.later });
    const repo = await boardNode({ waiting: waitingText([kept, entry('D-2')]) });
    valueOf(await run(repo, { words: ['close', 'D-2'] }));
    expect(waitingOf(repo).items).toEqual([kept]);
    expect(await listedRows(repo)).toEqual([
      { id: 'D-1', title: 'Request D-1', options: ['a'], openedAt: '2030-01-02T03:04:05.678Z', group: requestGroups.later, kind: 'decision', question: 'A question?', changedAt: null },
    ]);
  });

  it('never gives the number of a closed request again', async () => {
    const repo = await boardNode();
    valueOf(await run(repo, ADD));
    valueOf(await run(repo, { words: ['close', 'D-1'] }));
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-2: Pick a plan']);
  });

  it('names no title in the log row for a request that has none', async () => {
    const repo = await boardNode({ waiting: waitingText([{ id: 'D-3' }]) });
    valueOf(await run(repo, { words: ['close', 'D-3'] }));
    expect(logOf(repo).rows[0]?.['item']).toBe('D-3');
  });

  it('prints the JSON document of a close', async () => {
    const repo = await OPEN();
    expect(valueOf(await run(repo, { words: ['close', 'D-1'] })).json).toEqual({
      schema: 'factory.request/v1',
      action: 'close',
      id: 'D-1',
      title: 'Request D-1',
      given_by: null,
    });
  });

  it.each([
    [undefined, {}, 'Given by: not stated'],
    ['coordinator', { given_by: 'coordinator' }, 'Given by: coordinator'],
    [' Ada Lovelace ', { given_by: 'Ada Lovelace' }, 'Given by: Ada Lovelace'],
    ['owner', { given_by: 'owner' }, 'Given by: owner'],
  ])('closes a request with a decision and the name %j, from a pane of any session', async (madeBy, key, note) => {
    const repo = await OPEN();
    const words = { words: ['close', 'D-2'], madeBy, decision: 'Use plan A' };
    const output = await runRequest(inPane(repo.deps, '%1'), { ...BASE, ...words }, recipes);
    expect(linesOf(output)).toEqual([`Closed D-2: Request D-2 (${note})`]);
    expect(logOf(repo).rows).toEqual([{ item: 'D-2: Request D-2', decision: 'Use plan A', date: '2030-01-02', ...key }]);
    expect(waitingOf(repo).items.map((item) => item['id'])).toEqual(['D-1']);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.waiting, fileNames.decisionLog]]);
  });

  it('prints the name in the JSON document of a close with a decision', async () => {
    const repo = await OPEN();
    expect(valueOf(await run(repo, { words: ['close', 'D-1'], madeBy: 'coordinator', decision: 'Yes' })).json).toEqual({
      schema: 'factory.request/v1',
      action: 'close',
      id: 'D-1',
      title: 'Request D-1',
      given_by: 'coordinator',
    });
  });

  it.each([
    ['an empty name', ' '],
    ['a name with a line break', 'Ada\nBob'],
    ['a name with a hidden character', 'A\u200bda'],
    ['a name of 101 characters', 'x'.repeat(101)],
  ])('refuses %s with exit 2 and writes nothing', async (_name, madeBy) => {
    const repo = await OPEN();
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await run(repo, { words: ['close', 'D-1'], madeBy, decision: 'Yes' }), 'usage', 'name of --made-by');
    expect((await run(repo, { words: ['close', 'D-1'], madeBy: 'x'.repeat(100), decision: 'Yes' })).ok).toBe(true);
  });

  it.each([['--relayed'], ['--relayed-by', 'ada']])('takes no flag %s', async (...flag) => {
    const repo = await OPEN();
    const sink = captureSink();
    expect(await runCli(['request', 'close', 'D-1', '--decision', 'Yes', ...flag, '--home', HOME], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain(flag[0]);
    expect(repo.commits).toEqual([]);
  });

  const fortyLines = `Start\n${'\n'.repeat(38)}${'x'.repeat(1956)}`;

  it('stores all 2000 characters and 40 lines of a decision', async () => {
    const repo = await OPEN();
    expect(fortyLines).toHaveLength(2000);
    expect((await run(repo, { words: ['close', 'D-1'], madeBy: 'coordinator', decision: fortyLines })).ok).toBe(true);
    expect(logOf(repo).rows[0]?.['decision']).toBe(fortyLines);
    expect(repo.commits).toHaveLength(1);
  });

  it.each([
    ['2001 characters', `${fortyLines}x`, 'longer than 2000 characters'],
    ['41 lines', fortyLines.replace('xx', 'x\n'), 'more than 40 lines'],
    ['a tab', '\tYes', 'control or hidden character'],
    ['a carriage return', 'Yes\r', 'control or hidden character'],
    ['a hidden character', 'Y\u200bes', 'control or hidden character'],
  ] as const)('refuses a decision with %s without a write', async (_name, decision, message) => {
    const repo = await OPEN();
    const before = new Map(repo.deps.files);
    const result = await run(repo, { words: ['close', 'D-1'], madeBy: 'coordinator', decision });
    expectRefusal(repo, before, result, 'usage', message);
  });

  it.each([
    ['an empty decision', ''],
  ])('refuses %s with exit 2, and changes no file', async (_name, decision) => {
    const repo = await OPEN();
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-1'], madeBy: 'coordinator', decision }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  const REFUSED: readonly (readonly [string, string, number])[] = [
    ['an id that the waiting file does not hold', 'D-9', 2],
    ['an id of a bad form', 'D-x', 2],
    ['an item id', 'B-1', 2],
  ];

  it.each(REFUSED)('refuses %s (%s) with exit %i, and changes no file', async (_name, id, code) => {
    const repo = await OPEN();
    const before = filesOf(repo);
    expect(exitCodeOf[errorOf(await run(repo, { words: ['close', id] })).kind]).toBe(code);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a request that the decision log holds already, because the log would hold its number twice', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-3')]), decisionLog: logText([logRow('D-3')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-3'] }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(fileNames.decisionLog);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('exits 1 with the remedy to upgrade for a board that has the old queue key, and writes nothing', async () => {
    const repo = await boardNode({ board: `${JSON.stringify({ queue: [], items: [] }, null, 2)}\n`, waiting: waitingText([entry('D-1')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-1'] }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toContain(commandText(commands.upgrade));
    expect(filesOf(repo)).toEqual(before);
  });
});

describe('request close with a decision', () => {
  it('closes an information request with options, and one with none', async () => {
    for (const extra of [{ kind: 'information' }, { kind: 'information', options: [] }]) {
      const repo = await boardNode({ waiting: waitingText([entry('D-2', extra)]) });
      expect((await run(repo, { words: ['close', 'D-2'], decision: 'Use plan A' })).ok).toBe(true);
      expect(logOf(repo).rows[0]).toMatchObject({ decision: 'Use plan A' });
      expect(repo.commits).toHaveLength(1);
    }
  });

  describe('the pin of the request', () => {
    const OPENED = '2030-01-01T00:00:00.000Z';
    const CHANGED = '2030-01-02T03:04:05.678Z';
    const versionNode = async (): Promise<BoardRepo> => {
      const repo = await boardNode({ waiting: `${waitingText([entry('D-1'), entry('D-2', { opened_at: OPENED, group: 'now' })])}\n` });
      repo.deps.seed(join(HOME, 'docs/plan.md'), '# Plan\n');
      return repo;
    };
    const CHANGES = [
      ['an update', { words: ['update', 'D-2'], title: 'New' }],
      ['a doc link', { words: ['doc', 'D-2', 'docs/plan.md'] }],
    ] as const;
    const close = (repo: BoardRepo, since: string | undefined, id = 'D-2') =>
      run(repo, { words: ['close', id], decision: 'Use plan A', madeBy: 'Ada', since });

    it.each(CHANGES)('takes the stored time after %s, and stores no time in the log row', async (_name, overrides) => {
      const repo = await versionNode();
      valueOf(await run(repo, overrides));
      valueOf(await close(repo, CHANGED));
      expect(Object.keys(logOf(repo).rows[0] ?? {})).toEqual(['item', 'decision', 'date', 'given_by']);
    });

    it.each(CHANGES)('stops an old time after %s with the command for the new text, and closes with no pin', async (_name, overrides) => {
      const repo = await versionNode();
      valueOf(await run(repo, overrides));
      const before = new Map(repo.deps.files);
      const error = errorOf(await close(repo, OPENED));
      expect(error).toEqual({
        kind: 'failure', message: `request D-2 changed at ${CHANGED}, after ${OPENED}`,
        hint: 'Run "factory request list" and read the request again. For the same answer, '
          + `run "factory request close D-2 --decision 'Use plan A' --made-by Ada --since ${CHANGED}".`,
      });
      expect(repo.deps.files).toEqual(before);
      valueOf(await close(repo, undefined));
      expect(repo.commits).toHaveLength(2);
    });

    it('takes the open time and each later time of a request that never changed, and each time of a request that holds none', async () => {
      for (const [since, id] of [[OPENED, 'D-2'], [CHANGED, 'D-2'], [OPENED, 'D-1']] as const) {
        const repo = await versionNode();
        valueOf(await close(repo, since, id));
        expect(repo.commits).toHaveLength(1);
      }
    });

    it.each(['', 'yesterday', '2030-01-02'])('refuses the time %j with exit 2 and writes nothing', async (since) => {
      const repo = await versionNode();
      const before = new Map(repo.deps.files);
      expectRefusal(repo, before, await close(repo, since), 'usage', '--since takes an exact time');
    });

    it('passes the time from the command line', async () => {
      const repo = await versionNode();
      valueOf(await run(repo, CHANGES[0][1]));
      const argv = (since: string) => ['request', 'close', 'D-2', '--decision', 'a', '--since', since, '--home', HOME];
      expect(await runCli(argv(OPENED), repo.deps, captureSink())).toBe(1);
      expect(await runCli(argv(CHANGED), repo.deps, captureSink())).toBe(0);
    });
  });
});

describe('request close: linked requests', () => {
  const point = 'merge';
  const rowLink = { point, board_item: 'B-1', ref: '12', head: LINK_HEAD };
  const linkedEntry = (changes: Partial<typeof rowLink> = {}) => {
    const link = { ...rowLink, ...changes };
    return entry('D-1', {
      fields: [
        { label: 'link point', text: link.point }, { label: 'link item', text: link.board_item },
        { label: 'link reference', text: link.ref }, { label: 'link head', text: link.head },
      ],
      options: [{ key: 'approve', text: 'Yes' }, { key: 'stop', text: 'No' }],
    });
  };
  const close = (repo: BoardRepo, change: Partial<RequestOptions> = {}) =>
    run(repo, { words: ['close', 'D-1'], decision: 'approve', ...change });

  it.each([
    [{ decision: undefined }, { decision: 'closed with no answer' }],
    [{}, { decision: 'approve' }],
    [{ madeBy: 'delegate', decision: 'Use plan A' }, { decision: 'Use plan A', given_by: 'delegate' }],
  ] as const)('copies the link of a request that this command added (%j)', async (change, settlement) => {
    const repo = await nodeWithItem();
    valueOf(await run(repo, LINKED_ADD));
    valueOf(await close(repo, change));
    expect(logOf(repo).rows).toEqual([{ item: 'D-1: Pick a plan', date: '2030-01-02', ...rowLink, ...settlement }]);
  });

  it('closes a request for each point of the recipe', async () => {
    const repo = await boardNode({ waiting: waitingText([linkedEntry({ point: 'release' })]) });
    valueOf(await close(repo));
    expect(logOf(repo).rows[0]).toMatchObject({ ...rowLink, point: 'release' });
  });

  const linkedFields = (count: number) => [
    { label: 'link point', text: point }, { label: 'link item', text: 'B-1' },
    { label: 'link reference', text: '12' }, { label: 'link head', text: LINK_HEAD },
    ...fieldsOfCount(count - 4),
  ];

  it('keeps the link when a plain close removes a request with 13 fields', async () => {
    const repo = await boardNode({ waiting: waitingText([{ ...linkedEntry(), fields: linkedFields(13) }]) });
    expect((await run(repo, { words: ['close', 'D-1'] })).ok).toBe(true);
    expect(logOf(repo).rows[0]).toMatchObject({ ...rowLink, decision: 'closed with no answer' });
    expect(waitingOf(repo).items).toEqual([]);
    expect(repo.commits).toHaveLength(1);
  });

  it.each([
    ['fields', { fields: linkedFields(13) }, 'at most 12 fields'],
    ['docs', { docs: docsOfCount(11) }, 'at most 10 docs'],
    ['field text', { fields: [...linkedFields(4), { label: 'Scope', text: 'x'.repeat(501) }] }, 'field text is longer than 500 characters'],
    ['option text', { options: [{ key: 'approve', text: 'x'.repeat(501) }, { key: 'stop', text: 'No' }] }, 'option text is longer than 500 characters'],
    ['reason', { options: [{ key: 'approve', text: 'Yes', why: 'x'.repeat(501) }, { key: 'stop', text: 'No' }] }, 'option reason is longer than 500 characters'],
  ] as const)('refuses to close a linked request that has an over-limit %s with a decision', async (_part, change, message) => {
    const repo = await boardNode({ waiting: `${waitingText([{ ...linkedEntry(), ...change }])}\n` });
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await close(repo), 'usage', message);
  });

  it('names the request and gives a recovery hint when its link is invalid', async () => {
    const repo = await boardNode({ waiting: waitingText([linkedEntry({ head: 'Private head' })]) });
    const before = filesOf(repo);
    expect(await close(repo)).toEqual({
      ok: false, error: {
        kind: 'failure', message: 'request "D-1": the request link has an invalid head',
        hint: 'Run "factory doctor" to check the board files. Check the recipe link rules. If necessary, restore a valid state from trusted history. A new request does not clear the invalid row.',
      },
    });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request doc', () => {
  const PATH = 'docs/plan.md';
  const OPEN = async (): Promise<BoardRepo> => {
    const repo = await boardNode({ waiting: waitingText([entry('D-1')]) });
    repo.deps.seed(join(HOME, PATH), '# Plan\n');
    return repo;
  };
  const link = (deps: FakeDeps, words: readonly string[] = ['doc', 'D-1', PATH]): Promise<CliResult<CommandOutput>> =>
    runRequest(deps, { ...BASE, words }, recipes);

  it('links once, from no pane and from the pane of a worker, and makes no commit on a repeat', async () => {
    const repo = await OPEN();
    const result = await link(repo.deps);
    expect(result).toMatchObject({ ok: true });
    expect(plainText(valueOf(result)).trimEnd()).toBe('Linked docs/plan.md to D-1.');
    expect(valueOf(result).json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', path: PATH, changed: true });
    expect(waitingOf(repo).items[0]?.['docs']).toEqual([PATH]);
    expect(repo.commits).toHaveLength(1);
    expect(repo.commits[0]?.staged).toEqual([fileNames.waiting]);
    expect(repo.commits[0]?.message).toContain('D-1');
    expect(repo.commits[0]?.message).not.toContain(PATH);
    const repeated = valueOf(await link(inPane(repo.deps, '%1')));
    expect(plainText(repeated).trimEnd()).toBe('Already linked docs/plan.md to D-1.');
    expect(repeated.json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', path: PATH, changed: false });
    expect(repo.commits).toHaveLength(1);
  });

  it('keeps an old stored file name with a colon next to a new web link', async () => {
    const path = 'guide:plan.md';
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { docs: [path] })]) });
    repo.deps.seed(join(HOME, path), '# Plan\n');
    const page = 'https://example.test/guide';
    expect((await link(repo.deps, ['doc', 'D-1', page])).ok).toBe(true);
    expect(waitingOf(repo).items[0]?.['docs']).toEqual([path, page]);
    expect(repo.commits).toHaveLength(1);
  });

  it.each([['doc'], ['doc', 'D-1'], ['doc', 'D-1', PATH, PATH]].map((words) => [words] as const))('refuses the wrong number of words %j before a file read', async (words) => {
    const repo = await OPEN();
    const touched: string[] = [];
    const result = await link(withFsWatch(repo.deps, (_method, path) => touched.push(path)), words);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(touched).toEqual([]);
  });

  it('refuses an unknown request with exit 2 and no change', async () => {
    const repo = await OPEN();
    const before = filesOf(repo);
    expect(await link(repo.deps, ['doc', 'D-9', PATH])).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it.each(['FACTORY.LOCAL.YAML', '.hidden/plan.md'])('gives the correct retry hint for refused path %s on add and link', async (path) => {
    const repo = await OPEN();
    const before = filesOf(repo);
    const results = [
      ['factory request add', await run(repo, { ...ADD, docs: [path] })],
      ['factory request doc', await link(repo.deps, ['doc', 'D-1', path])],
    ] as const;
    for (const [command, result] of results) {
      const error = errorOf(result);
      expect(exitCodeOf[error.kind]).toBe(4);
      expect(error.hint).toBe(`Link a file whose path has no part that starts with a dot. Do not link the factory.local.yaml of the factory folder. Then run "${command}" again with that file.`);
    }
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    ['docs/missing.md', 'usage'], ['../outside.md', 'usage'],
    ['FACTORY.LOCAL.YAML', 'safety'], ['.hidden/plan.md', 'safety'],
  ])('uses the doc path rule for %s on add and link', async (path, kind) => {
    const repo = await OPEN();
    const before = filesOf(repo);
    expect(await run(repo, { ...ADD, docs: [path] })).toMatchObject({ ok: false, error: { kind } });
    expect(await link(repo.deps, ['doc', 'D-1', path])).toMatchObject({ ok: false, error: { kind } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request log', () => {
  const run = (repo: BoardRepo, overrides: Partial<RequestOptions> = {}): Promise<CliResult<CommandOutput>> =>
    runRequest(repo.deps, { ...BASE, ...LOG, ...overrides }, recipes);

  it('writes one log row with the next number over the waiting file and the log, in one commit of the log', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-3')]), decisionLog: logText([logRow('D-9')]) });
    const waitingBefore = repo.textOf(fileNames.waiting);
    expect(linesOf(await run(repo))).toEqual(['Logged D-10: Pick a plan (Given by: coordinator)']);
    expect(logOf(repo).rows).toEqual([logRow('D-9'), { item: 'D-10: Pick a plan', decision: 'Use plan A', date: '2030-01-02', given_by: 'coordinator' }]);
    expect(repo.textOf(fileNames.waiting)).toBe(waitingBefore);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.decisionLog]]);
  });

  it('writes no name when none is given', async () => {
    const repo = await boardNode();
    const output = await run(repo, { madeBy: undefined });
    expect(linesOf(output)).toEqual(['Logged D-1: Pick a plan (Given by: not stated)']);
    expect(valueOf(output).json['given_by']).toBeNull();
    expect(logOf(repo).rows).toEqual([{ item: 'D-1: Pick a plan', decision: 'Use plan A', date: '2030-01-02' }]);
  });

  it('adds no waiting entry, and the next request takes the number after the logged one', async () => {
    const repo = await boardNode();
    valueOf(await run(repo));
    expect(waitingOf(repo).items).toEqual([]);
    expect(linesOf(await runRequest(repo.deps, { ...BASE, ...ADD }, recipes))).toEqual(['Added D-2: Pick a plan']);
  });

  it('prints the JSON document of a logged decision', async () => {
    const repo = await boardNode();
    expect(valueOf(await run(repo)).json).toEqual({ schema: 'factory.request/v1', action: 'log', id: 'D-1', title: 'Pick a plan', given_by: 'coordinator' });
  });

  it.each([
    ['an empty name', { madeBy: ' ' }],
    ['an empty title', { title: ' ' }],
    ['a title with a line break', { title: 'Two\nlines' }],
    ['a title of more than the most characters', { title: 'x'.repeat(boardTextLimits.maxTitleChars + 1) }],
    ['an empty decision', { decision: '' }],
    ['a decision of more than the most characters', { decision: 'x'.repeat(2001) }],
  ] as const)('refuses %s with exit 2, and changes no file', async (_name, overrides) => {
    const repo = await boardNode();
    const before = filesOf(repo);
    expect(exitCodeOf[errorOf(await run(repo, overrides)).kind]).toBe(2);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request with a hosted tracker kind', () => {
  const hosted = async (): Promise<BoardRepo> => {
    const base = sampleConfigWithBoard();
    const config = { ...base, core: { ...base.core, tracker: { kind: 'jira' as const, items: 'ACME', decisions: 'ACME-DEC', watch_interval: '5m' } } };
    return boardNode({ config, waiting: waitingText([entry('D-1')]), board: boardText() });
  };

  it.each([
    ['add', ADD],
    ['close', { words: ['close', 'D-1'] }],
    ['close with a decision', { words: ['close', 'D-1'], decision: 'Yes' }],
    ['doc', { words: ['doc', 'D-1', 'docs/plan.md'] }],
    ['log', LOG],
    ['update', { words: ['update', 'D-1'], title: 'New' }],
    ['rank', { words: ['rank', 'D-1'], last: true }],
  ] as const)('refuses request %s with exit 4 and writes nothing, and request list still works', async (_name, overrides) => {
    const repo = await hosted();
    const before = filesOf(repo);
    const error = errorOf(await run(repo, overrides));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('FAC-M3 (provider plugin)');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
    expect(linesOf(await run(repo, { words: ['list'] }))[0]).toBe('1 open request.');
  });
});

describe('request: the JSON document of an add', () => {
  it('prints the schema, the action, the number and the title', async () => {
    const repo = await boardNode();
    expect(valueOf(await run(repo, ADD)).json).toEqual({ schema: 'factory.request/v1', action: 'add', id: 'D-1', title: 'Pick a plan' });
  });
});
