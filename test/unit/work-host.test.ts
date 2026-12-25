import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exitCodeFor, type CliResult } from '../../src/cli/errors.js';
import { recipeHostFor } from '../../src/cli/recipe-host.js';
import { runCli } from '../../src/cli/run.js';
import { renderConfig } from '../../src/config/render.js';
import { indexPathOf, recordHome } from '../../src/core/home-index.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { boardKeys, commands, env, eventFile, files } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { mergeCheck } from '../../src/recipes/software/github-pr.js';
import type { ReadinessPr } from '../../src/recipes/software/merge-ready.js';
import { installGuard } from '../../src/state/guard.js';
import { layoutOf } from '../../src/state/layout.js';
import { STATE_SCHEMA_VERSION } from '../../src/state/schema.js';
import { branchOf, workCopyOf, writeWorkerRecord } from '../../src/workers/registry.js';
import { APPROVAL_ID, APPROVAL_LINK, approvalRelay, approvalRequest } from '../helpers/approval-go.js';
import { boardText, itemRecord } from '../helpers/board-node.js';
import { createFakeDeps, exited, type RunHandler } from '../helpers/fake-deps.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { fakeWorkHost } from '../helpers/work-host.js';

const { item, point, ref, head } = APPROVAL_LINK;
const worker = 'alpha';
const query = { point, ref, branch: branchOf(worker) };
const target = { item, ref, head };
const event = { name: 'work-42.json', fields: { kind: 'done', count: 42 } };
const host = recipeHostFor(recipes);
const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const expectRefusal = (result: CliResult<unknown>, code: number, message: string, hint: string): void => {
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(message), hint: expect.stringContaining(hint) } });
  if (!result.ok) expect(exitCodeFor(result.error)).toBe(code);
};

interface Setup {
  readonly runGh?: RunHandler;
  readonly realGit?: boolean;
}

let folder: string;
beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'factory-work-host-')));
});
afterEach(async () => {
  if (folder !== undefined) await rm(folder, { recursive: true });
});

