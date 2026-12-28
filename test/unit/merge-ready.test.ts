import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { ok } from '../../src/core/result.js';
import { ghTimeoutMs } from '../../src/names.js';
import type { RecipeProject, WorkFacts, WorkHost } from '../../src/recipes/entry.js';
import { mergeWorkFor, readinessFor, readinessPrSchema, readinessReasonsOf, type ReadinessPr } from '../../src/recipes/software/merge-ready.js';
import { recordedMergedPrs } from '../fixtures/merge-ready.js';
import { createFakeDeps, exited } from '../helpers/fake-deps.js';
import { fakeWorkHost } from '../helpers/work-host.js';

const HEAD = 'a'.repeat(40);
const PROJECT: RecipeProject = { id: 'project', path: 'project', url: 'https://github.com/example/project.git', default_branch: 'main' };
const ITEM = { id: 'T-1', title: 'Test item', status: 'open', track: null, stage: null, record: {} };
const TARGET = { pr: 12, project: PROJECT };
const PASS = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' } as const;
const GOOD: ReadinessPr = {
  state: 'OPEN', isDraft: false, headRefOid: HEAD, headRefName: 'worker/example',
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', mergedAt: null, statusCheckRollup: [PASS],
};
const WORK: WorkFacts = { project: PROJECT, headConflict: null };
const VALID_HOST: Partial<WorkHost> = {
  find: async () => ok({ kind: 'found', item: ITEM }),
  facts: async () => ok(WORK),
};
const HOSTILE = 'UNTRUSTED_TEXT';
const notReady = (...reasons: string[]) => ({ kind: 'not-ready', reasons });

describe('readinessReasonsOf', () => {
  it('accepts a clean PR with passed checks', () => {
    expect(readinessReasonsOf(GOOD)).toEqual([]);
  });

  it('accepts an empty review decision and a merge state of HAS_HOOKS', () => {
    const pr: ReadinessPr = { ...GOOD, reviewDecision: '', mergeStateStatus: 'HAS_HOOKS' };
    expect(readinessReasonsOf(pr)).toEqual([]);
  });

  it.each<[Partial<ReadinessPr>, string]>([
    [{ isDraft: true }, 'the PR is a draft'],
    [{ statusCheckRollup: null }, 'the PR has no checks'],
    [{ statusCheckRollup: [] }, 'the PR has no checks'],
    [{ statusCheckRollup: [PASS, { __typename: 'StatusContext', state: 'PENDING' }] }, 'the PR has pending checks'],
    [{ statusCheckRollup: [PASS, { ...PASS, conclusion: 'FAILURE' }] }, 'the PR has failed checks'],
    [{ reviewDecision: 'CHANGES_REQUESTED' }, 'the review requires changes'],
    [{ reviewDecision: 'REVIEW_REQUIRED' }, 'the PR needs a review'],
    [{ mergeStateStatus: 'DIRTY' }, 'the merge state is DIRTY'],
    [{ mergeStateStatus: 'BLOCKED' }, 'the merge state is BLOCKED'],
    [{ mergeStateStatus: 'BEHIND' }, 'the merge state is BEHIND'],
    [{ mergeStateStatus: 'UNSTABLE' }, 'the merge state is UNSTABLE'],
    [{ mergeStateStatus: 'DRAFT' }, 'the merge state is DRAFT'],
    [{ mergeable: 'CONFLICTING' }, 'the PR has merge conflicts'],
    [{ state: 'CLOSED' }, 'the PR is closed'],
    [{ state: 'MERGED', mergedAt: '2026-11-23T00:18:48Z' }, 'the PR is already merged'],
  ])('gives the fixed reason for %j', (change, reason) => {
    expect(readinessReasonsOf({ ...GOOD, ...change })).toEqual([reason]);
  });

  it('lists failed and pending checks when both apply', () => {
    const pr: ReadinessPr = { ...GOOD, statusCheckRollup: [{ ...PASS, conclusion: 'FAILURE' }, { ...PASS, status: 'QUEUED' }] };
    expect(readinessReasonsOf(pr)).toEqual(['the PR has failed checks', 'the PR has pending checks']);
  });
});

interface Answer {
  readonly view?: Record<string, unknown>;
  readonly host?: Partial<WorkHost>;
  readonly target?: Parameters<typeof readinessFor>[2];
}

const setup = ({ view = GOOD, host }: Answer = {}) => {
  const order: string[] = [];
  const deps = createFakeDeps({ run: (call) => {
    order.push(call.args[0] ?? 'no argument');
    return exited(0, JSON.stringify(view));
  } });
  const { work, calls } = fakeWorkHost({ ...VALID_HOST, ...host });
  const steps: Pick<WorkHost, 'find' | 'facts'> = {
    find: (query) => { order.push('find'); return work.find(query); },
    facts: (target) => { order.push('facts'); return work.facts(target); },
  };
  return { work: { ...work, ...steps }, steps, order, deps, calls };
};

