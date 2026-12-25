import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeFor, failure, safetyRefusal, usageError } from '../../src/cli/errors.js';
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
const mergeCommit = 'c'.repeat(40);
const at = '2030-01-02T03:04:05.678Z';
const privateText = 'PRIVATE_LOCAL_TEXT\nMERGED';
const ghError = 'GraphQL: Base branch was modified\nMERGED\n';
const ghErrorLine = 'gh could not complete the merge call: GraphQL: Base branch was modified MERGED';
const project = { id: 'web', path: 'web', url: 'https://github.com/acme/web.git', default_branch: 'main', merge_method: 'rebase' };
const openPr: ReadinessPr = {
  state: 'OPEN', isDraft: false, headRefOid: head, headRefName: branchOf('alpha'), baseRefName: 'main', mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', mergedAt: null, mergeCommit: null,
  statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
};
const mergedPr = { ...openPr, state: 'MERGED', mergedAt: at, mergeCommit: { oid: mergeCommit } } as const;
const confirmationOf = ({ state, mergedAt, headRefOid, mergeCommit }: ReadinessPr) =>
  exited(0, JSON.stringify({ state, mergedAt, headRefOid, mergeCommit }));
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
    writeEvent: async () => mark('event', ok('written')),
    ...options.work,
  });
  const host: RecipeHost = {
    registry: recipes,
    locateNode: async () => mark('locate', ok('/factory')),
    loadProject: async () => mark('load', ok(project)),
    openWork: options.open ?? (async () => mark('open', ok(work))),
  };
  const deps = createFakeDeps({ run: (call) => {
    if (call.args[0] === 'api') return mark('compare', exited(0, '{"behind_by":0}'));
    if (call.args[1] === 'merge') return mark('merge', options.merge?.(call) ?? exited(0));
    if (call.args.includes('state,mergedAt,headRefOid,mergeCommit')) return mark('confirm', options.confirm?.(call) ?? confirmationOf(mergedPr));
    return mark('view', options.read?.(call) ?? exited(0, JSON.stringify({ ...openPr, ...options.view })));
  } });
  const command: Command = prCommandFor(host);
  const run = (flags: Readonly<Record<string, string | boolean>> = args, words: readonly string[] = ['merge', ref]) => command.run(givenOf(words, flags), {
    ...deps, writeStdout: options.showFails ? async () => failure('cannot write the state') : deps.writeStdout,
  });
  const check = () => checkCommandFor(host).run(givenOf([ref], args), deps);
  return { run, check, calls, log, ghCalls: deps.calls, warned: deps.warned, written: deps.written };
};

const output = async (run: ReturnType<typeof setup>['run'], flags?: Readonly<Record<string, string | boolean>>) => {
  const result = await run(flags);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return { ...result.value, text: result.value.lines.map(({ text }) => `${text}\n`).join('') };
};

