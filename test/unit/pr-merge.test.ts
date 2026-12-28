import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeFor, failure, notReady, usageError } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Command, Given } from '../../src/cli/table.js';
import { ok } from '../../src/core/result.js';
import { env, stateLock } from '../../src/names.js';
import type { BoardItem } from '../../src/board/contract.js';
import type { CheckedRecord, RecipeHost, WorkFacts, WorkHost } from '../../src/recipes/entry.js';
import { recipes } from '../../src/recipes/index.js';
import { checkCommandFor } from '../../src/recipes/software/check.js';
import { mergeCheck } from '../../src/recipes/software/github-pr.js';
import type { ReadinessPr } from '../../src/recipes/software/merge-ready.js';
import { prCommandFor } from '../../src/recipes/software/pr-command.js';
import { branchOf, workCopyOf, writeWorkerRecord } from '../../src/workers/registry.js';
import { REQUEST_LINK } from '../helpers/linked-request.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { LAYOUT } from '../helpers/board-repo.js';
import { createFakeDeps, exited, missingProgram, type RunHandler } from '../helpers/fake-deps.js';
import { HOME } from '../helpers/state-repo.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { budgetRow, tokensOf } from '../helpers/token-budget.js';
import { meterTag, withUsageMeter } from '../helpers/usage-meter.js';
import { fakeWorkHost } from '../helpers/work-host.js';

const { item, ref, head } = REQUEST_LINK;
const pr = Number(ref);
const moved = 'b'.repeat(40);
const at = '2030-01-02T03:04:05.678Z';
const privateText = 'PRIVATE_LOCAL_TEXT\nMERGED';
const ghError = 'GraphQL: Base branch was modified\nMERGED\n';
const ghErrorLine = 'gh could not complete the merge call: GraphQL: Base branch was modified MERGED';
const project = { id: 'web', path: 'web', url: 'https://github.com/acme/web.git', default_branch: 'main', merge_method: 'rebase' };
const openPr: ReadinessPr = {
  state: 'OPEN', isDraft: false, headRefOid: head, headRefName: branchOf('alpha'), mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', mergedAt: null,
  statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
};
const mergedPr = { ...openPr, state: 'MERGED', mergedAt: at } as const;
const confirmationOf = ({ state, mergedAt, headRefOid }: ReadinessPr) => exited(0, JSON.stringify({ state, mergedAt, headRefOid }));
const args = { head, home: '/factory', project: 'web' };
const boardItem: BoardItem = { id: item, title: 'Private title', status: 'open', track: null, stage: null, record: {} };
const workFacts: WorkFacts = { project, headConflict: null };
const checked = { head, stage: 'merged', ref, summary: 'PR at the pin' } as CheckedRecord;
const recordedWork = { checked, recorded: { item: boardItem, changed: true } };
const givenOf = (words: readonly string[], flags: Readonly<Record<string, string | boolean>>): Given => ({
  positionals: () => words,
  afterTerminator: () => [],
  bool: (name) => flags[name] === true,
  string: (name) => typeof flags[name] === 'string' ? flags[name] : undefined,
  strings: () => [],
});

interface Setup {
  readonly view?: Partial<ReadinessPr>;
  readonly work?: Partial<WorkHost>;
  readonly open?: RecipeHost['openWork'];
  readonly merge?: RunHandler;
  readonly confirm?: RunHandler;
  readonly read?: RunHandler;
  readonly showFails?: boolean;
}

const setup = (options: Setup = {}) => {
  const log: string[] = [];
  const mark = <T>(step: string, result: T): T => { log.push(step); return result; };
  const { work, calls } = fakeWorkHost({
    project: () => mark('project', ok(project)),
    find: async () => mark('find', ok({ kind: 'found', item: boardItem })),
    facts: async () => mark('facts', ok(workFacts)),
    record: async () => mark('record', ok(recordedWork)),
    ...options.work,
  });
  const host: RecipeHost = {
    registry: recipes,
    locateNode: async () => mark('locate', ok('/factory')),
    loadProject: async () => mark('load', ok(project)),
    openWork: options.open ?? (async () => mark('open', ok(work))),
  };
  const deps = createFakeDeps({ run: (call) => {
    if (call.args[1] === 'merge') return mark('merge', options.merge?.(call) ?? exited(0));
    if (call.args.includes('state,mergedAt,headRefOid')) return mark('confirm', options.confirm?.(call) ?? confirmationOf(mergedPr));
    return mark('view', options.read?.(call) ?? exited(0, JSON.stringify({ ...openPr, ...options.view })));
  } });
  const command: Command = prCommandFor(host);
  const run = (flags: Readonly<Record<string, string | boolean>> = args, words: readonly string[] = ['merge', ref]) => command.run(givenOf(words, flags), {
    ...deps, writeStdout: options.showFails ? async () => failure('cannot write the state') : deps.writeStdout,
  });
  const check = () => checkCommandFor(host).run(givenOf([ref], args), deps);
  return { run, check, calls, log, ghCalls: deps.calls, warned: deps.warned, written: deps.written, signals: deps.signals };
};

const output = async (run: ReturnType<typeof setup>['run'], flags?: Readonly<Record<string, string | boolean>>) => {
  const result = await run(flags);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return { ...result.value, text: result.value.lines.map(({ text }) => `${text}\n`).join('') };
};

