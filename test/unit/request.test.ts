import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { answeredRequestOf } from '../../src/board/requests.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { commandTable, parseFlags, renderCommandHelp } from '../../src/cli/table.js';
import { runDecide } from '../../src/commands/decide.js';
import { runDecideRead } from '../../src/commands/decide-read.js';
import { runRequest, type RequestOptions } from '../../src/commands/request.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { recordGuards } from '../../src/core/guard-records.js';
import { recordDelegation } from '../../src/core/owner-record.js';
import { requestHashOf } from '../../src/core/request-hash.js';
import { ok } from '../../src/core/result.js';
import {
  boardTextLimits,
  commandLines,
  commands,
  commandText,
  decisionKeys,
  dirs,
  files as fileNames,
  guardIds,
  program,
  relayedMarker,
  requestGroups,
  requestWords,
} from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { layoutOf } from '../../src/state/layout.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { registerRoot, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { HOME } from '../helpers/guard-fixture.js';
import { FOLDER_ORIGINS, GUARD_STORE, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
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
  decider: undefined,
  decision: undefined,
  relayed: false,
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
  decider: 'coordinator',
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

const STORE_PATH = join('/state', program, fileNames.ownerDecisions);

/** A record of the owner decision file for the fake node: the node id of the sample config and the root of the board fixture. */
const storedRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  node: 'demo',
  root: HOME,
  id: 'D-1',
  option: 'a',
  hash: 'a'.repeat(64),
  at: '2030-01-02T03:04:05.678Z',
  ...overrides,
});

const storeText = (records: readonly Record<string, unknown>[]): string => `${JSON.stringify({ schema: 1, records }, null, 2)}\n`;

/** A fake node with the text of the owner decision file in place. */
const nodeWithStore = async (store: string, setup: Parameters<typeof boardNode>[0] = {}): Promise<BoardRepo> => {
  const repo = await boardNode(setup);
  repo.deps.seed(STORE_PATH, store);
  return repo;
};