const runWith = (answer: Answer = {}) => {
  const world = setup(answer);
  return { ...world, result: readinessFor(world.deps, world.steps, answer.target ?? TARGET) };
};

const mergeWith = (answer: Answer = {}) => {
  const world = setup(answer);
  const { project, ...pin } = answer.target ?? TARGET;
  return { ...world, result: mergeWorkFor(world.deps, {
    ...pin, repo: 'example/project', method: 'squash', project: { id: project.id, work: world.work },
  }) };
};

const withFacts = (change: Partial<WorkFacts>): Partial<WorkHost> => ({ facts: async () => ok({ ...WORK, ...change }) });

const expectUnreadable = async (result: ReturnType<typeof readinessFor>, cause: string) => {
  const value = await result;
  expect(value).toMatchObject({ kind: 'unreadable', cause });
  expect(JSON.stringify(value)).not.toContain(HOSTILE);
};

const FOUND = { kind: 'found', id: ITEM.id } as const;

/** Each reason of the board that gives no item, with the host that shows it and the reads of the board. */
const OTHER_PROJECT = { ...PROJECT, id: 'other' };
const NO_ITEM: readonly (readonly [string, Partial<WorkHost>, string, readonly string[]])[] = [
  ['a board that can not be read', { find: async () => failure('cannot read board.json', 'Check the board.') }, 'cannot read board.json', ['find']],
  ['facts that can not be read', { facts: async () => failure('the link is invalid', 'Check the link.') }, 'the link is invalid', ['find', 'facts']],
  ['no item or several items', { find: async () => ok({ kind: 'lookup', cause: 'several items match the head branch' }) },
    'several items match the head branch', ['find']],
  ['an item of another project', withFacts({ project: OTHER_PROJECT }), 'the project of the item does not match the PR project', ['find', 'facts']],
  ['an item with another recorded head', withFacts({ headConflict: 'T-1 records another head already' }), 'T-1 records another head already', ['find', 'facts']],
];

describe('readinessFor', () => {
  it('reads the view, the item and the facts in that order, with a single read at each step', async () => {
    const { result, order, calls, deps } = runWith();
    expect(await result).toEqual({ kind: 'ready', pr: GOOD, repo: 'example/project', item: FOUND });
    expect(order).toEqual(['pr', 'find', 'facts']);
    expect(deps.calls).toMatchObject([{ command: 'gh', args: [
      'pr', 'view', '--repo', 'github.com/example/project', '--json',
      'state,isDraft,headRefOid,headRefName,mergeable,mergeStateStatus,reviewDecision,mergedAt,statusCheckRollup',
      '--', '12',
    ], timeoutMs: ghTimeoutMs }]);
    expect(calls).toEqual([
      ['find', { point: 'merge', ref: '12', branch: GOOD.headRefName, recordedHead: HEAD }],
      ['facts', { item: ITEM.id, ref: '12', head: HEAD, project: PROJECT.id }],
    ]);
  });

  it.each(NO_ITEM)('is ready with no item, and gives the reason, for %s', async (_name, host, reason, reads) => {
    const { result, order } = runWith({ host });
    expect(await result).toEqual({ kind: 'ready', pr: GOOD, repo: 'example/project', item: { kind: 'none', reason } });
    expect(order).toEqual(['pr', ...reads]);
  });

  it.each(recordedMergedPrs)('gives the manual verdict at the recorded head of PR $number', async ({ number, view }) => {
    const sanitizedView = { ...view, headRefName: GOOD.headRefName };
    expect(readinessPrSchema.safeParse(sanitizedView).success).toBe(true);
    const { result, order } = runWith({ view: sanitizedView, target: { ...TARGET, pr: number } });
    expect(await result).toEqual(notReady(
      'the PR is already merged', 'GitHub has not determined if the PR can merge', 'GitHub has not determined the merge state',
    ));
    expect(order).toEqual(['pr']);
  });

  it.each<[Partial<ReadinessPr>, string]>([
    [{ mergeable: 'UNKNOWN' }, 'GitHub has not determined if the PR can merge'],
    [{ mergeStateStatus: 'UNKNOWN' }, 'GitHub has not determined the merge state'],
  ])('is not ready for %j and does not repeat the view', async (change, reason) => {
    const { result, order } = runWith({ view: { ...GOOD, ...change } });
    expect(await result).toEqual(notReady(reason));
    expect(order).toEqual(['pr']);
  });

  it('accepts 99 passed checks', async () => {
    const { result } = runWith({ view: { ...GOOD, statusCheckRollup: Array.from({ length: 99 }, () => PASS) } });
    expect(await result).toMatchObject({ kind: 'ready' });
  });

  it.each([100, 101])('refuses an incomplete rollup of %i check contexts', async (length) => {
    const { result } = runWith({ view: { ...GOOD, statusCheckRollup: Array.from({ length }, () => PASS) } });
    expect(await result).toEqual(notReady('the PR has 100 or more check contexts'));
  });

  it.each([
    { futureField: HOSTILE }, { state: HOSTILE }, { mergeable: HOSTILE }, { mergeStateStatus: HOSTILE }, { reviewDecision: HOSTILE },
    { mergedAt: HOSTILE }, { headRefOid: 'a'.repeat(39) }, { headRefName: HOSTILE.repeat(30) },
    { statusCheckRollup: [{ ...PASS, status: HOSTILE }] }, { statusCheckRollup: [], headRefName: HOSTILE.repeat(21_000) },
  ])('refuses an invalid view without repeating the answer', async (change) => {
    const { result, order } = runWith({ view: { ...GOOD, ...change } });
    await expectUnreadable(result, 'could not read the PR facts');
    expect(order).toEqual(['pr']);
  });

  it('does not run gh with a short pin', async () => {
    const { result, order } = runWith({ target: { ...TARGET, head: HEAD.slice(0, 7) } });
    await expectUnreadable(result, 'the head is not a full SHA');
    expect(order).toEqual([]);
  });

  it('does not run gh for a project URL on another host', async () => {
    const project = { ...PROJECT, url: `https://example.net/${HOSTILE}/project` };
    const { result, order } = runWith({ target: { ...TARGET, project } });
    await expectUnreadable(result, 'the project does not name a repo on github.com');
    expect(order).toEqual([]);
  });

  it('refuses a mismatch with the pinned head before other reads', async () => {
    const { result, order } = runWith({ target: { ...TARGET, head: 'b'.repeat(40) } });
    expect(await result).toEqual({ kind: 'head-moved', head: HEAD });
    expect(order).toEqual(['pr']);
  });
});