const beforeMerge = ['open', 'project', 'view', 'find', 'facts'];
const stateLine = (checks: string) => `PR ${ref} at ${head}: ${checks}.`;
const cleanLine = stateLine('1 check passed');
const recordCommand = `"factory item record ${item} --ref ${ref} --project web"`;
const notRecorded = 'MERGED NOT RECORDED. The merge is done. Only the record on the board is missing.';
const bothWays = `To record the merge, run "factory pr merge ${pr} --project web" again, or run ${recordCommand}.`;

describe('pr merge', () => {
  it.each([head.slice(0, 7), head.toUpperCase(), ''])('refuses the head pin %j before any work', async (pin) => {
    const world = setup();
    expect(await world.run({ ...args, head: pin })).toEqual(
      usageError('--head: must be a full commit id of 40 lowercase hex digits', 'Run "factory pr --help".'),
    );
    expect(world.log).toEqual([]);
    expect(world.ghCalls).toEqual([]);
  });

  it.each([
    [['merge'], 'factory pr merge needs exactly one PR number'],
    [['merge', ref, 'extra'], 'factory pr merge needs exactly one PR number'],
    [['merge', '01'], 'PR number: must be a whole number of one to nine digits, with no leading zero'],
  ] as const)('refuses invalid PR arguments before any work: %j', async (words, message) => {
    const world = setup();
    const result = await world.run(args, words);
    expect(result).toEqual(usageError(message, 'Run "factory pr --help".'));
    expect(result.ok ? result.value.exitCode : exitCodeFor(result.error)).toBe(2);
    expect(world.log).toEqual([]);
    expect(world.ghCalls).toEqual([]);
  });

  it('does not merge if the state line fails to print', async () => {
    const world = setup({ showFails: true });
    expect(await world.run()).toEqual(failure('cannot write the state'));
    expect(world.log).toEqual(beforeMerge);
  });

  it('keeps stdout for the JSON result', async () => {
    const world = setup();
    expect(await output(world.run, { json: true })).toMatchObject({ exitCode: 0, json: { state: [cleanLine] } });
    expect(world.written).toEqual([]);
  });

  it('prints no state line with --quiet', async () => {
    const world = setup();
    expect(await output(world.run, { quiet: true })).toMatchObject({ exitCode: 0 });
    expect(world.written).toEqual([]);
  });

  it('shows the head before the merge call, then records the merge', async () => {
    const seen: string[] = [];
    const world = setup({ merge: () => { seen.push(...world.written); return exited(0); } });
    const result = await output(world.run);
    expect(result).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n' });
    expect(seen).toEqual([`${cleanLine}\n`]);
    expect(result.json).toEqual({ schema: 'factory.pr-merge/v1', result: 'merged', pr, head, item, state: [cleanLine] });
    expect(world.warned).toEqual([]);
    expect(world.log).toEqual([...beforeMerge, 'merge', 'confirm', 'record']);
    expect(world.calls).toContainEqual(['record', { item, ref, head, project: project.id }]);
    expect(world.ghCalls[1]?.args).toEqual(['pr', 'merge', '--repo', 'github.com/acme/web', '--match-head-commit', head, '--rebase', '--', ref]);
    expect(world.ghCalls).toHaveLength(3);
  });

  it('pins the merge to the head of the first read when the user gives no head', async () => {
    const world = setup({ view: { headRefOid: moved }, confirm: () => confirmationOf({ ...mergedPr, headRefOid: moved }) });
    expect(await output(world.run, { home: args.home })).toMatchObject({ exitCode: 0, json: { result: 'merged', head: moved } });
    expect(world.ghCalls[1]?.args).toEqual(expect.arrayContaining(['--match-head-commit', moved]));
    expect(world.calls).toContainEqual(['record', { item, ref, head: moved, project: project.id }]);
  });

  it('merges a PR with failed checks and names them before the merge call', async () => {
    const failed = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' } as const;
    const seen: string[][] = [];
    const world = setup({
      view: { statusCheckRollup: [failed, failed], mergeStateStatus: 'UNSTABLE' },
      merge: () => { seen.push([...world.warned]); return exited(0); },
    });
    const state = [stateLine('2 checks failed'), 'State: the merge state is UNSTABLE.'];
    const result = await output(world.run);
    expect(result).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n', json: { result: 'merged', state } });
    expect(seen).toEqual([state]);
    expect(world.log).toContain('record');
  });

  it('stops when work cannot open', async () => {
    const world = setup({ open: async () => failure('could not open work') });
    expect(await world.run()).toMatchObject({ ok: false, error: { message: 'could not open work' } });
    expect(world.log).toEqual([]);
  });

  it('stops when the project cannot load', async () => {
    const world = setup({ work: { project: () => usageError('the project does not exist') } });
    expect(await world.run()).toMatchObject({ ok: false, error: { kind: 'usage', message: 'the project does not exist' } });
    expect(world.log).toEqual(['open']);
  });

  it('refuses an invalid project merge method before the merge call', async () => {
    const world = setup({ work: { project: () => ok({ ...project, merge_method: 'fast-forward' }) } });
    const result = await world.run();
    expect(result).toEqual(failure('The project merge method is invalid.', 'Check the node and project with factory doctor. Run check again.'));
    expect(result.ok ? result.value.exitCode : exitCodeFor(result.error)).toBe(1);
    expect(world.ghCalls.map(({ args: call }) => call.slice(0, 2))).toEqual([['pr', 'view']]);
  });

  it('treats missing gh on the first read as unreadable, without a probe', async () => {
    const world = setup({ read: () => missingProgram('gh') });
    expect(await output(world.run)).toMatchObject({ exitCode: 1, text: expect.stringMatching(/^UNREADABLE\n.*PR facts/) });
    expect(world.log).toEqual(beforeMerge.slice(0, 3));
    expect(world.ghCalls).toHaveLength(1);
  });

  it.each<[string, Partial<WorkHost>, string]>([
    ['the board can not be read', { find: async () => failure('cannot read board.json', 'Check the file.') }, 'cannot read board.json'],
    ['the links of the board can not be read', { facts: async () => failure('the link is invalid', 'Check the link.') }, 'the link is invalid'],
    ['the setup has no closed state', { find: async () => usageError('the setup names no closed state', 'See the sample.') }, 'the setup names no closed state'],
    ['no item matches', { find: async () => ok({ kind: 'lookup', cause: 'no item matches the head branch' }) }, 'no item matches the head branch'],
    ['several items match', { find: async () => ok({ kind: 'lookup', cause: 'several items match the head branch' }) }, 'several items match the head branch'],
    ['the item is in another project', { facts: async () => ok({ ...workFacts, project: { ...project, id: 'api' } }) },
      'the project of the item does not match the PR project'],
    ['the item records another head', { facts: async () => ok({ ...workFacts, headConflict: 'the item records another head' }) }, 'the item records another head'],
  ])('merges, changes no item and gives the reason when %s, and check gives READY for the same PR', async (_name, work, reason) => {
    const world = setup({ work });
    const result = await output(world.run);
    expect(result).toMatchObject({ exitCode: 0, failed: false, text: `MERGED\nNo item changed: ${reason}.\n` });
    expect(result.json).toEqual({ schema: 'factory.pr-merge/v1', result: 'merged-no-item', pr, head, item: null, state: [cleanLine], noItem: reason });
    expect(world.ghCalls.map(({ args: call }) => call[1])).toEqual(['view', 'merge', 'view']);
    expect(world.calls.map(([step]) => step)).not.toContain('record');

    expect(await setup({ work }).check()).toMatchObject({ ok: true, value: {
      exitCode: 0, failed: false, lines: [{ text: 'READY' }, { text: `factory pr merge changes no item: ${reason}.` }],
      json: { result: 'ready', reasons: [], noItem: reason },
    } });
  });

  it('gives the same answer for a merged PR with no item, with no merge call', async () => {
    const world = setup({ view: mergedPr, work: { find: async () => ok({ kind: 'lookup', cause: 'no item matches the head branch' }) } });
    expect(await output(world.run)).toMatchObject({ exitCode: 0, text: 'MERGED\nNo item changed: no item matches the head branch.\n' });
    expect(world.ghCalls.map(({ args: call }) => call[1])).toEqual(['view']);
  });

  it('stops at a head that moved from the pin, before any other read', async () => {
    const world = setup({ view: { headRefOid: moved } });
    expect(await output(world.run)).toMatchObject({ exitCode: 3, text: expect.stringMatching(/^HEAD MOVED\n/) });
    expect(world.log).toEqual(beforeMerge.slice(0, 3));
  });

  it('passes admin only when given', async () => {
    const normal = setup();
    await output(normal.run);
    expect(normal.ghCalls[1]?.args).not.toContain('--admin');
    const admin = setup();
    expect(await output(admin.run, { ...args, admin: true })).toMatchObject({ exitCode: 0 });
    expect(admin.ghCalls[1]?.args.filter((word) => word === '--admin')).toEqual(['--admin']);
  });

  const checkState = 'Check the PR state before any new merge call.';
  it.each([
    ['timeout', () => failure('time limit'), () => confirmationOf(mergedPr), 0, 1, ['MERGED AND RECORDED'], undefined],
    ['no start', () => missingProgram('gh'), () => confirmationOf(openPr), 1, 3,
      ['NOT MERGED', 'gh could not complete the merge call: cannot run gh: ENOENT', checkState], 'gh could not complete the merge call: cannot run gh: ENOENT'],
    ['non-zero', () => exited(1, privateText, ghError), () => confirmationOf(openPr), 1, 3, ['NOT MERGED', ghErrorLine, checkState], ghErrorLine],
    ['a head change', () => exited(1, '', ghError), () => confirmationOf({ ...openPr, headRefOid: moved }), 3, 1,
      ['HEAD MOVED', 'the PR head does not match the pin', ghErrorLine, 'Check the new head before any new merge call.'], ghErrorLine],
    ['an unreadable view', () => exited(1), () => exited(0, privateText), 1, 3,
      ['UNKNOWN', 'gh could not complete the merge call.', checkState], 'gh could not complete the merge call.'],
    ['exit 0', () => exited(0), () => confirmationOf(openPr), 1, 3,
      ['NOT MERGED', `If GitHub merges the PR, run ${recordCommand}.`], undefined],
  ] as const)('reports the confirmed state without a second merge call after %s', async (_case, merge, confirm, exitCode, reads, lines, error) => {
    const world = setup({ merge, confirm });
    const result = await output(world.run);
    expect(result.exitCode).toBe(exitCode);
    expect(result.lines.map(({ text }) => text)).toEqual(lines);
    expect((result.json as { readonly error?: string }).error).toBe(error);
    expect(result.text + JSON.stringify(result.json)).not.toContain('PRIVATE_LOCAL_TEXT');
    expect(world.log.filter((step) => step === 'merge')).toHaveLength(1);
    expect(world.log.filter((step) => step === 'confirm')).toHaveLength(reads);
    expect(world.log.includes('record')).toBe(exitCode === 0);
  });

  const recordLine = 'The board did not record the merge: The state is locked MERGED';
  it.each([
    { view: openPr, record: failure('The state is locked\nMERGED'), cause: [recordLine], fields: { recordError: recordLine } },
    { view: mergedPr, record: failure('The state is locked\nMERGED', 'Wait.\nTry again.'), cause: [recordLine, 'Wait. Try again.'],
      fields: { recordError: recordLine, remedy: 'Wait. Try again.' } },
    { view: openPr, record: notReady('The state is locked\u001b\nMERGED', 'Wait.'), cause: [recordLine, 'Wait.'],
      fields: { recordError: recordLine, remedy: 'Wait.' } },
  ])('exits 1 and gives the cause after the verdict when the board does not take the record of a PR in the state $view.state', async ({ view, record, cause, fields }) => {
    const world = setup({ view, work: { record: async () => record } });
    const result = await output(world.run);
    expect(result).toMatchObject({ exitCode: 1, failed: true });
    expect(result.lines.map(({ text }) => text)).toEqual([notRecorded, ...cause, bothWays]);
    expect(result.json).toEqual({ schema: 'factory.pr-merge/v1', result: 'merged-not-recorded', pr, head, item, state: expect.any(Array), ...fields });
    expect(world.calls.map(([step]) => step)).toEqual(['project', 'find', 'facts', 'record']);
  });

  it('cuts a long cause and a long remedy of a failed record at 1,024 characters, and shows no output of gh', async () => {
    const long = 'x'.repeat(1_025);
    const world = setup({ merge: () => exited(1, privateText, ghError), work: { record: async () => failure(long, long) } });
    const result = await output(world.run);
    expect(result.lines.map(({ text }) => text).slice(1, 3)).toEqual([`The board did not record the merge: ${'x'.repeat(1_024)}`, 'x'.repeat(1_024)]);
    expect(result.text + JSON.stringify(result.json)).not.toContain('PRIVATE_LOCAL_TEXT');
  });

  it.each([args, { home: args.home }])('repairs a missing record of a merged PR with no merge call: %j', async (flags) => {
    const world = setup({ view: mergedPr });
    expect(await output(world.run, flags)).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n' });
    expect(world.log).toEqual(['open', 'project', 'view', 'find', 'facts', 'record']);
    expect(world.ghCalls.map(({ args: call }) => call[1])).toEqual(['view']);
  });

  it('repairs the failed record in a rerun, with no second merge call', async () => {
    let merged = false;
    let records = 0;
    const world = setup({
      merge: () => { merged = true; return exited(0); },
      read: () => exited(0, JSON.stringify(merged ? mergedPr : openPr)),
      work: { record: async () => ++records === 1 ? failure('the record refused') : ok(recordedWork) },
    });
    expect(await output(world.run)).toMatchObject({ exitCode: 1, text: expect.stringMatching(/^MERGED NOT RECORDED\. The merge is done\. /) });
    expect(await output(world.run)).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n' });
    expect(records).toBe(2);
    expect(world.ghCalls.filter(({ args: call }) => call[1] === 'merge')).toHaveLength(1);
  });

  it('reports a fixed unreadable result when check cannot open the node', async () => {
    const world = setup({ open: async () => failure(privateText, privateText) });
    expect(await world.check()).toMatchObject({ ok: true, value: { exitCode: 1, lines: [
      { text: 'UNREADABLE' }, { text: 'could not read the node or its project' },
      { text: 'Check the node and project with factory doctor. Run check again.' },
    ] } });
    expect(world.ghCalls).toEqual([]);
  });

  it.each([
    { kind: 'failure', project: failure(privateText) },
    { kind: 'not-ready', project: notReady(privateText, privateText) },
  ])('exits 1 when check cannot select the project for an error of the kind $kind', async ({ project: fault }) => {
    const world = setup({ work: { project: () => fault } });
    expect(await world.check()).toMatchObject({ ok: true, value: { exitCode: 1, lines: [
      { text: 'UNREADABLE' }, { text: 'could not read the node or its project' },
      { text: 'Check the node and project with factory doctor. Run check again.' },
    ] } });
    expect(world.ghCalls).toEqual([]);
  });

  it('keeps the check and merge output within the token budget', async () => {
    const world = setup();
    const check = await world.check();
    expect(check).toMatchObject({ ok: true, value: { exitCode: 0, lines: [{ text: 'READY' }] } });
    if (!check.ok) throw new Error(check.error.message);
    const merge = await output(world.run);
    expect(merge.exitCode).toBe(0);
    const checkText = check.value.lines.map(({ text }) => `${text}\n`).join('');
    const tokens = tokensOf(checkText + world.written.join('') + merge.text);
    const { budget, measured } = budgetRow(1);
    expect(tokens).toBeLessThan(budget);
    expect(tokens).toBe(measured);
  });
});