describe('request add', () => {
  it.each<Partial<RequestOptions>>([
    { fields: ['Worker to free=alpha'] },
    { fields: ['  WORKER\tTO  FREE =alpha'] },
    { title: 'Free the worker alpha' },
    { title: `  FREE  THE WORKER${String.fromCodePoint(0x00a0)}alpha ` },
    { title: 'Free the worker' },
  ])('refuses the reserved free form before it reads the board: %j', async (overrides) => {
    const repo = await boardNode();
    const touched: string[] = [];
    const deps = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    const result = await runRequest(deps, { ...BASE, ...ADD, ...overrides }, recipes);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage', hint: 'The --ask-owner form of dismiss opens this request.' } });
    expect(touched).toEqual([]);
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
    const output = valueOf(await run(repo, { words: ['close', 'D-1'], decider: 'delegate', decision: 'Use plan A' }));
    expect(output.json['decider']).toBe('delegate');
    expect(logOf(repo).rows[0]).toMatchObject({ decider: 'delegate', decision: 'Use plan A' });
    expect(logOf(repo).rows[0]).not.toHaveProperty('by');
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
    expectRefusal(repo, before, await run(repo, { words: ['close', 'D-1'], decider: 'coordinator', decision: 'Use a plan' }), 'usage', 'at most 9 options');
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
    const result = await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['doc', 'D-1', path] }, recipes);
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
    const result = await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['doc', 'D-1', path] }, recipes);
    expectRefusal(repo, before, result, 'failure', 'field text is longer than 500 characters');
  });

  it('closes a stored request with a decision when only the total size is over the limit', async () => {
    const repo = await boardNode({ waiting: waitingText([largeEntry(49153)]) });
    expect((await run(repo, { words: ['close', 'D-1'], decider: 'coordinator', decision: 'Use the plan' })).ok).toBe(true);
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
  it('stores the link fields first and includes them in the decision block and hash', async () => {
    const repo = await nodeWithItem();
    const result = await run(repo, { ...LINKED_ADD, fields: ['Scope=Web', 'Cost=Small'] });
    expect(result).toMatchObject({ ok: true });
    const fields = [
      { label: 'link point', text: recipes[0].recordCheck?.point }, { label: 'link item', text: 'B-1' },
      { label: 'link reference', text: '12' }, { label: 'link head', text: LINK_HEAD },
      { label: 'Scope', text: 'Web' }, { label: 'Cost', text: 'Small' },
    ];
    expect(waitingOf(repo).items[0]?.['fields']).toEqual(fields);

    repo.deps.seedDir(join(layoutOf(HOME).stateDir, dirs.profile));
    const terminal = { ...repo.deps, stdinIsTTY: true, stdoutIsTTY: true, prompt: async () => ok('y') };
    valueOf(await runDecide(terminal, { home: HOME, words: ['D-1', 'approve'], note: undefined, json: false }, recipes));
    const block = repo.deps.written.join('');
    for (const { label, text } of fields) expect(block).toContain(`"${label}": ${text}`);
    const request = logOf(repo).rows[0]?.['request'];
    expect(typeof request).toBe('string');
    if (typeof request !== 'string') return;
    expect(answeredRequestOf(request)).toMatchObject({ ok: true, value: { fields } });
    const store: unknown = JSON.parse(valueOf(await repo.deps.fs.readText(STORE_PATH)));
    expect(store).toMatchObject({ records: [{ hash: requestHashOf(request) }] });
  });

  it.each([
    ['missing item', { item: undefined }, 'go together'],
    ['missing reference', { ref: undefined }, 'go together'],
    ['missing head', { head: undefined }, 'go together'],
    ['invalid item id', { item: 'not-an-id' }, 'not an item id'],
    ['missing option', { options: ['approve=Yes'] }, 'approve and stop'],
    ['extra option', { options: ['approve=Yes', 'stop=No', 'wait=Later'] }, 'approve and stop'],
    ['other option', { options: ['approve=Yes', 'other=No'] }, 'approve and stop'],
    ['duplicate option', { options: ['approve=Yes', 'approve=Yes again'] }, 'approve and stop'],
  ] as const)('refuses %s before any file access', async (_name, change, message) => {
    const repo = await nodeWithItem();
    const touched: string[] = [];
    const deps = withFsWatch(repo.deps, (method) => touched.push(method));
    const result = await runRequest(deps, { ...BASE, ...LINKED_ADD, ...change }, recipes);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining(message) } });
    expect(touched).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    ['an invalid head', { head: '123' }, itemRecord('B-1'), recipes],
    ['an invalid reference', { ref: 'abc' }, itemRecord('B-1'), recipes],
    ['an unknown item', {}, itemRecord('B-2'), recipes],
    ['a closed item', {}, itemRecord('B-1', { status: 'done' }), recipes],
    ['a recipe with no record check', {}, itemRecord('B-1'), [{ ...recipes[0], recordCheck: undefined }]],
  ] as const)('refuses %s with no write', async (_name, change, item, registry) => {
    const repo = await nodeWithItem(item);
    const before = filesOf(repo);
    const touched: string[] = [];
    const deps = withFsWatch(repo.deps, (method) => touched.push(method));
    const result = await runRequest(deps, { ...BASE, ...LINKED_ADD, ...change }, registry);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(touched).not.toContain('writeTextExclusive');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it.each(['LINK POINT', 'link ITEM', 'Link Reference', ' link head '])('refuses the reserved free label %j', async (label) => {
    const repo = await nodeWithItem();
    const before = filesOf(repo);
    const result = await run(repo, { ...ADD, fields: [`${label}=text`] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining('reserved') } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request add: the owner decision file', () => {
  it('takes the number after the highest D-n of the decision records of this node and this root', async () => {
    const store = storeText([
      storedRecord({ id: 'D-6' }),
      storedRecord({ id: 'D-20', node: 'other' }),
      storedRecord({ id: 'D-30', root: '/h/other' }),
    ]);
    const repo = await nodeWithStore(store, { waiting: waitingText([entry('D-2')]) });
    expect(linesOf(await run(repo, ADD))).toEqual(['Added D-7: Pick a plan']);
    expect(waitingOf(repo).items.map((item) => item['id'])).toEqual(['D-2', 'D-7']);
  });

  it('exits 1, names the decision file and writes nothing when the decision file cannot be read', async () => {
    const repo = await nodeWithStore('not json');
    const before = filesOf(repo);
    const error = errorOf(await run(repo, ADD));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(STORE_PATH);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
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
    ['close with a decider and no decision', { words: ['close', 'D-1'], decider: 'coordinator' }, 'go together'],
    ['close with a decision and no decider', { words: ['close', 'D-1'], decision: 'Yes' }, 'go together'],
    ['add with the decider flag', { ...ADD, decider: 'coordinator' }, '--made-by is not for'],
    ['list with the decision flag', { words: ['list'], decision: 'Yes' }, '--decision is not for'],
    ['list with an argument', { words: ['list', 'D-1'] }, 'takes no argument'],
    ['list with the question flag', { words: ['list'], question: 'Why?' }, '--question is not for'],
    ['list with the recommend flag', { words: ['list'], recommend: 'a' }, '--recommend is not for'],
    ['close with the relayed flag and a decider', { words: ['close', 'D-1'], relayed: true, decider: 'coordinator', decision: 'Yes' }, '--relayed takes no --made-by'],
    ['close with the relayed flag and no decision', { words: ['close', 'D-1'], relayed: true }, '--relayed needs --decision'],
    ['add with the relayed flag', { ...ADD, relayed: true }, '--relayed is not for'],
    ['list with the relayed flag', { words: ['list'], relayed: true }, '--relayed is not for'],
    ['log with the relayed flag and a decider', { ...LOG, relayed: true }, '--relayed takes no --made-by'],
    ['log with the relayed flag and no decision', { ...LOG, relayed: true, decider: undefined, decision: undefined }, '--relayed needs --decision'],
    ['log with the relayed flag and no title', { ...LOG, relayed: true, decider: undefined, title: undefined }, '--title'],
    ['log with the relayed flag and the since flag', { ...LOG, relayed: true, decider: undefined, since: '2030-01-02T03:04:05.678Z' }, '--since is not for'],
    ['log with a name and a decider, and no relayed flag', { ...LOG, relayedBy: 'session-2' }, '--relayed-by needs --relayed'],
    ['close with a name and no answer', { words: ['close', 'D-1'], relayedBy: 'session-2' }, '--relayed-by needs --relayed'],
    ['close with a name and a decider', { words: ['close', 'D-1'], relayedBy: 'session-2', decider: 'delegate', decision: 'Yes' }, '--relayed-by needs --relayed'],
    ['add with a name', { ...ADD, relayedBy: 'session-2' }, '--relayed-by is not for'],
    ['doc with a name', { words: ['doc', 'D-1', 'docs/plan.md'], relayedBy: 'session-2' }, '--relayed-by is not for'],
    ['list with the later flag', { words: ['list'], later: true }, '--later is not for'],
    ['close with the later flag', { words: ['close', 'D-1'], later: true }, '--later is not for'],
    ['close with the relayed flag and the later flag', { words: ['close', 'D-1'], relayed: true, decision: 'Yes', later: true }, '--later is not for'],
    ['log with the later flag', { ...LOG, later: true }, '--later is not for'],
    ['log with no title', { ...LOG, title: undefined }, '--title'],
    ['log with no decider and no decision', { ...LOG, decider: undefined, decision: undefined }, '--made-by'],
    ['log with a decider and no decision', { ...LOG, decision: undefined }, 'go together'],
    ['log with an argument', { ...LOG, words: ['log', 'D-1'] }, 'takes no argument'],
    ['log with the question flag', { ...LOG, question: 'Why?' }, '--question is not for'],
    ['log with the since flag', { ...LOG, since: '2030-01-02T03:04:05.678Z' }, '--since is not for'],
    ['close with the since flag and no answer', { words: ['close', 'D-1'], since: '2030-01-02T03:04:05.678Z' }, '--since needs --relayed'],
    ['close with the since flag and a decider', { words: ['close', 'D-1'], since: '2030-01-02T03:04:05.678Z', decider: 'delegate', decision: 'Yes' }, '--since needs --relayed'],
    ['close with the title flag and the relayed flag', { words: ['close', 'D-1'], relayed: true, decision: 'Yes', title: 'Other' }, '--title is not for'],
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
    ['--made-by', { decider: 'coordinator' }],
    ['--decision', { decision: 'Yes' }],
    ['--relayed', { relayed: true }],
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
    expect(text).toContain('pane of the coordinator');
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
      decider: null,
    });
  });

  it.each(['coordinator', 'delegate'])('closes a request with the decision of the %s: the row names the decider and has no owner key', async (decider) => {
    const repo = await OPEN();
    const lines = linesOf(await run(repo, { words: ['close', 'D-2'], decider, decision: 'Use plan A' }));
    expect(lines).toEqual([`Closed D-2: Request D-2 (decided by the ${decider}, no owner authority)`]);
    const row = logOf(repo).rows[0] ?? {};
    expect(row).toEqual({ item: 'D-2: Request D-2', decision: 'Use plan A', date: '2030-01-02', decider });
    expect(row).not.toHaveProperty('by');
    expect(waitingOf(repo).items.map((item) => item['id'])).toEqual(['D-1']);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.waiting, fileNames.decisionLog]]);
  });

  it('prints the decider in the JSON document of a close with a decision', async () => {
    const repo = await OPEN();
    expect(valueOf(await run(repo, { words: ['close', 'D-1'], decider: 'coordinator', decision: 'Yes' })).json).toEqual({
      schema: 'factory.request/v1',
      action: 'close',
      id: 'D-1',
      title: 'Request D-1',
      decider: 'coordinator',
    });
  });

  it('refuses the owner as a decider with exit 2, names decide, and touches no file', async () => {
    const repo = await OPEN();
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    const error = errorOf(await runRequest(watched, { ...BASE, words: ['close', 'D-1'], decider: 'owner', decision: 'Yes' }, recipes));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('coordinator or delegate');
    expect(error.hint).toContain(commandText(commands.decide));
    expect(touched).toEqual([]);
  });

  const fortyLines = `Start\n${'\n'.repeat(38)}${'x'.repeat(1956)}`;

  it('stores all 2000 characters and 40 lines of a decision', async () => {
    const repo = await OPEN();
    expect(fortyLines).toHaveLength(2000);
    expect((await run(repo, { words: ['close', 'D-1'], decider: 'coordinator', decision: fortyLines })).ok).toBe(true);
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
    const result = await run(repo, { words: ['close', 'D-1'], decider: 'coordinator', decision });
    expectRefusal(repo, before, result, 'usage', message);
  });

  it.each([
    ['an empty decision', ''],
  ])('refuses %s with exit 2, and changes no file', async (_name, decision) => {
    const repo = await OPEN();
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-1'], decider: 'coordinator', decision }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a close with a decision for a request that the owner answered, as a close with no answer', async () => {
    const repo = await nodeWithStore(storeText([storedRecord({ id: 'D-2' })]), { waiting: waitingText([entry('D-1'), entry('D-2')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-2'], decider: 'delegate', decision: 'No' }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toContain(commandText(commands.decide));
    expect(filesOf(repo)).toEqual(before);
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

  it('exits 1, says that the owner answered, names decide and writes nothing for a request that has a decision record', async () => {
    const repo = await nodeWithStore(storeText([storedRecord({ id: 'D-2' })]), { waiting: waitingText([entry('D-1'), entry('D-2')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-2'] }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('answered');
    expect(error.hint).toContain(commandText(commands.decide));
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('closes a request that has no record when the store holds the record of another request', async () => {
    const repo = await nodeWithStore(storeText([storedRecord({ id: 'D-2' })]), { waiting: waitingText([entry('D-1'), entry('D-2')]) });
    expect(linesOf(await run(repo, { words: ['close', 'D-1'] }))).toEqual(['Closed D-1: Request D-1']);
  });

  it('exits 1, names the decision file and writes nothing when the decision file cannot be read', async () => {
    const repo = await nodeWithStore('not json', { waiting: waitingText([entry('D-1')]) });
    const before = filesOf(repo);
    const error = errorOf(await run(repo, { words: ['close', 'D-1'] }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(STORE_PATH);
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

describe('request close --relayed', () => {
  const OPEN = (): Promise<BoardRepo> => boardNode({ waiting: waitingText([entry('D-1'), entry('D-2')]) });
  const RELAY: Partial<RequestOptions> = { words: ['close', 'D-2'], relayed: true, decision: 'Use plan A' };
  const relay = (deps: FakeDeps, overrides: Partial<RequestOptions> = {}): Promise<CliResult<CommandOutput>> =>
    runRequest(deps, { ...BASE, ...RELAY, ...overrides }, recipes);
  const pathsOf = (repo: BoardRepo): string[] => [...repo.deps.files.keys()].sort();

  it('closes the request from the pane of the coordinator: the row names the coordinator and the relay, and holds no owner key', async () => {
    const repo = await OPEN();
    const pathsBefore = pathsOf(repo);
    const output = valueOf(await relay(inPane(repo.deps, '%0')));
    expect(plainText(output).trimEnd()).toBe(`Closed D-2: Request D-2 (${relayedMarker})`);
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'close', id: 'D-2', title: 'Request D-2', decider: 'coordinator', relayed: true });
    const row = logOf(repo).rows[0] ?? {};
    expect(row).toEqual({ item: 'D-2: Request D-2', decision: 'Use plan A', date: '2030-01-02', decider: 'coordinator', relayed: relayedMarker });
    expect(row).not.toHaveProperty('by');
    expect(waitingOf(repo).items.map((item) => item['id'])).toEqual(['D-1']);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.waiting, fileNames.decisionLog]]);
    expect(pathsOf(repo)).toEqual(pathsBefore);
  });

  it('refuses a relay of an information request without options', async () => {
    const waiting = `${waitingText([entry('D-2', { kind: 'information', options: [] })])}\n`;
    const repo = await boardNode({ waiting });
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await relay(inPane(repo.deps, '%0')), 'usage', 'nothing to decide');
  });

  it('relays an information request that has an option', async () => {
    const repo = await boardNode({ waiting: waitingText([entry('D-2', { kind: 'information' })]) });
    expect((await relay(inPane(repo.deps, '%0'))).ok).toBe(true);
    expect(logOf(repo).rows[0]).toMatchObject({ decision: 'Use plan A', decider: 'coordinator' });
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses a caller in the pane of a worker with exit 2, does not repeat the decision in the refusal, and changes no file', async () => {
    const repo = await OPEN();
    const before = filesOf(repo);
    const error = errorOf(await relay(inPane(repo.deps, '%1'), { decision: 'PRIVATE-TEXT' }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.hint).toContain(`${commandText(commandLines.requestClose)} D-2 --relayed`);
    expect(`${error.message} ${error.hint ?? ''}`).not.toContain('PRIVATE-TEXT');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a caller outside tmux with exit 2, and changes no file', async () => {
    const repo = await OPEN();
    const before = filesOf(repo);
    expect(exitCodeOf[errorOf(await relay(repo.deps)).kind]).toBe(2);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses an id of a bad form with exit 2 before the caller rule runs a tmux call', async () => {
    const repo = await OPEN();
    const tmuxCalls: (readonly string[])[] = [];
    expect(exitCodeOf[errorOf(await relay(inPane(repo.deps, '%0', tmuxCalls), { words: ['close', 'D-x\ny'] })).kind]).toBe(2);
    expect(tmuxCalls).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a request that the owner answered, as a close from the coordinator does', async () => {
    const repo = await nodeWithStore(storeText([storedRecord({ id: 'D-2' })]), { waiting: waitingText([entry('D-1'), entry('D-2')]) });
    const before = filesOf(repo);
    const error = errorOf(await relay(inPane(repo.deps, '%0')));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toContain(commandText(commands.decide));
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  describe('the version of the request', () => {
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
    const change = async (repo: BoardRepo, overrides: Partial<RequestOptions>): Promise<void> => {
      valueOf(await runRequest(inPane(repo.deps, '%0'), { ...BASE, ...overrides }, recipes));
    };
    const expectNoRelay = async (repo: BoardRepo, since: string | undefined, kind: 'usage' | 'failure', message: string): Promise<CliError> => {
      const before = new Map(repo.deps.files);
      const commits = repo.commits.length;
      const error = errorOf(await relay(inPane(repo.deps, '%0'), { since }));
      expect(error).toMatchObject({ kind, message });
      expect(repo.deps.files).toEqual(before);
      expect(repo.commits).toHaveLength(commits);
      return error;
    };

    it.each(CHANGES)('takes the stored time after %s, and stores no time in the log row', async (_name, overrides) => {
      const repo = await versionNode();
      await change(repo, overrides);
      valueOf(await relay(inPane(repo.deps, '%0'), { since: CHANGED }));
      expect(Object.keys(logOf(repo).rows[0] ?? {})).toEqual(['item', 'decision', 'date', 'decider', 'relayed']);
    });

    it.each(CHANGES)('stops an old time with exit 1 and a relay with no time with exit 2 after %s', async (_name, overrides) => {
      const repo = await versionNode();
      await change(repo, overrides);
      const old = await expectNoRelay(repo, OPENED, 'failure', 'request D-2 is not the version of --since "2030-01-01T00:00:00.000Z"');
      expect(old.hint).toBe('Run "factory request list --json" and read the request again. If the owner answered this text, give its "changedAt" to --since, or its "openedAt" if it never changed.');
      await expectNoRelay(repo, undefined, 'usage', 'request D-2 changed after it was added, so a relay needs --since STAMP');
    });

    it('compares the open time of a request that never changed, and needs no time for it', async () => {
      const repo = await versionNode();
      await expectNoRelay(repo, CHANGED, 'failure', 'request D-2 is not the version of --since "2030-01-02T03:04:05.678Z"');
      await expectNoRelay(repo, '', 'failure', 'request D-2 is not the version of --since ""');
      valueOf(await relay(inPane(repo.deps, '%0'), { since: OPENED }));
      const other = await versionNode();
      valueOf(await relay(inPane(other.deps, '%0')));
      expect([repo.commits.length, other.commits.length]).toEqual([1, 1]);
    });

    it('stops a time for a request that holds none', async () => {
      const repo = await versionNode();
      const before = filesOf(repo);
      const error = errorOf(await relay(inPane(repo.deps, '%0'), { words: ['close', 'D-1'], since: OPENED }));
      expect(error).toEqual({
        kind: 'failure', message: 'request D-1 holds no time', hint: 'Run "factory request close D-1 --relayed --decision TEXT" with no --since.',
      });
      expect(filesOf(repo)).toEqual(before);
    });

    it('names the time flag, and not the typed time, in the refusal of another pane', async () => {
      const repo = await versionNode();
      const error = errorOf(await relay(inPane(repo.deps, '%1'), { since: 'PRIVATE-TEXT' }));
      expect(exitCodeOf[error.kind]).toBe(2);
      expect(error.hint).toContain('factory request close D-2 --relayed --since STAMP --decision TEXT');
      expect(JSON.stringify(error)).not.toContain('PRIVATE-TEXT');
      expect(repo.commits).toEqual([]);
    });

    it('passes the time from the command line', async () => {
      const repo = await versionNode();
      await change(repo, CHANGES[0][1]);
      const argv = (since: string) => ['request', 'close', 'D-2', '--relayed', '--decision', 'a', '--since', since, '--home', HOME];
      expect(await runCli(argv(OPENED), inPane(repo.deps, '%0'), captureSink())).toBe(1);
      expect(await runCli(argv(CHANGED), inPane(repo.deps, '%0'), captureSink())).toBe(0);
    });
  });

  it('refuses a request that is not in the waiting file with exit 2, and changes no file', async () => {
    const repo = await OPEN();
    const before = filesOf(repo);
    expect(exitCodeOf[errorOf(await relay(inPane(repo.deps, '%0'), { words: ['close', 'D-9'] })).kind]).toBe(2);
    expect(filesOf(repo)).toEqual(before);
  });
});

describe('request close: approval links', () => {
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
  const close = (repo: BoardRepo, change: Partial<RequestOptions> = {}, pane = '%0') => runRequest(inPane(repo.deps, pane), {
    ...BASE, words: ['close', 'D-1'], relayed: true, decision: 'approve', ...change,
  }, recipes);

  it.each(FOLDER_ORIGINS)('keeps a relay in the coordinator pane with both caller and owner checks off in %s', async (_folder, origin) => {
    const off = [guardIds.sessionChecks, guardIds.ownerGo];
    const config = withGuardsOff(sampleConfigWithBoard(), off);
    const repo = await boardNode({ config, waiting: waitingText([linkedEntry()]) });
    registerRoot(repo.deps, HOME, config.core.node.id, [], origin);
    repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
    const before = filesOf(repo);
    const sink = captureSink();
    const code = await runCli(['request', 'close', 'D-1', '--relayed', '--decision', 'approve', '--home', HOME], inPane(repo.deps, '%1'), sink);
    expect(code).toBe(2);
    expect(sink.errors.join('')).toContain('the caller is in the pane %1');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a linked relay outside the coordinator pane without a write', async () => {
    const repo = await boardNode({ waiting: waitingText([linkedEntry()]) });
    const before = filesOf(repo);
    const result = await close(repo, {}, '%1');

    expect({
      exitCode: result.ok ? 0 : exitCodeOf[result.error.kind],
      message: result.ok ? undefined : result.error.message,
      files: filesOf(repo),
      commits: repo.commits,
    }).toEqual({
      exitCode: 2,
      message: 'the caller is in the pane %1, but the pane of the coordinator is %0',
      files: before,
      commits: [],
    });
  });

  it.each(['approve', 'stop'])('copies the link for a relay of %s and reports no owner proof', async (decision) => {
    const repo = await nodeWithItem();
    valueOf(await run(repo, LINKED_ADD));
    expect(await close(repo, { decision })).toMatchObject({ ok: true });
    expect(logOf(repo).rows).toEqual([{
      item: 'D-1: Pick a plan', decision, date: '2030-01-02', decider: 'coordinator', relayed: relayedMarker, ...rowLink,
    }]);
    const read = await runDecideRead(repo.deps, { home: HOME, words: ['D-1'], note: undefined }, recipes);
    expect(read).toMatchObject({ ok: true, value: { failed: true, json: {
      ...rowLink, proof: 'relayed', option: null, decider: 'coordinator', reason: expect.stringContaining('no owner proof'),
    } } });
  });

  it.each([
    [{ relayed: false, decision: undefined }, { decision: 'closed with no answer' }],
    [{ relayed: false, decider: 'delegate', decision: 'Use plan A' }, { decision: 'Use plan A', decider: 'delegate' }],
  ] as const)('copies the link for a close without relay (%j)', async (change, settlement) => {
    const repo = await boardNode({ waiting: waitingText([linkedEntry()]) });
    expect(await close(repo, change)).toMatchObject({ ok: true });
    expect(logOf(repo).rows).toEqual([{ item: 'D-1: Request D-1', date: '2030-01-02', ...rowLink, ...settlement }]);
  });

  const linkedFields = (count: number) => [
    { label: 'link point', text: point }, { label: 'link item', text: 'B-1' },
    { label: 'link reference', text: '12' }, { label: 'link head', text: LINK_HEAD },
    ...fieldsOfCount(count - 4),
  ];

  it('keeps the approval link when a plain close removes a request with 13 fields', async () => {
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
  ] as const)('refuses to relay a linked request with over-limit %s', async (_part, change, message) => {
    const repo = await boardNode({ waiting: `${waitingText([{ ...linkedEntry(), ...change }])}\n` });
    const before = new Map(repo.deps.files);
    expectRefusal(repo, before, await close(repo), 'usage', message);
  });

  it.each([
    ['an option with a line feed', {}, 'approve\n', 'usage', 'option key'],
    ['an option with a space', {}, ' approve', 'usage', 'option key'],
    ['a point outside the relay scope', { point: 'release' }, 'approve', 'usage', 'approval point'],
    ['an option label', {}, 'Yes', 'usage', 'option key'],
    ['an option in a different letter case', {}, 'APPROVE', 'usage', 'option key'],
  ] as const)('refuses %s and changes no file', async (_name, linkChange, decision, kind, message) => {
    const repo = await boardNode({ waiting: waitingText([linkedEntry(linkChange)]) });
    const before = filesOf(repo);
    expect(await close(repo, { decision })).toMatchObject({ ok: false, error: { kind, message: expect.stringContaining(message) } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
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

  const nodeWithDelegationSetting = () => {
    const base = sampleConfigWithBoard();
    return boardNode({
      config: { ...base, core: { ...base.core, approval: { ...base.core.approval, [point]: 'delegated' } } },
      waiting: waitingText([linkedEntry()]),
    });
  };

  it('refuses a relay in effective delegated mode and changes no file', async () => {
    const repo = await nodeWithDelegationSetting();
    const terminal = { ...repo.deps, stdinIsTTY: true };
    valueOf(await recordDelegation(terminal, { root: HOME, node: 'demo', point, mode: 'delegated' }));
    const before = filesOf(repo);
    expect(await close(repo)).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining('approval point') } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a linked relay with exit 2 when the merge approval guard is off', async () => {
    const base = sampleConfigWithBoard();
    const config: FactoryConfig = { ...base, core: { ...base.core, guards: { 'approval-merge': 'off' } } };
    const repo = await boardNode({ config, waiting: waitingText([linkedEntry()]) });
    valueOf(await recordGuards({ ...repo.deps, stdinIsTTY: true, stdoutIsTTY: true }, {
      root: HOME, node: config.core.node.id, change: [{ guard: { id: 'approval-merge', fixed: false }, value: 'off' }],
    }));
    const before = filesOf(repo);
    const error = errorOf(await close(repo));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('approval point');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('allows a linked relay when only the config turns the merge approval guard off', async () => {
    const base = sampleConfigWithBoard();
    const config: FactoryConfig = { ...base, core: { ...base.core, guards: { 'approval-merge': 'off' } } };
    const repo = await boardNode({ config, waiting: waitingText([linkedEntry()]) });
    expect(await close(repo)).toMatchObject({ ok: true });
    expect(logOf(repo).rows[0]).toMatchObject(rowLink);
  });

  it('allows a relay when no record backs the delegation', async () => {
    const repo = await nodeWithDelegationSetting();
    expect(await close(repo)).toMatchObject({ ok: true });
    expect(logOf(repo).rows[0]).toMatchObject(rowLink);
  });

  it('tells the owner to run decide again when a store record exists', async () => {
    const repo = await nodeWithStore(storeText([storedRecord({ option: 'approve' })]), { waiting: waitingText([linkedEntry()]) });
    const before = filesOf(repo);
    expect(await close(repo)).toMatchObject({
      ok: false, error: { kind: 'failure', message: expect.stringContaining('answered'), hint: expect.stringContaining(commandText(commands.decide)) },
    });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  describe('with the guard owner-go off and its owner record', () => {
    /** A node whose local file holds owner-go off, with the owner record, the waiting entries and the owner decision file. */
    const ownerGoOff = async (waiting: string, store?: string): Promise<BoardRepo> => {
      const off = [guardIds.ownerGo];
      const config = withGuardsOff(sampleConfigWithBoard(), off);
      const repo = await boardNode({ config, waiting });
      if (store !== undefined) repo.deps.seed(STORE_PATH, store);
      repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
      return repo;
    };

    /** One run of `request close` with the words, from the pane of the coordinator. */
    const closeLine = async (repo: BoardRepo, words: readonly string[]): Promise<{ readonly code: number; readonly err: string }> => {
      const sink = captureSink();
      const code = await runCli(['request', 'close', ...words, '--home', HOME], inPane(repo.deps, '%0'), sink);
      return { code, err: sink.errors.join('') };
    };

    it('still refuses a relay for a point outside the relay scope with exit 2, and changes no file', async () => {
      const repo = await ownerGoOff(waitingText([linkedEntry({ point: 'release' })]));
      const before = filesOf(repo);
      const result = await closeLine(repo, ['D-1', '--relayed', '--decision', 'approve']);
      expect(result.code, result.err).toBe(2);
      expect(result.err).toContain('approval point');
      expect(filesOf(repo)).toEqual(before);
      expect(repo.commits).toEqual([]);
    });

    it('still refuses to close a request that the owner answered with exit 1, and changes no file', async () => {
      const repo = await ownerGoOff(waitingText([entry('D-1'), entry('D-2')]), storeText([storedRecord({ id: 'D-2' })]));
      const before = filesOf(repo);
      const result = await closeLine(repo, ['D-2']);
      expect(result.code, result.err).toBe(1);
      expect(result.err).toContain('answered');
      expect(filesOf(repo)).toEqual(before);
      expect(repo.commits).toEqual([]);
    });
  });
});

describe('request close: owner prefix', () => {
  const display = 'Test $& (Owner)';
  const prefix = '[From {owner}, by {node}, at {date}]';
  const nodeWithPrefix = (template: string) => {
    const config = sampleConfigWithBoard();
    return boardNode({
      config: { ...config, core: { ...config.core, owner: { ...config.core.owner, display, prefix: template } } },
      waiting: waitingText([entry('D-1')]),
    });
  };

  it.each([
    [prefix, `Private: [From ${display}, by any node, at any date] approve`],
    [prefix, `Private: [From  ${display}, by any node, at any date] approve`],
    [prefix, `Private: [From ${display}, by , at any date] approve`],
    ['{owner}', `Private: ${display} said yes`],
  ])('refuses a relay with the owner prefix %s without an echo or write', async (template, decision) => {
    const repo = await nodeWithPrefix(template);
    const before = filesOf(repo);
    const result = await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['close', 'D-1'], relayed: true, decision }, recipes);
    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'usage',
        message: 'the relayed decision must not include the owner prefix',
        hint: 'Run "factory request --help".',
      },
    });
    expect(JSON.stringify(result)).not.toContain('Private:');
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    `From another owner, at any date] and from ${display}, by any node`,
    `[From ${display}, at any date, by any node]`,
    `[from ${display}, by any node, at any date]`,
  ])('keeps the relay text %j when it does not have the exact prefix', async (decision) => {
    const repo = await nodeWithPrefix(prefix);
    expect(await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['close', 'D-1'], relayed: true, decision }, recipes)).toMatchObject({ ok: true });
    expect(logOf(repo).rows[0]?.['decision']).toBe(decision);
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

  it('links once from the coordinator pane and makes no commit on a repeat', async () => {
    const repo = await OPEN();
    const deps = inPane(repo.deps, '%0');
    const result = await link(deps);
    expect(result).toMatchObject({ ok: true });
    expect(plainText(valueOf(result)).trimEnd()).toBe('Linked docs/plan.md to D-1.');
    expect(valueOf(result).json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', path: PATH, changed: true });
    expect(waitingOf(repo).items[0]?.['docs']).toEqual([PATH]);
    expect(repo.commits).toHaveLength(1);
    expect(repo.commits[0]?.staged).toEqual([fileNames.waiting]);
    expect(repo.commits[0]?.message).toContain('D-1');
    expect(repo.commits[0]?.message).not.toContain(PATH);
    const repeated = valueOf(await link(deps));
    expect(plainText(repeated).trimEnd()).toBe('Already linked docs/plan.md to D-1.');
    expect(repeated.json).toEqual({ schema: 'factory.request/v1', action: 'doc', id: 'D-1', path: PATH, changed: false });
    expect(repo.commits).toHaveLength(1);
  });

  it('keeps an old stored file name with a colon next to a new web link', async () => {
    const path = 'guide:plan.md';
    const repo = await boardNode({ waiting: waitingText([entry('D-1', { docs: [path] })]) });
    repo.deps.seed(join(HOME, path), '# Plan\n');
    const page = 'https://example.test/guide';
    expect((await link(inPane(repo.deps, '%0'), ['doc', 'D-1', page])).ok).toBe(true);
    expect(waitingOf(repo).items[0]?.['docs']).toEqual([path, page]);
    expect(repo.commits).toHaveLength(1);
  });

  it.each(['outside', 'worker'] as const)('refuses a caller %s the coordinator pane before the connector reads a file', async (place) => {
    const repo = await OPEN();
    const before = new Map(repo.deps.files);
    const touched: string[] = [];
    const caller = place === 'worker' ? inPane(repo.deps, '%1') : repo.deps;
    const deps = withFsWatch(caller, (_method, path) => touched.push(path));
    const result = await link(deps);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(errorOf(result).hint).toContain('factory request doc D-1 PATH');
    expect(touched).not.toContain(join(HOME, PATH));
    expect(touched.some((path) => [...FILES, fileNames.ownerDecisions].some((file) => path.endsWith(`/${file}`)))).toBe(false);
    expect(repo.gitCommands()).toEqual([]);
    expect(repo.deps.files).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('checks the request id before a tmux call', async () => {
    const repo = await OPEN();
    const calls: (readonly string[])[] = [];
    const result = await link(inPane(repo.deps, '%0', calls), ['doc', 'bad\nid', PATH]);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(calls).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it.each([['doc'], ['doc', 'D-1'], ['doc', 'D-1', PATH, PATH]].map((words) => [words] as const))('refuses the wrong number of words %j before a file read', async (words) => {
    const repo = await OPEN();
    const touched: string[] = [];
    const result = await link(withFsWatch(repo.deps, (_method, path) => touched.push(path)), words);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(touched).toEqual([]);
  });

  it('refuses an id in the owner store with exit 2 and no change', async () => {
    const repo = await nodeWithStore(storeText([storedRecord()]), { waiting: waitingText([entry('D-1')]) });
    repo.deps.seed(join(HOME, PATH), '# Plan\n');
    const before = filesOf(repo);
    expect(await link(inPane(repo.deps, '%0'))).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining('answered') } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('fails closed for an unreadable owner store', async () => {
    const repo = await nodeWithStore('not json', { waiting: waitingText([entry('D-1')]) });
    repo.deps.seed(join(HOME, PATH), '# Plan\n');
    const before = filesOf(repo);
    expect(await link(inPane(repo.deps, '%0'))).toMatchObject({ ok: false, error: { kind: 'failure' } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses an unknown request with exit 2 and no change', async () => {
    const repo = await OPEN();
    const before = filesOf(repo);
    expect(await link(inPane(repo.deps, '%0'), ['doc', 'D-9', PATH])).toMatchObject({ ok: false, error: { kind: 'usage' } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it.each(['FACTORY.LOCAL.YAML', '.hidden/plan.md'])('gives the correct retry hint for refused path %s on add and link', async (path) => {
    const repo = await OPEN();
    const before = filesOf(repo);
    const results = [
      ['factory request add', await run(repo, { ...ADD, docs: [path] })],
      ['factory request doc', await link(inPane(repo.deps, '%0'), ['doc', 'D-1', path])],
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
    expect(await link(inPane(repo.deps, '%0'), ['doc', 'D-1', path])).toMatchObject({ ok: false, error: { kind } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('request log', () => {
  const run = (repo: BoardRepo, overrides: Partial<RequestOptions> = {}): Promise<CliResult<CommandOutput>> =>
    runRequest(repo.deps, { ...BASE, ...LOG, ...overrides }, recipes);

  it('writes one log row with the next number over the waiting file, the log and the owner store, in one commit of the log', async () => {
    const repo = await nodeWithStore(storeText([storedRecord({ id: 'D-12' })]), { waiting: waitingText([entry('D-3')]), decisionLog: logText([logRow('D-9')]) });
    const waitingBefore = repo.textOf(fileNames.waiting);
    expect(linesOf(await run(repo))).toEqual(['Logged D-13: Pick a plan (decided by the coordinator, no owner authority)']);
    expect(logOf(repo).rows).toEqual([logRow('D-9'), { item: 'D-13: Pick a plan', decision: 'Use plan A', date: '2030-01-02', decider: 'coordinator' }]);
    expect(repo.textOf(fileNames.waiting)).toBe(waitingBefore);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.decisionLog]]);
  });

  it('names a delegate as the decider, and the row holds no owner key and no relay key', async () => {
    const repo = await boardNode();
    expect(linesOf(await run(repo, { decider: 'delegate' }))).toEqual(['Logged D-1: Pick a plan (decided by the delegate, no owner authority)']);
    const row = logOf(repo).rows[0] ?? {};
    expect(row).toEqual({ item: 'D-1: Pick a plan', decision: 'Use plan A', date: '2030-01-02', decider: 'delegate' });
    expect(row).not.toHaveProperty('by');
    expect(row).not.toHaveProperty('relayed');
  });

  it('adds no waiting entry, and the next request takes the number after the logged one', async () => {
    const repo = await boardNode();
    valueOf(await run(repo));
    expect(waitingOf(repo).items).toEqual([]);
    expect(linesOf(await runRequest(repo.deps, { ...BASE, ...ADD }, recipes))).toEqual(['Added D-2: Pick a plan']);
  });

  it('prints the JSON document of a logged decision', async () => {
    const repo = await boardNode();
    expect(valueOf(await run(repo)).json).toEqual({ schema: 'factory.request/v1', action: 'log', id: 'D-1', title: 'Pick a plan', decider: 'coordinator' });
  });

  it('refuses the owner as a decider with exit 2, names decide, and touches no file', async () => {
    const repo = await boardNode();
    const touched: string[] = [];
    const error = errorOf(await runRequest(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, ...LOG, decider: 'owner' }, recipes));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.hint).toContain(commandText(commands.decide));
    expect(touched).toEqual([]);
  });

  it.each([
    ['a decider that is not known', { decider: 'boss' }],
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

  it('exits 1, names the decision file and writes nothing when the decision file cannot be read', async () => {
    const repo = await nodeWithStore('not json');
    const before = filesOf(repo);
    const error = errorOf(await run(repo));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(STORE_PATH);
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

  it('refuses a doc link from the coordinator pane with exit 4 and no change', async () => {
    const repo = await hosted();
    const before = filesOf(repo);
    const result = await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['doc', 'D-1', 'docs/plan.md'] }, recipes);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a relayed close from the pane of the coordinator with exit 4 and writes nothing', async () => {
    const repo = await hosted();
    const before = filesOf(repo);
    const error = errorOf(await runRequest(inPane(repo.deps, '%0'), { ...BASE, words: ['close', 'D-1'], relayed: true, decision: 'Yes' }, recipes));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(filesOf(repo)).toEqual(before);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    ['add', ADD],
    ['close', { words: ['close', 'D-1'] }],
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