const setup = async ({ runGh, realGit = false }: Setup = {}) => {
  const home = join(folder, 'node');
  const state = join(folder, 'user-state');
  const layout = layoutOf(home);
  const calls = createFakeDeps(runGh === undefined ? {} : { run: runGh });
  const nodeDeps = createNodeDeps();
  const deps = {
    ...nodeDeps, cwd: home, env: { [env.stateHome]: state }, stdinIsTTY: false, stdoutIsTTY: false,
    programArgv: realGit ? [process.execPath, resolve('dist/factory.js')] : nodeDeps.programArgv,
    run: (async (command, args, options) => {
      if (command === 'git' && realGit) return nodeDeps.run(command, args, options);
      return calls.run(command, args, options);
    }) satisfies typeof nodeDeps.run,
  };
  const sample = sampleConfigWithBoard();
  const node = sample.core.node.id;
  const texts = renderConfig(sample);
  const writeState = (file: string, text: string) => writeFile(join(layout.stateDir, file), text);
  const writeWaiting = (...items: readonly unknown[]) => writeState(files.waiting, JSON.stringify({ intro: '', groups: [], items }));
  const writeLog = (...rows: readonly unknown[]) => writeState(files.decisionLog, JSON.stringify({ rows }));
  const board = boardText([itemRecord(item, { lane: worker })]);
  await mkdir(layout.stateDir, { recursive: true });
  await writeFile(layout.configFile, texts.shared);
  await writeFile(join(home, files.localConfig), texts.local, { mode: 0o600 });
  await writeState(files.nodeState, JSON.stringify({ schema_version: STATE_SCHEMA_VERSION, created_with: 'test', blocks: {} }));
  await writeState(files.board, board);
  await writeWaiting();
  await writeLog();
  const index = valueOf(await indexPathOf(deps));
  if (index === null) throw new Error('expected a factory list path');
  expect(await recordHome(deps, index, { home, id: node, projects: [] })).toMatchObject({ ok: true });
  const open = async () => {
    expect(host.openWork).toBeTypeOf('function');
    return valueOf(await host.openWork(deps, home, commands.item));
  };
  const git = async (...args: string[]) => {
    const result = valueOf(await deps.run('git', args, { cwd: layout.stateDir }));
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commitBase = async () => {
    await git('init', '--quiet');
    await git('config', '--local', 'user.name', 'Test User');
    await git('config', '--local', 'user.email', 'test@example.test');
    await git('config', '--local', 'commit.gpgsign', 'false');
    await git('add', '--', files.board, files.waiting, files.decisionLog);
    await git('-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Set up the board');
    valueOf(await installGuard(deps, layout.stateDir, layout.stateDir));
  };
  return { deps, home, open, writeWaiting, writeLog, writeState, board, calls: calls.calls, git, commitBase };
};

describe('the work host on a local board', () => {
  it('writes an event in the outbox of the open node', async () => {
    const world = await setup();
    const work = await world.open();
    expect(work.writeEvent).toBeTypeOf('function');
    expect(valueOf(await work.writeEvent(event))).toBe('written');
    const text = await readFile(join(layoutOf(world.home).outboxDir, event.name), 'utf8');
    expect(JSON.parse(text)).toEqual(event.fields);
  });

  it('does not fall back to a branch when the linked id differs only by case', async () => {
    const world = await setup();
    await world.writeWaiting(approvalRequest());
    const work = await world.open();
    expect(valueOf(await work.find(query))).toMatchObject({ kind: 'found', item: { id: item } });
    await world.writeWaiting(approvalRequest(APPROVAL_ID, { ...APPROVAL_LINK, item: item.toLowerCase() }));
    expectRefusal(await work.find(query), 1, `the link of request "${APPROVAL_ID}" is invalid`, 'factory doctor');
  });

  it('gives the worker project and the head conflict of the item, and ignores the same head on another item', async () => {
    const world = await setup();
    const project = 'web';
    valueOf(await writeWorkerRecord(world.deps, world.home, { id: worker, project, branch: query.branch, workCopy: workCopyOf(world.home, project, worker) }));
    const factsWith = async (own: Readonly<Record<string, unknown>>) => {
      await world.writeState(files.board, boardText([itemRecord(item, { lane: worker, ...own }), itemRecord('B-2', { [boardKeys.mergedPrHead]: head })]));
      return valueOf(await (await world.open()).facts(target));
    };
    expect(await factsWith({})).toEqual({ project: expect.objectContaining({ id: project }), headConflict: null });
    expect(await factsWith({ [boardKeys.mergedPrHead]: 'b'.repeat(40) })).toMatchObject({ headConflict: 'B-1 records another head already' });
  });

  it('refuses a record of an open PR and changes no board file', async () => {
    const open = { state: 'OPEN', mergedAt: null, mergeCommit: null, headRefOid: head };
    const world = await setup({ runGh: () => exited(0, JSON.stringify(open)) });
    const work = await world.open();
    expectRefusal(await work.record({ item, ref, head, project: 'web' }), 1, 'the PR is not merged', 'factory item record');
    expect(await readFile(join(layoutOf(world.home).stateDir, files.board), 'utf8')).toBe(world.board);
  });
});

interface MergeFixture {
  readonly view?: Partial<ReadinessPr>;
  readonly realGit?: boolean;
}

const mergeFixture = async ({ view, ...options }: MergeFixture = {}) => {
  const at = '2030-01-02T03:04:05.678Z';
  let merged = view?.state === 'MERGED';
  const work = await setup({ ...options, runGh: (call) => {
    if (call.args[0] === 'api') return exited(0, '{"behind_by":0}');
    if (call.args[1] === 'merge') { merged = true; return exited(0); }
    const state = { state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? at : null, headRefOid: head,
      mergeCommit: merged ? { oid: 'c'.repeat(40) } : null } as const;
    if (call.args.includes('state,mergedAt,headRefOid,mergeCommit')) return exited(0, JSON.stringify(state));
    const fields = call.args.includes(mergeCheck.fieldList) ? {} : {
      headRefName: query.branch, baseRefName: 'main', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
      statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }], ...view,
    };
    return exited(0, JSON.stringify({ ...state, ...fields }));
  } });
  valueOf(await writeWorkerRecord(work.deps, work.home, {
    id: worker, project: 'web', branch: query.branch, workCopy: workCopyOf(work.home, 'web', worker),
  }));
  const run = async (...flags: string[]) => {
    const sink = captureSink();
    const code = await runCli(['pr', 'merge', ref, '--head', head, '--home', work.home, ...flags], work.deps, sink);
    return { code, out: sink.out.join(''), err: sink.errors.join('') };
  };
  return { ...work, run, gh: () => work.calls.filter(({ command }) => command === 'gh') };
};

