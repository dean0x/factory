import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CheckedRecord, RecipeProject, RecordCheckInput } from '../../src/recipes/entry.js';
import { recipes } from '../../src/recipes/index.js';
import { softwareBoard } from '../../src/recipes/software/board.js';
import { softwareRecordCheck } from '../../src/recipes/software/record.js';
import { createFakeDeps, exited, type RunCall, type RunHandler } from '../helpers/fake-deps.js';
import { publishRecipe } from '../helpers/publish-recipe.js';

const MERGE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

const goodPr = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
  state: 'MERGED',
  mergedAt: '2026-11-12T10:00:00Z',
  mergeCommit: { oid: MERGE_SHA },
  headRefOid: HEAD_SHA,
  ...change,
});

const PROJECT: RecipeProject = { id: 'web', path: 'web', url: 'https://github.com/acme/web.git', default_branch: 'main' };

const inputOf = (change: Partial<RecordCheckInput> = {}): RecordCheckInput => ({
  ref: '12',
  project: PROJECT,
  ...change,
});

/** The fake world: `gh` gives the PR, and no other command answers. */
const world = (pr: Record<string, unknown> = goodPr()): { readonly calls: RunCall[]; readonly run: RunHandler } => {
  const calls: RunCall[] = [];
  const run: RunHandler = (call) => {
    calls.push(call);
    return call.command === 'gh' ? exited(0, JSON.stringify(pr)) : exited(128, '', 'fatal: not a ref');
  };
  return { calls, run };
};

const check = (fake: ReturnType<typeof world>, input: RecordCheckInput): Promise<CliResult<CheckedRecord>> =>
  softwareRecordCheck.check(createFakeDeps({ run: fake.run }), input);

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected a refusal');
  return result.error;
};

describe('the record check in the registry', () => {
  it('is held by the software recipe', () => {
    const entry = recipes.find((candidate) => candidate.id === 'software');
    expect(entry?.recordCheck).toBe(softwareRecordCheck);
  });

  it('names the merge approval point of the software recipe', () => {
    const entry = recipes.find((candidate) => candidate.id === 'software');
    expect(entry?.recordCheck?.point).toBe('merge');
    expect(entry?.approvalPoints.map(({ id }) => id)).toContain(entry?.recordCheck?.point);
  });

  it('is not held by a recipe that gives none', () => {
    expect(publishRecipe.recordCheck).toBeUndefined();
  });

  it('gives the words for the help of the command', () => {
    expect(softwareRecordCheck.summary).toBe('record a merged PR');
    expect(softwareRecordCheck.refHelp).toContain('the number of the PR');
    expect(softwareRecordCheck.refHelp).toContain('never merges a PR');
  });
});

describe('the software record check: the reference', () => {
  it('gives a PR number of one to nine digits as the checked reference', () => {
    expect(softwareRecordCheck.parseRef('12')).toEqual({ ok: true, value: '12' });
  });

  it.each(['', '0', '012', '-1', '1.5', ' 12', '12abc', '1234567890'])('refuses %j as a usage error (exit 2)', (text) => {
    const result = softwareRecordCheck.parseRef(text);
    expect(exitCodeOf[errorOf(result).kind]).toBe(2);
  });
});

describe('the software record check: the head', () => {
  it('accepts exactly 40 lowercase hex digits without a change', () => {
    const head = '0123456789abcdef'.repeat(2) + '01234567';
    expect(softwareRecordCheck.parseHead(head)).toEqual({ ok: true, value: head });
  });

  it.each(['', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), ` ${HEAD_SHA}`, `${HEAD_SHA}\n`])(
    'refuses the head %j as a usage error',
    (text) => {
      expect(softwareRecordCheck.parseHead(text)).toMatchObject({ ok: false, error: { kind: 'usage' } });
    },
  );
});

describe('the software record check: a merged PR', () => {
  it('gives a stage of the recipe, the checked reference, the head of the PR and a summary with the merge commit', async () => {
    const fake = world();
    const done = await check(fake, inputOf());
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(softwareBoard.stages).toContain(done.value.stage);
    expect(done.value).toMatchObject({ stage: 'merged', ref: '12', head: HEAD_SHA, summary: `PR 12, merge commit ${MERGE_SHA}` });
    expect(done.value.head).not.toBe(MERGE_SHA);
  });

  it('makes one gh call for the repo in the URL of the project, with or without a default branch', async () => {
    for (const project of [PROJECT, { id: 'web', path: 'web', url: PROJECT.url }]) {
      const fake = world();
      expect((await check(fake, inputOf({ project }))).ok).toBe(true);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]).toMatchObject({ command: 'gh', args: expect.arrayContaining(['github.com/acme/web', '12']) });
    }
  });

  it('gives a summary with no commit when GitHub names no merge commit', async () => {
    expect(await check(world(goodPr({ mergeCommit: null })), inputOf())).toMatchObject({
      ok: true, value: { head: HEAD_SHA, summary: 'PR 12, no merge commit' },
    });
  });

  it.each([
    ['an open PR', goodPr({ state: 'OPEN', mergedAt: null, mergeCommit: null })],
    ['a PR that was closed without a merge', goodPr({ state: 'CLOSED', mergedAt: null, mergeCommit: null })],
  ])('refuses %s with exit 1', async (_name, pr) => {
    const error = errorOf(await check(world(pr), inputOf()));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('PR 12: the PR is not merged');
  });
});

describe('the software record check: the faults that stop before gh runs', () => {
  it.each(['0', '012', 'abc'])('refuses the reference %j with exit 2 and calls neither gh nor git', async (ref) => {
    const fake = world();
    expect(exitCodeOf[errorOf(await check(fake, inputOf({ ref }))).kind]).toBe(2);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['a project URL that is not on GitHub', { ...PROJECT, url: 'https://gitlab.com/acme/web.git' }],
    ['a project with no URL', { id: 'web', path: 'web', default_branch: 'main' }],
  ])('refuses %s with exit 1 and calls neither gh nor git', async (_name, project) => {
    const fake = world();
    expect(exitCodeOf[errorOf(await check(fake, inputOf({ project }))).kind]).toBe(1);
    expect(fake.calls).toEqual([]);
  });

});