describe('mergeWorkFor', () => {
  const FAILED = { ...PASS, conclusion: 'FAILURE' } as const;
  const QUEUED = { ...PASS, status: 'QUEUED', conclusion: null } as const;
  const headLine = (checks: string) => `PR 12 at ${HEAD}: ${checks}.`;

  it('gives one state line for a clean PR, after one view', async () => {
    const { result, order } = mergeWith();
    expect(await result).toEqual({
      kind: 'work', merged: false, pr: GOOD, repo: 'example/project', item: FOUND, state: [headLine('1 check passed')], clean: true,
    });
    expect(order).toEqual(['pr', 'find', 'facts']);
  });

  it.each<[Partial<ReadinessPr>, readonly string[]]>([
    [{ statusCheckRollup: [PASS, FAILED, FAILED, QUEUED] }, [headLine('2 checks failed, 1 check pending')]],
    [{ statusCheckRollup: [] }, [headLine('the PR has no checks')]],
    [{ statusCheckRollup: Array.from({ length: 100 }, () => PASS) }, [headLine('100 checks passed'), 'State: the PR has 100 or more check contexts.']],
    [{ isDraft: true, reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'BLOCKED' }, [
      headLine('1 check passed'), 'State: the PR is a draft; the review requires changes; the merge state is BLOCKED.',
    ]],
    [{ state: 'CLOSED' }, [headLine('1 check passed'), 'State: the PR is closed.']],
    [{ mergeStateStatus: 'BEHIND' }, [headLine('1 check passed'), 'State: the merge state is BEHIND.']],
  ])('gives the work and names the state for %j', async (change, state) => {
    const { result } = mergeWith({ view: { ...GOOD, ...change } });
    expect(await result).toMatchObject({ kind: 'work', merged: false, state, clean: false });
  });

  it('gives a merged PR with its item, with and without a pin', async () => {
    const view = { ...GOOD, state: 'MERGED', mergedAt: '2026-11-23T00:18:48Z', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    for (const target of [TARGET, { ...TARGET, head: HEAD }]) {
      const { result, order } = mergeWith({ view, target });
      expect(await result).toMatchObject({ kind: 'work', merged: true, pr: view, item: FOUND, state: [] });
      expect(order).toEqual(['pr', 'find', 'facts']);
    }
  });

  it('does not accept a merged PR without the merge time', async () => {
    const { result, order } = mergeWith({ view: { ...GOOD, state: 'MERGED' } });
    expect(await result).toEqual({ kind: 'unreadable', cause: 'the merged PR has no merge time' });
    expect(order).toEqual(['pr']);
  });

  it('stops at another head than the pin, before other reads', async () => {
    const { result, order } = mergeWith({ target: { ...TARGET, head: 'b'.repeat(40) } });
    expect(await result).toEqual({ kind: 'head-moved', head: HEAD });
    expect(order).toEqual(['pr']);
  });

  it.each(NO_ITEM)('gives the work with no item, and the reason, for %s', async (_name, host, reason) => {
    const { result } = mergeWith({ host });
    expect(await result).toEqual({
      kind: 'work', merged: false, pr: GOOD, repo: 'example/project', item: { kind: 'none', reason }, state: [headLine('1 check passed')], clean: true,
    });
  });
});