const mergeEventName = `merge-${ref}-${head}.json`;

it.each(['check', 'pr merge'] as const)('uses one config snapshot for %s', async (command) => {
  const merge = command === 'pr merge';
  const world = await mergeFixture({ realGit: merge });
  if (merge) await world.commitBase();
  const layout = layoutOf(world.home);
  const fs = world.deps.fs;
  let sharedReads = 0;
  let localReads = 0;
  const readTextLimited: typeof fs.readTextLimited = async (path, ...args) => {
    const text = await fs.readTextLimited(path, ...args);
    if (path === layout.localConfigFile) localReads += 1;
    if (path !== layout.configFile) return text;
    sharedReads += 1;
    // The full load reads the local file once.
    if (!text.ok || localReads < 1) return text;
    return { ok: true, value: text.value.replace('github.com/acme/web.git', 'github.com/acme/other.git') };
  };
  const args = [...command.split(' '), ref, '--head', head, '--home', world.home];
  const sink = captureSink();
  const code = await runCli(args, { ...world.deps, fs: { ...fs, readTextLimited } }, sink);
  expect({ repo: world.gh()[0]?.args.slice(2, 4), sharedReads, localReads }).toEqual({
    repo: ['--repo', 'github.com/acme/web'], sharedReads: 2, localReads: 1,
  });
  expect(code).toBe(0);
  expect(sink.out.join('')).toMatch(merge ? /^MERGED AND RECORDED\n/ : /^READY\n/);
});