const mergeCalls = (world: ReturnType<typeof setup>) => world.ghCalls.filter(({ args: call }) => call[1] === 'merge');

describe('pr merge --wait', () => {
  const waiting = { wait: true, json: true };
  const pending = { statusCheckRollup: [{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null }] } as const;
  const failed = { statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }] } as const;
  const cut = Array.from({ length: 100 }, () => ({ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }));
  const tooLong = exited(0, `${JSON.stringify(openPr)}${' '.repeat(262_144)}`);
  const reply = (fields: object = {}) => exited(0, JSON.stringify({ ...openPr, ...fields }));
  const empty = reply({ statusCheckRollup: [] });
  const readError = exited(1);
  const readSeries = (...answers: ReturnType<RunHandler>[]): RunHandler => {
    let next = 0;
    return () => answers[next++] ?? exited(1);
  };

  it('waits for the checks and merges the head from the watch', async () => {
    const world = setup({
      read: readSeries(reply({ ...pending, headRefOid: moved }), reply({ headRefOid: moved }), reply({ headRefOid: moved })),
      confirm: () => confirmationOf({ ...mergedPr, headRefOid: moved }),
    });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 0, json: { schema: 'factory.pr-merge/v1', result: 'merged', head: moved } });
    expect(mergeCalls(world).map(({ args: call }) => call)).toEqual([
      ['pr', 'merge', '--repo', 'github.com/acme/web', '--match-head-commit', moved, '--rebase', '--', ref],
    ]);
  });

  const passed = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const newCheckPending = reply({ statusCheckRollup: [passed, ...pending.statusCheckRollup] });
  const newCheckPassed = reply({ statusCheckRollup: [passed, passed] });

  it.each([
    ['a new pending check', newCheckPending, newCheckPassed],
    ['a failed merge read', readError, reply()],
  ])('waits and merges once after %s', async (_name, lateRead, recovered) => {
    const world = setup({ read: readSeries(reply(), lateRead, recovered, recovered) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 0, json: { result: 'merged' } });
    expect(world.log.filter((step) => step === 'view')).toHaveLength(4);
    expect(mergeCalls(world)).toHaveLength(1);
  });

  it('ends after three failed merge reads even if the watch reads pass', async () => {
    const world = setup({ read: readSeries(reply(), readError, reply(), readError, reply(), readError) });
    expect(await output(world.run, waiting)).toMatchObject({
      exitCode: 1, json: {
        result: 'unreadable', reasons: ['could not read the PR facts'], reads: 3,
        remedy: `Check that gh is installed and signed in to github.com, then run "factory pr merge ${ref} --wait --json" again.`,
      },
    });
    expect(mergeCalls(world)).toEqual([]);
  });

  it('makes at most one merge read per watch read and keeps the watch limit', async () => {
    const world = setup({ read: readSeries(...Array.from({ length: 60 }, () => [reply(), reply(pending)]).flat()) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 3, json: { result: 'no-change', reads: 60 } });
    expect(world.ghCalls).toHaveLength(120);
    expect(mergeCalls(world)).toEqual([]);
  });

  it('merges once when the checks pass on the last watch read', async () => {
    const world = setup({ read: readSeries(...Array.from({ length: 59 }, () => reply(pending)), reply(), reply()) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 0, json: { result: 'merged' } });
    expect(world.log.filter((step) => step === 'view')).toHaveLength(61);
    expect(mergeCalls(world)).toHaveLength(1);
  });

  it('ends with NO CHANGE if the merge read fails after the last watch read', async () => {
    const world = setup({ read: readSeries(...Array.from({ length: 59 }, () => reply(pending)), reply(), readError) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 3, json: { result: 'no-change', reads: 60 } });
    expect(world.ghCalls).toHaveLength(61);
    expect(mergeCalls(world)).toEqual([]);
  });

  it('does not merge if a stop signal arrives during the merge read', async () => {
    let reads = 0;
    const world = setup({ read: () => {
      if (++reads === 2) world.signals.emit('SIGTERM');
      return reply();
    } });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 3, json: { result: 'stopped' } });
    expect(mergeCalls(world)).toEqual([]);
  });

  it('does not merge if a later read does not confirm an observed merge', async () => {
    const world = setup({ read: readSeries(reply({ state: 'MERGED' }), readError, reply(), reply()) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 1, text: expect.stringContaining('did not confirm the merge') });
    expect(mergeCalls(world)).toEqual([]);
  });

  it.each([
    ['a failed read', readError],
    ['a read of the old head', reply({ headRefOid: moved })],
  ])('reports NO CHECKS after two empty reads at the pinned head after %s', async (_name, first) => {
    const world = setup({ read: readSeries(first, empty, empty) });
    expect(await output(world.run, { ...waiting, head })).toMatchObject({ exitCode: 3, text: expect.stringMatching(/^NO CHECKS /), json: { reads: 3 } });
    expect(mergeCalls(world)).toEqual([]);
  });

  it('does not report NO CHECKS for two empty watch reads after real checks', async () => {
    const world = setup({ read: readSeries(reply(pending), empty, empty, reply(), reply()) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 0, json: { result: 'merged' } });
    expect(mergeCalls(world)).toHaveLength(1);
  });

  it.each([
    ['a moved head during the wait', [reply(pending), reply({ headRefOid: moved })], 'head-moved', 3, 'HEAD MOVED'],
    ['a moved head after the wait', [reply(), reply({ headRefOid: moved })], 'head-moved', 3, 'HEAD MOVED'],
    ['a failed check', [reply(failed)], 'failed', 3, 'FAILED'],
    ['a failed check after the wait', [reply(), reply(failed)], 'failed', 3, 'FAILED'],
    ['a changed review during the wait', [reply(pending), reply({ reviewDecision: 'CHANGES_REQUESTED' })], 'review-changed', 3, 'REVIEW CHANGED'],
    ['a changed review after the wait', [reply(), reply({ reviewDecision: 'CHANGES_REQUESTED' })], 'review-changed', 3, 'REVIEW CHANGED'],
    ['a read failure', [], 'unreadable', 1, 'UNREADABLE'],
    ['no checks', [reply({ statusCheckRollup: [] }), reply({ statusCheckRollup: null })], 'no-checks', 3, 'NO CHECKS'],
    ['the GitHub check limit', [reply({ statusCheckRollup: cut })], 'unreadable', 1, '100 or more check contexts'],
    ['the reader output limit', [tooLong], 'unreadable', 1, 'check list is too long'],
    ['a cut list after the wait', [reply(), reply({ statusCheckRollup: cut })], 'unreadable', 1, '100 or more check contexts'],
    ['the reader output limit after the wait', [reply(), tooLong], 'unreadable', 1, 'check list is too long'],
    ['a closed PR', [reply({ state: 'CLOSED' })], 'closed', 3, 'CLOSED'],
  ] as const)('does not merge or record after %s', async (_name, answers, result, exitCode, text) => {
    const world = setup({ read: readSeries(...answers) });
    const outcome = await output(world.run, waiting);
    expect(outcome).toMatchObject({ exitCode, json: { schema: 'factory.pr-merge/v1', result } });
    expect(outcome.text).toContain(text);
    expect(mergeCalls(world)).toEqual([]);
    expect(world.calls.map(([step]) => step)).not.toContain('record');
  });

  it('does not merge a new head that GitHub sees after the merge read', async () => {
    const world = setup({
      merge: () => exited(1, '', 'Head does not match'),
      confirm: () => confirmationOf({ ...openPr, headRefOid: moved }),
    });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 3, json: { result: 'head-moved', currentHead: moved } });
    expect(mergeCalls(world).map(({ args: call }) => call)).toEqual([expect.arrayContaining(['--match-head-commit', head])]);
    expect(world.calls.map(([step]) => step)).not.toContain('record');
  });

  it('does not merge when an already merged watch result is not confirmed', async () => {
    const world = setup({ read: readSeries(reply({ state: 'MERGED' }), reply()) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 1, text: expect.stringContaining('did not confirm the merge') });
    expect(mergeCalls(world)).toEqual([]);
    expect(world.calls.map(([step]) => step)).not.toContain('record');
  });

  it('records an already merged PR even when it has no checks', async () => {
    const world = setup({ view: { ...mergedPr, statusCheckRollup: null } });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n' });
    expect(mergeCalls(world)).toEqual([]);
    expect(world.calls).toContainEqual(['record', { item, ref, head, project: project.id }]);
  });

  it('repeats only the record after the board does not take it', async () => {
    let merged = false;
    let records = 0;
    const world = setup({
      merge: () => { merged = true; return exited(0); },
      read: () => reply(merged ? mergedPr : openPr),
      work: { record: async () => ++records === 1 ? failure('the record refused') : ok(recordedWork) },
    });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 1, text: expect.stringContaining(notRecorded) });
    expect(await output(world.run, waiting)).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n' });
    expect(records).toBe(2);
    expect(mergeCalls(world)).toHaveLength(1);
  });
});

