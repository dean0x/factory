import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runRequest, type RequestOptions } from '../../src/commands/request.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { guardSourceOf } from '../../src/guards/effective.js';
import { files as fileNames, guardIds } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { boardNode } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { inPane } from '../helpers/coordinator-pane.js';
import { withFsWatch } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';

const MARKER = 'owner answer, relayed by the coordinator, no owner proof';
const PREFIXED = '[From  Ada, by any, today] yes';
const LINK = { point: 'merge', board_item: 'B-1', ref: '12', head: 'b'.repeat(40) };

const BASE: RequestOptions = {
  home: HOME, words: [], title: undefined, question: undefined, kind: undefined, fields: [], whys: [], docs: [], options: [],
  recommend: undefined, decider: undefined, decision: undefined, relayed: false, later: false,
};
const CLOSE: RequestOptions = { ...BASE, words: ['close', 'D-1'], relayed: true, decision: 'Use plan A' };
const LOG: RequestOptions = { ...BASE, words: ['log'], relayed: true, title: 'Pick a plan', decision: 'Use plan A' };
const FORMS = [['close', CLOSE], ['log', LOG]] as const;

const WAITING = { id: 'D-1', title: 'Pick a plan', question: 'Which plan?', options: [{ key: 'approve', text: 'Yes' }, { key: 'stop', text: 'No' }] };
const LINKED = { ...WAITING, fields: [
  { label: 'link point', text: LINK.point }, { label: 'link item', text: LINK.board_item },
  { label: 'link reference', text: LINK.ref }, { label: 'link head', text: LINK.head },
] };

const withOwner = (config: FactoryConfig): FactoryConfig =>
  ({ ...config, core: { ...config.core, owner: { ...config.core.owner, display: 'Ada', prefix: '[From {owner}, by {node}, {date}]' } } });

/** A node with one open request. The extra line at the end of each file shows a write of the same content too. */
const nodeOf = async (off: readonly string[] = [], entry: Record<string, unknown> = WAITING): Promise<BoardRepo> => {
  const config = withOwner(sampleConfigWithBoard());
  const repo = await boardNode({
    config, waiting: `${JSON.stringify({ intro: '', groups: [], items: [entry] })}\n\n`, decisionLog: `${JSON.stringify({ rows: [] })}\n\n`,
  });
  const guards = guardSourceOf({ home: HOME, values: Object.fromEntries(off.map((id) => [id, 'off' as const])), state: null });
  return off.length === 0 ? repo : { ...repo, deps: { ...repo.deps, guards } };
};

const act = (repo: BoardRepo, options: RequestOptions, pane = '%0'): Promise<CliResult<CommandOutput>> =>
  runRequest(inPane(repo.deps, pane), options, recipes);
const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};
const rowsOf = (repo: BoardRepo): Record<string, unknown>[] =>
  (JSON.parse(repo.textOf(fileNames.decisionLog) ?? '') as { rows: Record<string, unknown>[] }).rows;

const expectRefusal = async (repo: BoardRepo, call: () => Promise<CliResult<unknown>>, exit: number): Promise<CliError> => {
  const before = new Map(repo.deps.files);
  const result = await call();
  if (result.ok) throw new Error('expected an error');
  expect(exitCodeOf[result.error.kind]).toBe(exit);
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toEqual([]);
  return result.error;
};

describe('the name of the person who passed on an answer', () => {
  const ROW = { item: 'D-1: Pick a plan', decision: 'Use plan A', date: '2030-01-02', decider: 'coordinator', relayed: MARKER };
  /** The open request D-1 takes the first number, so a log gives D-2. */
  const rowOf = (form: string) => (form === 'log' ? { ...ROW, item: 'D-2: Pick a plan' } : ROW);

  it.each(FORMS)('%s keeps the relay row byte for byte when no name is given', async (form, options) => {
    const repo = await nodeOf();
    const output = valueOf(await act(repo, options));
    expect(JSON.stringify(rowsOf(repo))).toBe(JSON.stringify([rowOf(form)]));
    const id = form === 'log' ? 'D-2' : 'D-1';
    expect(plainText(output).trimEnd()).toBe(`${form === 'log' ? 'Logged' : 'Closed'} ${id}: Pick a plan (${MARKER})`);
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: form, id, title: 'Pick a plan', decider: 'coordinator', relayed: true });
    expect(repo.commits).toHaveLength(1);
  });

  it.each(FORMS)('%s adds only the name when it is given', async (form, options) => {
    const repo = await nodeOf();
    const output = valueOf(await act(repo, { ...options, relayedBy: 'Session-2.a_b' }));
    expect(JSON.stringify(rowsOf(repo))).toBe(JSON.stringify([{ ...rowOf(form), relayed_by: 'Session-2.a_b' }]));
    expect(plainText(output)).toContain(`(${MARKER}; passed on by Session-2.a_b)`);
    expect(Object.entries(output.json).slice(-3)).toEqual([['decider', 'coordinator'], ['relayed', true], ['relayedBy', 'Session-2.a_b']]);
    expect(repo.commits).toHaveLength(1);
  });

  it('writes no request and no owner answer for a relayed log', async () => {
    const repo = await nodeOf();
    const waiting = repo.textOf(fileNames.waiting);
    valueOf(await act(repo, { ...LOG, relayedBy: 'session-2' }));
    expect(repo.textOf(fileNames.waiting)).toBe(waiting);
    expect(repo.commits.map(({ staged }) => staged)).toEqual([[fileNames.decisionLog]]);
    expect(rowsOf(repo)[0]).not.toHaveProperty('by');
  });

  it('keeps the name next to the link of an approval request', async () => {
    const repo = await nodeOf([], LINKED);
    valueOf(await act(repo, { ...CLOSE, decision: 'approve', relayedBy: 'session-2' }));
    expect(rowsOf(repo)).toEqual([{ ...ROW, decision: 'approve', relayed_by: 'session-2', ...LINK }]);
  });

  const BAD_NAMES = ['', ' ', 'two words', ' session-2', 'session-2\n', '-first', 'x'.repeat(41), 'owner', 'OWNER', 'Coordinator', 'dElEgAtE'];
  it.each(FORMS.flatMap(([form, options]) => BAD_NAMES.map((name) => ({ form, options, name }))))(
    '$form refuses the name $name with exit 2 before a file read', async ({ options, name }) => {
      const repo = await nodeOf();
      const touched: string[] = [];
      const deps = withFsWatch(inPane(repo.deps, '%0'), (_method, path) => touched.push(path));
      const error = await expectRefusal(repo, () => runRequest(deps, { ...options, relayedBy: name }, recipes), 2);
      expect(error.message).toBe('--relayed-by takes a token of at most 40 letters, digits, dots, hyphens and underscores, and not owner, coordinator or delegate');
      expect(touched).toEqual([]);
      expect((await act(repo, { ...options, relayedBy: 'x'.repeat(40) })).ok).toBe(true);
    },
  );

  it('takes the flags from the command line', async () => {
    const repo = await nodeOf();
    const sink = captureSink();
    const words = ['request', 'log', '--relayed', '--relayed-by', 'session-2', '--title', 'Name', '--decision', 'Yes', '--home', HOME];
    expect(await runCli(words, inPane(repo.deps, '%0'), sink), sink.errors.join('')).toBe(0);
    expect(rowsOf(repo)).toMatchObject([{ relayed: MARKER, relayed_by: 'session-2' }]);
  });
});

