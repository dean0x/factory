import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { boardKeys, env, files } from '../../src/names.js';
import type { ReadinessPr } from '../../src/recipes/software/merge-ready.js';
import { layoutOf } from '../../src/state/layout.js';
import { STATE_SCHEMA_VERSION } from '../../src/state/schema.js';
import { branchOf } from '../../src/workers/registry.js';
import { REQUEST_LINK, answeredLinkRow, linkedRequest } from '../helpers/linked-request.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { exited } from '../helpers/fake-deps.js';
import { LISTED_HOME, listedNode } from '../helpers/listed-node.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const { head, item, ref } = REQUEST_LINK;
const target = itemRecord(item, { lane: 'alpha' });
const decoys = [itemRecord('B-2', { lane: 'beta' }), itemRecord('B-3', { lane: 'beta' })] as const;
const workItems = [decoys[0], target, decoys[1]];
const goodPr: ReadinessPr = {
  state: 'OPEN', isDraft: false, headRefOid: head, headRefName: branchOf('alpha'),
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', mergedAt: null,
  statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
};
const layout = layoutOf(LISTED_HOME);

interface Setup {
  readonly view?: Partial<ReadinessPr>;
  readonly items?: readonly Record<string, unknown>[];
}

const setup = ({ view, items = workItems }: Setup = {}) => {
  const deps = listedNode({
    env: { [env.home]: LISTED_HOME, [env.session]: 'worker-alpha', [env.tmuxPane]: '%1' },
    run: () => exited(0, JSON.stringify({ ...goodPr, ...view })),
  }, sampleConfigWithBoard());
  const seed = (name: string, value: string) => deps.seed(join(layout.stateDir, name), value);
  const waiting = (...rows: readonly unknown[]) => seed(files.waiting, JSON.stringify({ intro: '', groups: [], items: rows }));
  const log = (...rows: readonly unknown[]) => seed(files.decisionLog, JSON.stringify({ rows }));
  seed(files.nodeState, JSON.stringify({ schema_version: STATE_SCHEMA_VERSION, created_with: 'test', blocks: {} }));
  seed(files.board, boardText(items));
  waiting();
  log();
  const run = async (words: readonly string[] = [ref]) => {
    const sink = captureSink();
    const code = await runCli(['check', '--home', LISTED_HOME, ...words], deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };
  return { run, waiting, log, seed, deps, ghCalls: () => deps.calls.filter((call) => call.command === 'gh') };
};

const refusal = (reason: string, remedy: string) => ({ code: 3, out: `NOT READY\n${reason}\n${remedy}\n`, err: '' });
const readyNoItem = (reason: string) => ({ code: 0, out: `READY\nfactory pr merge changes no item: ${reason}.\n`, err: '' });
const runAgain = 'Check the reasons. Run check again.';

describe('check', () => {
  it('reports READY after one read in the session of a worker', async () => {
    const { run, ghCalls } = setup();
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
    expect(ghCalls().map(({ args }) => args.slice(0, 2))).toEqual([['pr', 'view']]);
  });

  it('gives READY also when node.json is not valid, because the config file is enough', async () => {
    const { run, seed } = setup();
    seed(files.nodeState, '{}');
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('gives READY with an open linked request and with an answered one', async () => {
    const { run, waiting, log } = setup();
    waiting(linkedRequest());
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
    waiting();
    log(answeredLinkRow());
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('gives READY, and names the reason that no item changes, when the board can not be read', async () => {
    const { run, seed } = setup();
    seed(files.board, 'not json');
    const { code, out, err } = await run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toMatch(/^READY\nfactory pr merge changes no item: [^\n]*board\.json[^\n]*\.\n$/);
  });

  it('gives READY with no item in JSON, and null when an item takes the record', async () => {
    const none = await setup({ items: [...decoys] }).run([ref, '--json']);
    expect(none.code).toBe(0);
    expect(JSON.parse(none.out)).toEqual({
      schema: 'factory.check/v1', result: 'ready', pr: Number(ref), head, reasons: [], remedy: null, noItem: expect.stringMatching(/^no item /),
    });
    expect(JSON.parse((await setup().run([ref, '--json'])).out)).toMatchObject({ result: 'ready', noItem: null });
  });

  it('says that a list of 100 checks can be cut', async () => {
    const statusCheckRollup = Array.from({ length: 100 }, () => ({ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }) as const);
    expect(await setup({ view: { statusCheckRollup } }).run()).toEqual(refusal('the PR has 100 or more check contexts', runAgain));
  });

  it('gives READY for a linked item whose worker has another branch', async () => {
    const { run, log } = setup({ items: [decoys[0], { ...target, lane: 'beta' }, decoys[1]] });
    log(answeredLinkRow());
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('gives READY with no item for another head in the record of the item, and with the item for the same head on another item', async () => {
    const conflict = setup({ items: [decoys[0], { ...target, [boardKeys.mergedPrHead]: 'b'.repeat(40) }, decoys[1]] });
    expect(await conflict.run()).toEqual(readyNoItem(`${item} records another head already`));
    const shared = setup({ items: [{ ...decoys[0], [boardKeys.mergedPrHead]: head }, target, decoys[1]] });
    expect(await shared.run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('gives READY with no item for a closed branch match with no recorded head', async () => {
    const closed = { ...target, status: 'done' };
    const { run, seed } = setup({ items: [decoys[0], { ...closed, [boardKeys.mergedPrHead]: head }, decoys[1]] });
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
    seed(files.board, boardText([decoys[0], closed, decoys[1]]));
    expect(await run()).toEqual(readyNoItem('the closed item does not record the pinned head'));
  });

  it('gives READY with no item when several items match the branch', async () => {
    const { run } = setup({ items: [...workItems.slice(0, 2), itemRecord('B-4', { lane: 'alpha' }), decoys[1]] });
    expect(await run()).toEqual(readyNoItem('several items match the head branch'));
  });

  it('keeps the verdict first and the text within 20 lines when several rules fail', async () => {
    const { run } = setup({ view: { state: 'CLOSED', isDraft: true, statusCheckRollup: null, reviewDecision: 'REVIEW_REQUIRED',
      mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } });
    const { code, out } = await run();
    expect(code).toBe(3);
    const lines = out.trimEnd().split('\n');
    expect(lines).toEqual(['NOT READY', 'the PR is closed', 'the PR is a draft', 'the PR has no checks', 'the PR needs a review',
      'the PR has merge conflicts', 'the merge state is DIRTY', runAgain]);
    expect(lines.length).toBeLessThanOrEqual(20);
  });

  it('reports HEAD MOVED when the read head differs from the pin', async () => {
    const { run, ghCalls } = setup({ view: { headRefOid: 'b'.repeat(40) } });
    expect(await run([ref, '--head', head])).toEqual({
      code: 3, out: 'HEAD MOVED\nthe PR head does not match the pin\nCheck the new head. Run check again.\n', err: '',
    });
    expect(ghCalls()).toHaveLength(1);
  });

  it('does not give READY for a merged PR at its pinned head', async () => {
    const { run } = setup({ view: { state: 'MERGED', mergedAt: '2026-11-23T00:18:48Z' } });
    expect(await run([ref, '--head', head])).toEqual(refusal('the PR is already merged', runAgain));
  });

  it.each([
    [[], 'needs exactly one PR number'],
    [[ref, 'extra'], 'needs exactly one PR number'],
    [['01'], 'must be a whole number'],
    [[ref, '--head', head.slice(0, 7)], 'must be a full commit id'],
    [[ref, '--head', head.toUpperCase()], 'must be a full commit id'],
    [[ref, '--admin'], 'Unknown option'],
  ] as const)('refuses invalid arguments before a gh call: %j', async (args, reason) => {
    const { run, ghCalls } = setup();
    const { code, out, err } = await run(args);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain(reason);
    expect(ghCalls()).toEqual([]);
  });

  it('shows command help without a gh call', async () => {
    const { run, ghCalls } = setup();
    const { code, out } = await run(['--help']);
    expect(code).toBe(0);
    expect(out).toContain('factory check PR [--head SHA] [--project ID] [--home DIR] [--json]');
    expect(ghCalls()).toEqual([]);
  });
});