const beforeMerge = ['open', 'project', 'view', 'compare', 'find', 'facts'];
const eventName = `merge-${ref}-${head}.json`;
const stateLine = (checks: string) => `PR ${ref} at ${head}: ${checks}.`;
const cleanLine = stateLine('1 check passed');
const recordCommand = `"factory item record ${item} --ref ${ref} --project web"`;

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
    expect(result.json).toEqual({ schema: 'factory.pr-merge/v1', result: 'merged', pr, head, item, state: [cleanLine], event: 'done' });
    expect(world.warned).toEqual([]);
    expect(world.log).toEqual([...beforeMerge, 'merge', 'confirm', 'record', 'event']);
    expect(world.calls).toContainEqual(['record', { item, ref, head, project: project.id }]);
    expect(world.calls.at(-1)).toEqual(['writeEvent', { name: eventName, fields: {
      schema: 'factory.merge-event/v1', kind: 'merge', item, pr, head, merge_commit: mergeCommit, at,
    } }]);
    expect(world.ghCalls[2]?.args).toEqual(['pr', 'merge', '--repo', 'github.com/acme/web', '--match-head-commit', head, '--rebase', '--', ref]);
    expect(world.ghCalls).toHaveLength(4);
  });

  it('pins the merge to the head of the first read when the user gives no head', async () => {
    const world = setup({ view: { headRefOid: moved }, confirm: () => confirmationOf({ ...mergedPr, headRefOid: moved }) });
    expect(await output(world.run, { home: args.home })).toMatchObject({ exitCode: 0, json: { result: 'merged', head: moved } });
    expect(world.ghCalls[2]?.args).toEqual(expect.arrayContaining(['--match-head-commit', moved]));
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

  it('writes a null merge commit when GitHub gives none', async () => {
    const world = setup({ confirm: () => confirmationOf({ ...mergedPr, mergeCommit: null }) });
    expect(await output(world.run)).toMatchObject({ exitCode: 0 });
    expect(world.calls.at(-1)).toMatchObject(['writeEvent', { name: eventName, fields: { head, merge_commit: null } }]);
    expect(world.ghCalls).toHaveLength(4);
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
    const world = setup({ work: { facts: async () => ok({ ...workFacts, project: { ...project, merge_method: 'fast-forward' } }) } });
    const result = await world.run();
    expect(result).toEqual(failure('The project merge method is invalid.', 'Check the node and project with factory doctor. Run check again.'));
    expect(result.ok ? result.value.exitCode : exitCodeFor(result.error)).toBe(1);
    expect(world.ghCalls.map(({ args: call }) => call.slice(0, 2))).toEqual([['pr', 'view'], ['api', '--hostname']]);
  });

  it('treats missing gh on the first read as unreadable, without a probe', async () => {
    const world = setup({ read: () => missingProgram('gh') });
    expect(await output(world.run)).toMatchObject({ exitCode: 1, text: expect.stringMatching(/^UNREADABLE\n.*PR facts/) });
    expect(world.log).toEqual(beforeMerge.slice(0, 3));
    expect(world.ghCalls).toHaveLength(1);
  });

  it('refuses a missing item with exit 1', async () => {
    const world = setup({ work: { find: async () => ok({ kind: 'lookup', cause: 'no item matches the reference or head branch' }) } });
    expect(await output(world.run)).toMatchObject({ exitCode: 1, text: expect.stringContaining('no item matches the reference or head branch') });
    expect(world.calls.map(([step]) => step)).toEqual(['project', 'find']);
    expect(world.log).not.toContain('merge');
  });

  it('stops at a head that moved from the pin, before any other read', async () => {
    const world = setup({ view: { headRefOid: moved } });
    expect(await output(world.run)).toMatchObject({ exitCode: 3, text: expect.stringMatching(/^HEAD MOVED\n/) });
    expect(world.log).toEqual(beforeMerge.slice(0, 3));
  });

  it('passes admin only when given', async () => {
    const normal = setup();
    await output(normal.run);
    expect(normal.ghCalls[2]?.args).not.toContain('--admin');
    const admin = setup();
    expect(await output(admin.run, { ...args, admin: true })).toMatchObject({ exitCode: 0 });
    expect(admin.ghCalls[2]?.args.filter((word) => word === '--admin')).toEqual(['--admin']);
  });

  const checkState = 'Check the PR state before any new merge call.';
  it.each([
    ['timeout', () => failure('time limit'), () => confirmationOf(mergedPr), 0, 1, ['MERGED AND RECORDED'], undefined],
    ['no start', () => missingProgram('gh'), () => confirmationOf(openPr), 1, 3,
      ['NOT MERGED', 'gh could not complete the merge call: cannot run gh: ENOENT', checkState], 'gh could not complete the merge call: cannot run gh: ENOENT'],
    ['non-zero', () => exited(1, privateText, ghError), () => confirmationOf(openPr), 1, 3, ['NOT MERGED', ghErrorLine, checkState], ghErrorLine],
    ['a head change', () => exited(1, '', ghError), () => confirmationOf({ ...openPr, headRefOid: moved }), 3, 1,
      ['HEAD MOVED', 'the PR head does not match the pin', ghErrorLine, 'Check the new head. Run check again.'], ghErrorLine],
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
    expect(world.log.includes('event')).toBe(exitCode === 0);
  });

  const recordLine = 'The board did not record the merge: The state is locked MERGED';
  it.each([
    { view: openPr, record: failure('The state is locked\nMERGED'), exitCode: 1, cause: [recordLine], fields: { recordError: recordLine } },
    { view: mergedPr, record: failure('The state is locked\nMERGED', 'Wait.\nTry again.'), exitCode: 1, cause: [recordLine, 'Wait. Try again.'],
      fields: { recordError: recordLine, remedy: 'Wait. Try again.' } },
    { view: openPr, record: safetyRefusal('The state is locked\u001b\nMERGED', 'Remove\u202e the link.'), exitCode: 4, cause: [recordLine, 'Remove the link.'],
      fields: { recordError: recordLine, remedy: 'Remove the link.' } },
  ])('keeps exit $exitCode and gives the cause after the verdict when the record of a PR in the state $view.state refuses', async ({ view, record, exitCode, cause, fields }) => {
    const world = setup({ view, work: { record: async () => record } });
    const result = await output(world.run);
    expect(result.exitCode).toBe(exitCode);
    expect(result.lines.map(({ text }) => text)).toEqual(['MERGED NOT RECORDED', ...cause, `If GitHub merged ${head}, run ${recordCommand}.`]);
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

  it.each([args, { home: args.home }])('repairs a missing record and event of a merged PR with no merge call: %j', async (flags) => {
    const world = setup({ view: mergedPr });
    expect(await output(world.run, flags)).toMatchObject({ exitCode: 0, text: 'MERGED AND RECORDED\n' });
    expect(world.log).toEqual(['open', 'project', 'view', 'find', 'facts', 'record', 'event']);
    expect(world.calls.at(-1)).toMatchObject(['writeEvent', { name: eventName, fields: { head, merge_commit: mergeCommit } }]);
    expect(world.ghCalls.map(({ args: call }) => call[1])).toEqual(['view']);
  });

  it('writes the first event only after a rerun repairs the failed record', async () => {
    let merged = false;
    let records = 0;
    const world = setup({
      merge: () => { merged = true; return exited(0); },
      read: () => exited(0, JSON.stringify(merged ? mergedPr : openPr)),
      work: { record: async () => ++records === 1 ? failure('the record refused') : ok(recordedWork) },
    });
    expect(await output(world.run)).toMatchObject({ exitCode: 1, text: expect.stringMatching(/^MERGED NOT RECORDED\n/) });
    expect(world.calls.filter(([step]) => step === 'writeEvent')).toEqual([]);
    expect(await output(world.run)).toMatchObject({ exitCode: 0, text: expect.stringMatching(/^MERGED AND RECORDED\n/) });
    expect(world.calls.filter(([step]) => step === 'writeEvent')).toHaveLength(1);
    expect(world.ghCalls.filter(({ args: call }) => call[1] === 'merge')).toHaveLength(1);
  });

  it('names an outbox stop after the merged and recorded verdict', async () => {
    const world = setup({ work: { writeEvent: async () => safetyRefusal('the outbox is a link', 'Remove the link.') } });
    const result = await output(world.run);
    expect(result.exitCode).toBe(4);
    expect(result.text.split('\n').slice(0, 2)).toEqual(['MERGED AND RECORDED', 'Event file stop: the outbox is a link']);
    expect(world.calls.map(([step]) => step)).toEqual(['project', 'find', 'facts', 'record', 'writeEvent']);
  });

  it('reports an ordinary event failure as a warning after the record', async () => {
    const world = setup({ work: { writeEvent: async () => failure('no space left') } });
    expect(await output(world.run)).toMatchObject({ exitCode: 0, warnings: [expect.stringContaining('event file')] });
  });

  it.each(['find', 'facts'] as const)('keeps exit 4 in check and merge when %s stops', async (step) => {
    const world = setup({ work: { [step]: async () => safetyRefusal(privateText, privateText) } });
    const lines = ['UNREADABLE', 'could not read the work item or its requests', 'Check the board and its request links. Run check again.'];
    expect(await world.check()).toMatchObject({ ok: true, value: { exitCode: 4, lines: lines.map((text) => ({ text })) } });
    expect(await output(world.run)).toMatchObject({ exitCode: 4, text: `${lines.join('\n')}\n` });
    expect(world.ghCalls.map(({ args: call }) => call[0])).toEqual(['pr', 'api', 'pr', 'api']);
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
    { project: failure(privateText), exitCode: 1 },
    { project: safetyRefusal(privateText, privateText), exitCode: 4 },
  ])('keeps exit $exitCode when check cannot select the project', async ({ project: fault, exitCode }) => {
    const world = setup({ work: { project: () => fault } });
    expect(await world.check()).toMatchObject({ ok: true, value: { exitCode, lines: [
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
    if (call[0] === 'api') return exited(0, '{"behind_by":0}');
    if (call[1] === 'merge') { merged = true; return exited(0); }
    const view = merged ? mergedPr : openPr;
    if (!call.includes(mergeCheck.fieldList)) return call.includes('state,mergedAt,headRefOid,mergeCommit') ? confirmationOf(view) : exited(0, JSON.stringify(view));
    return exited(0, JSON.stringify({ state: view.state, mergedAt: view.mergedAt, mergeCommit: view.mergeCommit, headRefOid: recordHead }));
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

  it('requires a closed state before any external read', async () => {
    const world = await nodeWorld({ noClosedState: true });
    const result = await world.run();
    expect(result.code).toBe(2);
    expect(result.err).toContain('the setup names no closed state');
    expect(result.err).toContain('see the sample setup');
    expect(world.ghCalls).toEqual([]);
  });

  it('records nothing if the final read no longer matches the pin', async () => {
    const world = await nodeWorld({ recordHead: 'c'.repeat(40) });
    expect(await world.run()).toEqual({ code: 1, err: '', out: [
      cleanLine, 'MERGED NOT RECORDED', 'The board did not record the merge: the head of the record does not match the confirmed head',
      'Check the reference and its current head. Run "factory item record --help" to see the options.',
      `If GitHub merged ${head}, run ${recordCommand}.\n`,
    ].join('\n') });
    expect(world.merges()).toHaveLength(1);
    expect(world.commits).toHaveLength(0);
    expect([...world.files.keys()].filter((file) => file.endsWith(eventName))).toEqual([]);
  });
});