describe('the caller of a relay', () => {
  const NAMED = { relayedBy: 'PRIVATE-NAME', decision: 'PRIVATE-TEXT' };
  const LINES = {
    close: 'factory request close D-1 --relayed --relayed-by NAME --decision TEXT',
    log: 'factory request log --relayed --relayed-by NAME --title TEXT --decision TEXT',
  };

  it.each(FORMS.flatMap(([form, options]) => [[], [guardIds.sessionChecks, guardIds.ownerGo]].map((off) => ({ form, options, off }))))(
    '$form needs the coordinator pane with a name too, with these guards off: $off', async ({ form, options, off }) => {
      const repo = await nodeOf(off);
      const error = await expectRefusal(repo, () => act(repo, { ...options, ...NAMED }, '%1'), 2);
      expect(error.message).toBe('the caller is in the pane %1, but the pane of the coordinator is %0');
      expect(error.hint).toContain(LINES[form]);
      expect(JSON.stringify(error)).not.toContain('PRIVATE');
      await expectRefusal(repo, () => runRequest(repo.deps, { ...options, ...NAMED }, recipes), 2);
      expect((await act(repo, { ...options, ...NAMED })).ok).toBe(true);
    },
  );
});

describe('the new text of a relay', () => {
  const HIDDEN = `a${String.fromCodePoint(0x200b)}b`;

  it.each(FORMS.flatMap(([form, options]) => [[], [guardIds.ownerGo, guardIds.secrets]].map((off) => ({ form, options, off }))))(
    '$form refuses the owner prefix in the decision, with these guards off: $off', async ({ options, off }) => {
      const repo = await nodeOf(off);
      const error = await expectRefusal(repo, () => act(repo, { ...options, decision: PREFIXED }), 2);
      expect(error.message).toBe('the relayed decision must not include the owner prefix');
    },
  );

  it('refuses the owner prefix and a hidden character in the title of a log', async () => {
    const repo = await nodeOf();
    expect((await expectRefusal(repo, () => act(repo, { ...LOG, title: PREFIXED }), 2)).message).toBe('the relayed title must not include the owner prefix');
    expect((await expectRefusal(repo, () => act(repo, { ...LOG, title: HIDDEN }), 2)).message).toBe('the title holds a character that the screen does not show');
    expect((await expectRefusal(repo, () => act(repo, { ...LOG, title: 'Two\n' }), 2)).message).toContain('line break');
    valueOf(await act(repo, LOG));
  });

  const TOKENS = [
    ['close', { ...CLOSE, decision: FAKE_GITHUB_TOKEN }, 'the relayed decision', 'factory request close'],
    ['close', { ...CLOSE, relayedBy: FAKE_GITHUB_TOKEN }, 'the text of --relayed-by', 'factory request close'],
    ['log', { ...LOG, title: FAKE_GITHUB_TOKEN }, 'the relayed title', 'factory request log'],
    ['log', { ...LOG, decision: FAKE_GITHUB_TOKEN }, 'the relayed decision', 'factory request log'],
    ['log', { ...LOG, relayedBy: FAKE_GITHUB_TOKEN }, 'the text of --relayed-by', 'factory request log'],
  ] as const;
  it.each(TOKENS)('%s refuses a token with exit 4 and does not repeat it (case %#)', async (_form, options, what, command) => {
    const repo = await nodeOf();
    const error = await expectRefusal(repo, () => act(repo, options), 4);
    expect(error.message).toBe(`${what} looks like a token`);
    expect(error.hint).toBe(`Remove the token from the text. Then run "${command}" again.`);
    expect(JSON.stringify(error)).not.toContain(FAKE_GITHUB_TOKEN);
    expect((await act(await nodeOf([guardIds.secrets]), options)).ok).toBe(true);
  });
});