describe('pr merge --repo', () => {
  it('names a command that the CLI accepts after a merge read fails outside a factory', async () => {
    const first = createFakeDeps({ run: () => exited(1) });
    const sink = captureSink();
    const flags = ['--head', head, '--repo', 'acme/other', '--project=--web'];
    expect(await runCli(['pr', 'merge', ref, ...flags], first, sink)).toBe(1);
    const match = sink.out.join('').match(/^Check the GitHub connection\. Run "(factory pr merge [^"]+)" again\.$/m);
    expect(match?.[1]).toBe(`factory pr merge ${ref} ${flags.join(' ')}`);
    const second = createFakeDeps({ run: () => exited(0, JSON.stringify(mergedPr)) });
    expect(await runCli(match?.[1]?.split(' ').slice(1) ?? [], second, captureSink())).toBe(0);
  });

  it.each([false, true])('asks the caller to check the new head, not repeat the pin: wait=%s', async (wait) => {
    let reads = 0;
    const world = setup({ read: () => exited(0, JSON.stringify({ ...openPr, headRefOid: wait && reads++ === 0 ? head : moved })) });
    const result = await output(world.run, { repo: 'acme/other', head, wait });
    const remedy = 'Check the new head before any new merge call.';
    expect(result).toMatchObject({ exitCode: 3, json: { result: 'head-moved', remedy, currentHead: moved } });
    expect(result.text).toContain(`${remedy}\n`);
    expect(result.text).not.toContain('Run check again.');
  });

  it('names the full command to repeat after a wait that cannot read GitHub', async () => {
    const deps = createFakeDeps({ run: () => exited(1) });
    const sink = captureSink();
    expect(await runCli(['pr', 'merge', ref, '--repo', 'acme/other', '--wait', '--retry'], deps, sink)).toBe(1);
    expect(sink.out.join('')).toContain(`then run "factory pr merge ${ref} --wait --retry --repo acme/other" again.`);
  });

  it.each([
    { options: [] }, { options: ['--wait'] }, { options: ['--wait', '--json'] }, { options: ['--project', 'web'] },
  ])('uses squash and no board outside a factory: $options', async ({ options }) => {
    const deps = createFakeDeps({ run: ({ args: call }) => {
      if (call[1] === 'merge') return exited(0);
      return call.includes('state,mergedAt,headRefOid') ? confirmationOf(mergedPr) : exited(0, JSON.stringify(openPr));
    } });
    const sink = captureSink();
    const code = await runCli(['pr', 'merge', ref, '--repo', 'acme/other', ...options], deps, sink);
    expect(code).toBe(0);
    const out = sink.out.join('');
    if (options.includes('--json')) {
      expect(JSON.parse(out)).toMatchObject({
        schema: 'factory.pr-merge/v1', result: 'merged-no-item', pr, head, item: null, noItem: 'no factory folder', requestedMethod: 'squash',
      });
    } else {
      expect(out).toContain('Requested method: squash.');
      expect(out).toContain('No item changed: no factory folder.');
    }
    expect(deps.calls.filter(({ args: call }) => call[1] === 'merge').map(({ args: call }) => call)).toEqual([
      ['pr', 'merge', '--repo', 'github.com/acme/other', '--match-head-commit', head, '--squash', '--', ref],
    ]);
  });

  it('reports no method for a PR that GitHub already merged', async () => {
    const world = setup({ view: mergedPr });
    const result = await output(world.run, { repo: 'acme/web', wait: true });
    expect(result.json).toMatchObject({ result: 'merged-no-item', item: null });
    expect(result.json).not.toHaveProperty('requestedMethod');
    expect(result.text).not.toContain('squash');
    expect(mergeCalls(world)).toEqual([]);
  });

  it('uses squash without a record if two projects match, unless the caller selects one', async () => {
    const work = { projects: () => [project, { ...project, id: 'other', merge_method: 'merge' }] };
    const ambiguous = setup({ work });
    const flags = { repo: 'acme/web', wait: true };
    const result = await output(ambiguous.run, flags);
    expect(result.json).toMatchObject({ result: 'merged-no-item', requestedMethod: 'squash', item: null });
    expect(result.text).toContain('more than one project matches the repo; use --project to select one');
    expect(mergeCalls(ambiguous)[0]?.args).toContain('--squash');
    expect(ambiguous.log).not.toContain('record');
    const selected = setup({ work });
    expect((await output(selected.run, { ...flags, project: 'web' })).json).toMatchObject({ result: 'merged', item });
    expect(mergeCalls(selected)[0]?.args).toContain('--rebase');
    expect(selected.log).toContain('record');
  });

  it.each(['github.com/acme/web', 'acme/web/', 'acme/web\n', '/web', 'acme/--web', 'acme/../web'])('refuses the repo %j before any call', async (repo) => {
    const world = setup();
    expect(await world.run({ repo, wait: true })).toEqual(usageError('--repo: give a GitHub repo as OWNER/NAME.', 'Run "factory pr --help".'));
    expect(world.log).toEqual([]);
    expect(world.ghCalls).toEqual([]);
  });

  it('refuses an invalid PR number with a valid repo before any call', async () => {
    const world = setup();
    expect(await world.run({ repo: 'acme/web', wait: true }, ['merge', '01'])).toMatchObject({ ok: false, error: {
      kind: 'usage', message: 'PR number: must be a whole number of one to nine digits, with no leading zero',
    } });
    expect(world.log).toEqual([]);
    expect(world.ghCalls).toEqual([]);
  });
});