describe('pr merge through the local work host', () => {
  it('makes one board commit before the event and makes no extra commit or event on rerun', async () => {
    const world = await mergeFixture({ realGit: true });
    await world.commitBase();
    const outbox = layoutOf(world.home).outboxDir;
    const event = join(outbox, mergeEventName);
    expect(await world.run()).toMatchObject({ code: 0, out: expect.stringMatching(/^MERGED AND RECORDED\n/) });
    expect(await world.git('rev-list', '--count', 'HEAD')).toBe('2');
    expect(await world.git('show', 'HEAD:board.json')).toContain(head);
    expect(world.gh()).toHaveLength(5);
    expect(await readdir(outbox)).toEqual([mergeEventName]);
    const text = await readFile(event, 'utf8');
    expect(JSON.parse(text)).toEqual({ schema: 'factory.merge-event/v1', kind: 'merge', item, pr: Number(ref), head,
      merge_commit: 'c'.repeat(40), at: expect.stringMatching(/Z$/) });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(eventFile.maxBytes);
    expect((await stat(event)).mode & 0o777).toBe(0o600);
    expect((await stat(outbox)).mode & 0o777).toBe(0o700);
    expect(await world.run()).toMatchObject({ code: 0, out: expect.stringMatching(/^MERGED AND ALREADY RECORDED\n/) });
    expect(await world.git('rev-list', '--count', 'HEAD')).toBe('2');
    expect(world.gh().slice(5).map(({ args }) => args[1])).toEqual(['view', 'view']);
    expect(await readdir(outbox)).toEqual([mergeEventName]);
    expect(await readFile(event, 'utf8')).toBe(text);
  });

  const recorded = { status: 'done', stage: 'merged', [boardKeys.mergedPrHead]: head };
  const closedItem = itemRecord(item, { ...recorded, lane: worker });
  const decoys = [itemRecord('B-2', { lane: 'beta' }), itemRecord('B-3', { lane: 'beta' })] as const;

  it('writes the first event for a recorded merge from a former worker branch', async () => {
    const world = await mergeFixture({ view: { state: 'MERGED' }, realGit: true });
    await world.writeState(files.board, boardText([itemRecord(item, { ...recorded, unassigned_from: [worker] })]));
    await world.commitBase();
    const outbox = layoutOf(world.home).outboxDir;
    expect(await world.run()).toMatchObject({ code: 0, out: expect.stringMatching(/^MERGED AND ALREADY RECORDED\n/) });
    expect(await world.git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(world.gh().map(({ args }) => args[1])).toEqual(['view', 'view']);
    expect(await readdir(outbox)).toEqual([mergeEventName]);
    expect(JSON.parse(await readFile(join(outbox, mergeEventName), 'utf8'))).toMatchObject({ item, head });
  });

  const closedHeadReason = 'the closed item does not record the pinned head';
  const closedHeadRemedy = 'To reopen the item, run "factory item move ID --state STATE" with an open state. '
    + 'If the PR is merged and the item has no head, run "factory item record ID --ref PR". '
    + 'If the item records another head, check the item and PR.';

  it('accepts a closed branch match at the pin for an open PR', async () => {
    const world = await mergeFixture({ realGit: true });
    await world.writeState(files.board, boardText([decoys[0], closedItem, decoys[1]]));
    await world.commitBase();
    expect(await world.run()).toMatchObject({ code: 0, out: expect.stringMatching(/^MERGED AND ALREADY RECORDED\n/) });
    expect(world.gh().filter(({ args }) => args[1] === 'merge')).toHaveLength(1);
  });

  it.each([
    { name: 'has no recorded head for an open PR', state: 'OPEN', fields: {} },
    { name: 'records another head on a rerun', state: 'MERGED', fields: { [boardKeys.mergedPrHead]: 'b'.repeat(40) } },
  ] as const)('refuses a settled link when the closed item $name', async ({ state, fields }) => {
    const { [boardKeys.mergedPrHead]: _head, ...withoutHead } = closedItem;
    const world = await mergeFixture({ view: { state }, realGit: true });
    const board = boardText([decoys[0], { ...withoutHead, ...fields }, decoys[1]]);
    await world.writeState(files.board, board);
    await world.writeLog(approvalRelay());
    await world.commitBase();
    expect(await world.run()).toEqual({ code: 1, out: `NOT READY\n${closedHeadReason}\n${closedHeadRemedy}\n`, err: '' });
    expect(world.gh().filter(({ args }) => args[1] === 'merge')).toEqual([]);
    expect(await world.git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(await readFile(join(layoutOf(world.home).stateDir, files.board), 'utf8')).toBe(board);
    await expect(stat(layoutOf(world.home).outboxDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    {
      name: 'the closed item records another head',
      rows: [{ ...closedItem, [boardKeys.mergedPrHead]: 'b'.repeat(40) }], cause: closedHeadReason, remedy: closedHeadRemedy,
    },
    {
      name: 'the closed item at the pin has another worker branch',
      rows: [{ ...closedItem, lane: 'beta' }], cause: 'no item matches the reference or head branch',
    },
    {
      name: 'two closed items match',
      rows: [closedItem, { ...closedItem, id: 'B-4' }], cause: 'several items match the head branch',
    },
  ])('refuses a closed branch match when $name', async ({ rows, cause, remedy = 'Check the board and its request links. Run check again.' }) => {
    const world = await mergeFixture({ view: { state: 'MERGED' } });
    const board = boardText([decoys[0], ...rows, decoys[1]]);
    await world.writeState(files.board, board);
    expect(await world.run()).toMatchObject({
      code: 1, out: expect.stringContaining(`${cause}\n${remedy}`),
    });
    expect(world.gh().map(({ args }) => args[1])).toEqual(['view']);
    expect(await readFile(join(layoutOf(world.home).stateDir, files.board), 'utf8')).toBe(board);
    await expect(stat(layoutOf(world.home).outboxDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a stop at the outbox after the board commit', async () => {
    const world = await mergeFixture({ realGit: true });
    await world.commitBase();
    const outside = join(folder, 'outside');
    await mkdir(outside);
    await symlink(outside, layoutOf(world.home).outboxDir);
    const result = await world.run();
    expect(result.code).toBe(4);
    expect(result.out.split('\n').slice(0, 2)).toEqual(['MERGED AND RECORDED', expect.stringContaining('it is a link')]);
    expect(await world.git('rev-list', '--count', 'HEAD')).toBe('2');
    expect(await readdir(outside)).toEqual([]);
  });

});

describe('the fake work host', () => {
  it('lists calls in order and returns the result that the test gives it', async () => {
    const facts = { project: { id: 'web', path: 'web' }, headConflict: null };
    const { work, calls } = fakeWorkHost({
      facts: async () => ({ ok: true, value: facts }),
      writeEvent: async () => ({ ok: true, value: 'exists' }),
    });
    await work.find(query);
    expect(valueOf(await work.facts(target))).toEqual(facts);
    expect(work.writeEvent).toBeTypeOf('function');
    expect(valueOf(await work.writeEvent(event))).toBe('exists');
    expect(calls).toEqual([['find', query], ['facts', target], ['writeEvent', event]]);
  });
});
