import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { boardKeys, env, files } from '../../src/names.js';
import type { ReadinessPr } from '../../src/recipes/software/merge-ready.js';
import { layoutOf } from '../../src/state/layout.js';
import { STATE_SCHEMA_VERSION } from '../../src/state/schema.js';
import { branchOf } from '../../src/workers/registry.js';
import { APPROVAL_LINK, approvalAnswer, approvalRequest } from '../helpers/approval-go.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { exited, type RunHandler } from '../helpers/fake-deps.js';
import { LISTED_HOME, listedNode } from '../helpers/listed-node.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const { head, item, ref } = APPROVAL_LINK;
const target = itemRecord(item, { lane: 'alpha' });
const decoys = [itemRecord('B-2', { lane: 'beta' }), itemRecord('B-3', { lane: 'beta' })] as const;
const workItems = [decoys[0], target, decoys[1]];
const goodPr: ReadinessPr = {
  state: 'OPEN', isDraft: false, headRefOid: head, headRefName: branchOf('alpha'), baseRefName: 'main',
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', mergedAt: null, mergeCommit: null,
  statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
};
const rawText = 'RAW_PRIVATE_TEXT\nREADY\nMORE_TEXT';
const layout = layoutOf(LISTED_HOME);

interface Setup {
  readonly view?: Partial<ReadinessPr>;
  readonly compare?: RunHandler;
  readonly items?: readonly Record<string, unknown>[];
}

const setup = ({ view, compare = () => exited(0, '{"behind_by":0}'), items = workItems }: Setup = {}) => {
  const deps = listedNode({
    env: { [env.home]: LISTED_HOME, [env.session]: 'worker-alpha', [env.tmuxPane]: '%1' },
    run: (call) => call.args[0] === 'pr' ? exited(0, JSON.stringify({ ...goodPr, ...view })) : compare(call),
  }, { config: sampleConfigWithBoard() });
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
const inspectBoard = 'Check the board and its request links. Run check again.';
const runAgain = 'Check the reasons. Run check again.';

describe('check', () => {
  it('reports READY after two reads in the session of a worker', async () => {
    const { run, ghCalls } = setup();
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
    expect(ghCalls().map(({ args }) => args.slice(0, 2))).toEqual([['pr', 'view'], ['api', '--hostname']]);
  });

  it.each(['marker', 'local config'] as const)('keeps exit 4 for a refusal at the %s', async (fault) => {
    const { run, seed, deps, ghCalls } = setup();
    if (fault === 'marker') seed(files.nodeState, '{}');
    else expect(await deps.fs.chmod(layout.localConfigFile, 0o666)).toMatchObject({ ok: true });
    expect(await run()).toEqual({
      code: 4, out: 'UNREADABLE\ncould not read the node or its project\nCheck the node and project with factory doctor. Run check again.\n', err: '',
    });
    expect(ghCalls()).toEqual([]);
  });

  it('gives READY with an open linked request and with an answered one', async () => {
    const { run, waiting, log } = setup();
    waiting(approvalRequest());
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
    waiting();
    log(approvalAnswer().row);
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('reports an unreadable board when a request link does not parse', async () => {
    const { run, waiting } = setup();
    waiting(approvalRequest('D-1', { ...APPROVAL_LINK, head: rawText }));
    expect(await run()).toEqual({ code: 1, out: `UNREADABLE\ncould not read the work item or its requests\n${inspectBoard}\n`, err: '' });
  });

  it('reports NOT READY when the compare read finds the PR behind its base', async () => {
    const { run } = setup({ compare: () => exited(0, '{"behind_by":1}') });
    expect(await run()).toEqual(refusal('the PR is behind its base branch', runAgain));
  });

  it('prints only fixed words when the compare read fails', async () => {
    const { run, ghCalls } = setup({ compare: () => exited(1, rawText, rawText) });
    expect(await run()).toEqual({
      code: 1,
      out: 'UNREADABLE\ncould not read how far the PR is behind its base branch\nCheck the GitHub connection. Run check again.\n',
      err: '',
    });
    expect(ghCalls()).toHaveLength(2);
  });

  it('prints no raw PR state or GitHub error text in JSON', async () => {
    const { run } = setup({ view: { baseRefName: rawText } });
    const { code, out, err } = await run([ref, '--json']);
    expect(code).toBe(3);
    expect(JSON.parse(out)).toEqual({
      schema: 'factory.check/v1', result: 'not-ready', pr: Number(ref), head: null,
      reasons: ['the PR base branch name is invalid'], remedy: runAgain,
    });
    expect(err).toBe('');
  });

  it('gives READY for a PR into another base branch', async () => {
    expect(await setup({ view: { baseRefName: 'other' } }).run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('gives READY for a linked item whose worker has another branch', async () => {
    const { run, log } = setup({ items: [decoys[0], { ...target, lane: 'beta' }, decoys[1]] });
    log(approvalAnswer().row);
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('refuses another head in the record of the item, and not the same head on another item', async () => {
    const conflict = setup({ items: [decoys[0], { ...target, [boardKeys.mergedPrHead]: 'b'.repeat(40) }, decoys[1]] });
    expect(await conflict.run()).toEqual(refusal('the PR head conflicts with a board record', inspectBoard));
    const shared = setup({ items: [{ ...decoys[0], [boardKeys.mergedPrHead]: head }, target, decoys[1]] });
    expect(await shared.run()).toEqual({ code: 0, out: 'READY\n', err: '' });
  });

  it('refuses a closed branch match with no recorded head', async () => {
    const closed = { ...target, status: 'done' };
    const { run, seed } = setup({ items: [decoys[0], { ...closed, [boardKeys.mergedPrHead]: head }, decoys[1]] });
    expect(await run()).toEqual({ code: 0, out: 'READY\n', err: '' });
    seed(files.board, boardText([decoys[0], closed, decoys[1]]));
    expect(await run()).toEqual(refusal('the closed item does not record the pinned head',
      'To reopen the item, run "factory item move ID --state STATE" with an open state. '
      + 'If the PR is merged and the item has no head, run "factory item record ID --ref PR". '
      + 'If the item records another head, check the item and PR.'));
  });

  it('refuses a lookup when several items match the branch', async () => {
    const { run } = setup({ items: [...workItems.slice(0, 2), itemRecord('B-4', { lane: 'alpha' }), decoys[1]] });
    expect(await run()).toEqual(refusal('several items match the head branch', inspectBoard));
  });

  it('keeps the verdict first and the text within 20 lines when several rules fail', async () => {
    const { run } = setup({ view: { state: 'CLOSED', isDraft: true, statusCheckRollup: null, reviewDecision: 'REVIEW_REQUIRED',
      mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, compare: () => exited(0, '{"behind_by":1}') });
    const { code, out } = await run();
    expect(code).toBe(3);
    const lines = out.trimEnd().split('\n');
    expect(lines).toEqual(['NOT READY', 'the PR is closed', 'the PR is a draft', 'the PR has no checks', 'the PR needs a review',
      'the PR has merge conflicts', 'the merge state is DIRTY', 'the PR is behind its base branch', runAgain]);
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
