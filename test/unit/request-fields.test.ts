import { describe, expect, it } from 'vitest';
import { requestBlockLines, strictRequestOf } from '../../src/board/decide.js';
import { checkRequestFields } from '../../src/board/fields.js';
import { parseWaiting } from '../../src/board/files.js';
import { freeRequestOf } from '../../src/board/free-request.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { boardRequests } from '../../src/commands/board-open.js';
import { runRequest, type RequestOptions } from '../../src/commands/request.js';
import type { BoardConfig, BoardField, FactoryConfig } from '../../src/config/schema.js';
import { files as fileNames } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { boardNode } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleBoard, sampleConfigWithBoard } from '../helpers/sample-config.js';

type Entry = Record<string, unknown>;

const RISK: BoardField = { name: 'risk', target: 'request', kind: 'values', values: ['low', 'high'], required: true };
const URGENT: BoardField = { name: 'urgent', target: 'request', kind: 'flag', required: false };
const TICKET: BoardField = { name: 'ticket', target: 'request', kind: 'token', required: false };
const REMARK: BoardField = { name: 'remark', target: 'request', kind: 'text', required: false };
/** The two names are top keys of a request entry. */
const OPTIONS: BoardField = { name: 'options', target: 'request', kind: 'text', required: false };
const KIND: BoardField = { name: 'kind', target: 'request', kind: 'text', required: false };

const configWith = (...fields: readonly BoardField[]): FactoryConfig => {
  const board: BoardConfig = sampleBoard();
  return sampleConfigWithBoard({ ...board, fields: [...(board.fields ?? []), ...fields] });
};
const OWNED = configWith(RISK, URGENT, TICKET, REMARK, OPTIONS, KIND);

const ENTRY: Entry = {
  id: 'D-1', title: 'Pick a plan', question: 'Which plan do we build?', options: [{ key: 'a', text: 'Plan A' }],
  opened_at: '2030-01-01T00:00:00.000Z', group: 'now', kind: 'decision', fields: [{ label: 'risk', text: 'low' }],
};
const waitingText = (...items: readonly Entry[]): string => `${JSON.stringify({ intro: '', groups: [], items }, null, 2)}\n`;
const nodeWith = (config = OWNED, entry: Entry = ENTRY): Promise<BoardRepo> => boardNode({ config, waiting: waitingText(entry) });

const BASE: RequestOptions = {
  home: HOME, words: ['add'], title: 'New', question: 'Go?', kind: undefined, fields: [], whys: [], docs: [], options: ['a=Yes'],
  recommend: undefined, decider: undefined, decision: undefined, relayed: false, later: false,
};

type Act = (repo: BoardRepo, fields: readonly string[]) => Promise<CliResult<CommandOutput>>;
const add: Act = (repo, fields) => runRequest(repo.deps, { ...BASE, fields }, recipes);
const update: Act = (repo, fields) =>
  runRequest(repo.deps, { ...BASE, words: ['update', 'D-1'], title: undefined, question: undefined, options: [], fields }, recipes);
const retitle = (repo: BoardRepo): Promise<CliResult<CommandOutput>> =>
  runRequest(repo.deps, { ...BASE, words: ['update', 'D-1'], title: 'New', question: undefined, options: [] }, recipes);
const ACTS: readonly (readonly [string, Act])[] = [['request add', add], ['request update', update]];

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};
const entriesOf = (repo: BoardRepo): Entry[] => (JSON.parse(repo.textOf(fileNames.waiting) ?? '') as { items: Entry[] }).items;
/** The entry that the command wrote: the new one of an add, else the one that it changed. */
const writtenOf = (repo: BoardRepo): Entry => entriesOf(repo).at(-1) ?? {};

const expectRefusal = async (repo: BoardRepo, act: () => Promise<CliResult<unknown>>, exit: number, reason: string): Promise<CliError> => {
  const before = new Map(repo.deps.files);
  const result = await act();
  if (result.ok) throw new Error('expected an error');
  expect(result.error.message).toContain(reason);
  expect(exitCodeOf[result.error.kind]).toBe(exit);
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toEqual([]);
  return result.error;
};

