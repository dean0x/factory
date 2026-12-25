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
  it('keeps the relay row byte for byte when no name is given', async () => {
    const repo = await nodeOf();
    const output = valueOf(await act(repo, CLOSE));
    expect(JSON.stringify(rowsOf(repo))).toBe(JSON.stringify([ROW]));
    expect(plainText(output).trimEnd()).toBe(`Closed D-1: Pick a plan (${MARKER})`);
    expect(output.json).toEqual({ schema: 'factory.request/v1', action: 'close', id: 'D-1', title: 'Pick a plan', decider: 'coordinator', relayed: true });
    expect(repo.commits).toHaveLength(1);
  });

  it('adds only the name when it is given', async () => {
    const repo = await nodeOf();
    const output = valueOf(await act(repo, { ...CLOSE, relayedBy: 'Session-2.a_b' }));
    expect(JSON.stringify(rowsOf(repo))).toBe(JSON.stringify([{ ...ROW, relayed_by: 'Session-2.a_b' }]));
    expect(plainText(output)).toContain(`(${MARKER}; passed on by Session-2.a_b)`);
    expect(Object.entries(output.json).slice(-3)).toEqual([['decider', 'coordinator'], ['relayed', true], ['relayedBy', 'Session-2.a_b']]);
    expect(repo.commits).toHaveLength(1);
  });

  it('keeps the name next to the link of an approval request', async () => {
    const repo = await nodeOf([], LINKED);
    valueOf(await act(repo, { ...CLOSE, decision: 'approve', relayedBy: 'session-2' }));
    expect(rowsOf(repo)).toEqual([{ ...ROW, decision: 'approve', relayed_by: 'session-2', ...LINK }]);
  });

  const BAD_NAMES = ['', ' ', 'two words', ' session-2', 'session-2\n', '-first', 'x'.repeat(41), 'owner', 'OWNER', 'Coordinator', 'dElEgAtE'];
  it.each(BAD_NAMES)(
    'refuses the name %j with exit 2 before a file read', async (name) => {
      const repo = await nodeOf();
      const touched: string[] = [];
      const deps = withFsWatch(inPane(repo.deps, '%0'), (_method, path) => touched.push(path));
      const error = await expectRefusal(repo, () => runRequest(deps, { ...CLOSE, relayedBy: name }, recipes), 2);
      expect(error.message).toBe('--relayed-by takes a token of at most 40 letters, digits, dots, hyphens and underscores, and not owner, coordinator or delegate');
      expect(touched).toEqual([]);
      expect((await act(repo, { ...CLOSE, relayedBy: 'x'.repeat(40) })).ok).toBe(true);
    },
  );

  it('takes the flags from the command line', async () => {
    const repo = await nodeOf();
    const sink = captureSink();
    const words = ['request', 'close', 'D-1', '--relayed', '--relayed-by', 'session-2', '--decision', 'Yes', '--home', HOME];
    expect(await runCli(words, inPane(repo.deps, '%0'), sink), sink.errors.join('')).toBe(0);
    expect(rowsOf(repo)).toMatchObject([{ relayed: MARKER, relayed_by: 'session-2' }]);
  });
});

describe('the caller of a relay', () => {
  const NAMED = { relayedBy: 'PRIVATE-NAME', decision: 'PRIVATE-TEXT' };
  it.each([{ off: [] }, { off: [guardIds.sessionChecks, guardIds.ownerGo] }])(
    'needs the coordinator pane with a name too, with these guards off: $off', async ({ off }) => {
      const repo = await nodeOf(off);
      const error = await expectRefusal(repo, () => act(repo, { ...CLOSE, ...NAMED }, '%1'), 2);
      expect(error.message).toBe('the caller is in the pane %1, but the pane of the coordinator is %0');
      expect(error.hint).toContain('factory request close D-1 --relayed --relayed-by NAME --decision TEXT');
      expect(JSON.stringify(error)).not.toContain('PRIVATE');
      await expectRefusal(repo, () => runRequest(repo.deps, { ...CLOSE, ...NAMED }, recipes), 2);
      expect((await act(repo, { ...CLOSE, ...NAMED })).ok).toBe(true);
    },
  );
});

it('records a full commit ID in a relayed close', async () => {
  const repo = await nodeOf();
  const decision = '0123456789abcdef0123456789abcdef01234567';
  valueOf(await act(repo, { ...CLOSE, decision }));
  expect(rowsOf(repo)).toMatchObject([{ decision }]);
});

it.each([{ off: [] }, { off: [guardIds.ownerGo] }])(
  'refuses the owner prefix in the decision, with these guards off: $off', async ({ off }) => {
    const repo = await nodeOf(off);
    const error = await expectRefusal(repo, () => act(repo, { ...CLOSE, decision: PREFIXED }), 2);
    expect(error.message).toBe('the relayed decision must not include the owner prefix');
  },
);