interface NodeSetup {
  readonly hosted?: boolean;
  readonly noClosedState?: boolean;
  /** The head that the read of the record gives. */
  readonly recordHead?: string;
  readonly meterReply?: Parameters<typeof withUsageMeter>[2];
}

/** A factory with a local board, and a call from the pane of a worker with no terminal. */
const nodeWorld = async ({ hosted = false, noClosedState = false, recordHead = head, meterReply }: NodeSetup = {}) => {
  const sample = sampleConfigWithBoard();
  const tracker = hosted ? { kind: 'github', items: 'acme/items', decisions: 'acme/decisions', watch_interval: '5m' } as const : sample.core.tracker;
  const board = noClosedState ? { ...sample.core.board, closed: undefined } : sample.core.board;
  const config = { ...sample, core: { ...sample.core, tracker, board } };
  const repo = await boardNode({ config, board: boardText([itemRecord(item, { lane: 'alpha' })]) });
  expect(await writeWorkerRecord(repo.deps, HOME, {
    id: 'alpha', project: project.id, branch: branchOf('alpha'), workCopy: workCopyOf(HOME, project.id, 'alpha'),
  })).toMatchObject({ ok: true });
  const ghCalls: (readonly string[])[] = [];
  let merged = false;
  const gh: RunHandler = ({ args: call }) => {
    ghCalls.push(call);
    if (call[1] === 'merge') { merged = true; return exited(0); }
    const view = merged ? mergedPr : openPr;
    if (!call.includes(mergeCheck.fieldList)) return call.includes('state,mergedAt,headRefOid') ? confirmationOf(view) : exited(0, JSON.stringify(view));
    return exited(0, JSON.stringify({ state: view.state, mergedAt: view.mergedAt, mergeCommit: null, headRefOid: recordHead }));
  };
  const deps = {
    ...repo.deps,
    env: { ...repo.deps.env, [env.session]: 'worker-alpha', [env.tmuxPane]: '%1' },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    run: async (name, words, options) => name === 'gh' ? gh({ command: name, args: words, cwd: options?.cwd }) : repo.deps.run(name, words, options),
  } satisfies typeof repo.deps;
  const meter = meterReply === undefined ? undefined : withUsageMeter(deps, HOME, meterReply);
  const run = async (...flags: string[]) => {
    const sink = captureSink();
    const code = await runCli(['pr', 'merge', ref, '--head', head, '--home', HOME, ...flags], {
      ...(meter?.runtime ?? deps), warn: (message) => { sink.errors.push(`${message}\n`); },
      writeStdout: async (text) => { sink.out.push(text); return ok(undefined); },
    }, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };
  return { run, ghCalls, merges: () => ghCalls.filter((call) => call[1] === 'merge'), commits: repo.commits, files: repo.deps.files, meterCalls: meter?.calls ?? [] };
};

describe('pr merge on the board of a factory', () => {
  it('uses the configured project for a repo match, without a project flag', async () => {
    const world = await nodeWorld();
    const result = await world.run('--repo', 'Acme/Web', '--wait', '--json');
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(result.out)).toMatchObject({ result: 'merged', item });
    expect(world.merges()).toEqual([expect.arrayContaining(['--repo', 'github.com/Acme/Web', '--squash'])]);
    expect(world.commits).toHaveLength(1);
  });

  it('changes no board item when the repo does not match a configured project', async () => {
    const world = await nodeWorld();
    const result = await world.run('--repo', 'acme/other');
    expect(result).toMatchObject({ code: 0, err: '', out: expect.stringContaining('No item changed: no project in this factory matches the repo.') });
    expect(world.merges()).toEqual([expect.arrayContaining(['--repo', 'github.com/acme/other', '--squash'])]);
    expect(world.commits).toEqual([]);
  });

  it.each([
    ['missing', 'acme/web', 'the project "missing" is not listed in the config of this node'],
    ['web', 'acme/other', '--project web does not match --repo acme/other'],
  ])('stops before GitHub when project %s does not match repo %s', async (id, repo, message) => {
    const world = await nodeWorld();
    const result = await world.run('--repo', repo, '--project', id, '--wait');
    expect(result).toMatchObject({ code: 2, out: '', err: expect.stringContaining(message) });
    expect(world.ghCalls).toEqual([]);
  });

  it('merges and records in the session of a worker, with no request on the board', async () => {
    const world = await nodeWorld();
    expect(await world.run()).toEqual({ code: 0, out: `${cleanLine}\nMERGED AND RECORDED\n`, err: '' });
    expect(world.merges()).toHaveLength(1);
    expect(world.commits).toHaveLength(1);
  });

  it('sends the committed source once outside the state lock and keeps the merge result if sync fails', async () => {
    const baseline = await (await nodeWorld()).run('--json');
    const lock = join(LAYOUT.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
    const atSync: { commits: number; locked: boolean }[] = [];
    const world = await nodeWorld({ meterReply: () => {
      atSync.push({ commits: world.commits.length, locked: world.files.has(lock) });
      return failure('The meter did not accept the source.');
    } });

    const result = await world.run('--json');

    expect(result).toEqual({ code: 0, out: baseline.out, err: 'Cannot sync usage. Run factory usage refresh for details.\n' });
    expect(atSync).toEqual([{ commits: 1, locked: false }]);
    expect(world.meterCalls.map(({ args: call }) => call)).toEqual([['tasks', 'sync-source', `factory-${meterTag}`]]);
    expect(world.meterCalls[0]?.options).toMatchObject({ input: '{"windows":[],"open":[]}', timeoutMs: 10_000 });
  });

  it('merges and records with a hosted tracker kind', async () => {
    const world = await nodeWorld({ hosted: true });
    expect(await world.run()).toEqual({ code: 0, out: `${cleanLine}\nMERGED AND RECORDED\n`, err: '' });
    expect(world.commits).toHaveLength(1);
  });

  it('merges and changes no item when the setup names no closed state', async () => {
    const world = await nodeWorld({ noClosedState: true });
    const result = await world.run();
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toMatch(/\nMERGED\nNo item changed: [^\n]*the setup names no closed state[^\n]*\n$/);
    expect(world.merges()).toHaveLength(1);
    expect(world.commits).toEqual([]);
  });

  it('records nothing if the final read no longer matches the pin', async () => {
    const world = await nodeWorld({ recordHead: 'c'.repeat(40) });
    expect(await world.run()).toEqual({ code: 1, err: '', out: [
      cleanLine, notRecorded, 'The board did not record the merge: the head of the record does not match the confirmed head',
      'Check the reference and its current head. Run "factory item record --help" to see the options.',
      `${bothWays}\n`,
    ].join('\n') });
    expect(world.merges()).toHaveLength(1);
    expect(world.commits).toHaveLength(0);
  });
});