describe('the own fields of a request', () => {
  it.each(ACTS)('%s keeps the typed text of each kind in the list, next to a free label', async (_name, act) => {
    const repo = await nodeWith();
    valueOf(await act(repo, ['risk=high', 'urgent=true', 'ticket=T-1', 'remark= After the demo ', 'Free label=Any text']));
    expect(writtenOf(repo)['fields']).toEqual([
      { label: 'risk', text: 'high' }, { label: 'urgent', text: 'true' }, { label: 'ticket', text: 'T-1' },
      { label: 'remark', text: 'After the demo' }, { label: 'Free label', text: 'Any text' },
    ]);
    expect(repo.commits).toHaveLength(1);
  });

  const BAD: readonly (readonly [string, string])[] = [
    ['risk=medium', 'the field risk takes one of these values: low, high'], ['urgent=yes', 'the field urgent takes true or false'],
    ['ticket=two words', 'the field ticket takes a token'], [' ticket =two words', 'the field ticket takes a token'],
    [`remark=${'x'.repeat(201)}`, 'the text of the field remark is longer than 200 characters'],
  ];

  it.each(ACTS)('%s refuses a text that the field does not take', async (_name, act) => {
    for (const [field, reason] of BAD) {
      const repo = await nodeWith();
      const fields = field.startsWith('risk') ? [field] : ['risk=low', field];
      await expectRefusal(repo, () => act(repo, fields), 2, reason);
    }
  });

  it.each(ACTS)('%s takes the same texts as free text when the setup declares no field for a request', async (_name, act) => {
    for (const [field] of BAD) {
      const repo = await nodeWith(configWith({ ...RISK, target: 'row' }));
      valueOf(await act(repo, [field]));
      expect(repo.commits).toHaveLength(1);
    }
  });

  it.each(ACTS)('%s needs the required field', async (_name, act) => {
    const repo = await nodeWith();
    await expectRefusal(repo, () => act(repo, ['Risk=low']), 2, 'the field risk is required');
    valueOf(await act(repo, ['Risk=low', 'risk=low']));
  });

  it('checks the full result of an update of another part: exit 1 names the field and the command that repairs it', async () => {
    for (const [fields, reason] of [
      [undefined, 'the field risk is required'], [[{ label: 'risk', text: 'old' }], 'the field risk takes one of these values'],
    ] as const) {
      const repo = await nodeWith(OWNED, { ...ENTRY, ...(fields === undefined ? { fields: [] } : { fields }) });
      const error = await expectRefusal(repo, () => retitle(repo), 1, reason);
      expect(error.message).toContain('waiting.json: D-1:');
      expect(error.hint).toContain('factory request update');
      valueOf(await update(repo, ['risk=low']));
    }
    const valid = await nodeWith();
    valueOf(await retitle(valid));
    expect(valid.commits).toHaveLength(1);
  });

  it('counts 200 characters and refuses a break, a hidden character and a token in a text field', async () => {
    for (const [, act] of ACTS) {
      const repo = await nodeWith();
      valueOf(await act(repo, ['risk=low', `remark=${'x y '.repeat(50)}`.trimEnd().padEnd('remark='.length + 200, 'z')]));
      expect(repo.commits).toHaveLength(1);
      for (const [text, exit, reason] of [
        ['two\nlines', 2, 'line break'], ['end\n', 2, 'line break'], [`a${String.fromCodePoint(0x200b)}b`, 2, 'does not show'],
        [FAKE_GITHUB_TOKEN, 4, 'looks like a token'],
      ] as const) {
        const other = await nodeWith();
        const error = await expectRefusal(other, () => act(other, ['risk=low', `remark=${text}`]), exit, reason);
        expect(JSON.stringify(error)).not.toContain(FAKE_GITHUB_TOKEN);
      }
    }
  });

  it('refuses a break at the end of a text in the field rule itself, before the trim', () => {
    const board = OWNED.core.board;
    for (const text of ['end\n', '\nstart']) {
      const fields = [{ label: 'risk', text: 'low' }, { label: 'remark', text }];
      expect(checkRequestFields(board, fields)).toMatchObject({ ok: false, error: { kind: 'usage', message: expect.stringContaining('line break') } });
    }
    expect(checkRequestFields(board, [{ label: 'risk', text: 'low' }, { label: 'remark', text: 'end' }]).ok).toBe(true);
  });

  it('refuses the owner prefix in a text field of a new request', async () => {
    const owner = { ...OWNED.core.owner, display: 'Ada', prefix: '[From {owner}, by {node}, {date}]' };
    const repo = await nodeWith({ ...OWNED, core: { ...OWNED.core, owner } });
    await expectRefusal(repo, () => add(repo, ['risk=low', 'remark=[From  Ada, by any, today] yes']), 2, 'must not include the owner prefix');
  });

  it('keeps the top keys of a request when a field has the name options or kind, and the hash and the view hold its text', async () => {
    const repo = await nodeWith();
    valueOf(await add(repo, ['risk=low', 'options=None left', 'kind=Rare']));
    const written = writtenOf(repo);
    expect(written).toMatchObject({ options: [{ key: 'a', text: 'Yes' }], kind: 'decision' });
    expect(Object.keys(written)).toEqual(['id', 'title', 'question', 'options', 'opened_at', 'group', 'kind', 'fields']);
    const request = valueOf(strictRequestOf(valueOf(parseWaiting(repo.textOf(fileNames.waiting) ?? '')), 'D-2'));
    expect(request.canonical).toContain('"fields":[{"label":"risk","text":"low"},{"label":"options","text":"None left"},{"label":"kind","text":"Rare"}]');
    expect(requestBlockLines(request, 'a', null)).toEqual(expect.arrayContaining(['> Kind:     decision', '> Field:    "options": None left', '> Field:    "kind": Rare']));
  });
});

describe('the worker request of dismiss', () => {
  const input = freeRequestOf({ id: 'alpha', project: 'two words', closed: ['B-1'], head: 'a'.repeat(40), checkedAt: '2030-01-02T03:04:05.678Z' });

  it('needs no field that the setup declares, also when a field has the name of one of its labels', async () => {
    const config = configWith(RISK, { name: 'Project', target: 'request', kind: 'token', required: true });
    const repo = await nodeWith(config);
    expect(valueOf(await boardRequests.ask(repo.deps, HOME, config, input))).toBe('D-2');
    expect(writtenOf(repo)['fields']).toEqual(input.fields);
    expect(repo.commits).toHaveLength(1);
  });

  it('is the only request with no check of the own fields', async () => {
    const repo = await nodeWith();
    const { title: _title, fields: _fields, ...plain } = input;
    await expectRefusal(repo, () => boardRequests.ask(repo.deps, HOME, OWNED, { ...plain, title: 'Other' }), 2, 'the field risk is required');
  });
});
