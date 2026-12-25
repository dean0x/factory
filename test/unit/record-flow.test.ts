import { describe, expect, it } from 'vitest';
import { approvalProof, linkedApprovalsOf } from '../../src/board/decide.js';
import { headConflictIn } from '../../src/board/edit.js';
import { parseBoard, parseDecisionLog, parseWaiting } from '../../src/board/files.js';
import { branchesOf, findWorkItem, openRequestsOf, recordWork, type WorkItemQuery } from '../../src/board/record-flow.js';
import type { CliResult } from '../../src/cli/errors.js';
import { localBoardOf } from '../../src/commands/board-open.js';
import { guardReadOf } from '../../src/core/guard-source.js';
import { ok } from '../../src/core/result.js';
import { approvalLinkLabels, boardKeys, commands, files, guardIds, program } from '../../src/names.js';
import type { CheckedRecord } from '../../src/recipes/entry.js';
import { softwareRecipe } from '../../src/recipes/software/entry.js';
import { softwareGuardIds } from '../../src/recipes/software/guard-parts.js';
import { softwareQueueKey } from '../../src/recipes/software/words.js';
import { branchOf } from '../../src/workers/registry.js';
import { APPROVAL_LINK, approvalAnswer, approvalRelay, approvalRequest } from '../helpers/approval-go.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { HOME } from '../helpers/guard-fixture.js';
import { GUARD_STORE, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';

type Row = Readonly<Record<string, unknown>>;
const { point, ref, head, item } = APPROVAL_LINK;
const check = softwareRecipe.recordCheck;
if (check === undefined) throw new Error('the recipe has no record check');
const rules = { points: [point], parseRef: check.parseRef, parseHead: check.parseHead };
const query: WorkItemQuery = { point, ref, branch: branchOf('alpha'), recordedHead: head, closed: 'done', workerField: 'lane', remedy: { command: 'pr merge', rest: ` ${ref}` } };

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const itemsOf = (...rows: readonly Row[]) => valueOf(parseBoard(boardText(rows), softwareQueueKey)).items;
const waitingOf = (...items: readonly Row[]) => valueOf(parseWaiting(JSON.stringify({ intro: '', groups: [], items })));
const logText = (...rows: readonly Row[]) => JSON.stringify({ rows });
const find = (rows: readonly Row[], waiting: readonly Row[] = [], log: readonly Row[] = []) =>
  findWorkItem(itemsOf(...rows), waitingOf(...waiting), valueOf(parseDecisionLog(logText(...log))), rules, query);

const target = itemRecord(item, { lane: 'alpha' });
const decoys = [itemRecord('B-2', { lane: 'beta' }), itemRecord('B-3', { lane: 'beta' })] as const;
const found = (id: string) => ({ ok: true, value: { kind: 'found', item: { id } } });
const refused = (cause: string) => ({ ok: true, value: { kind: 'lookup', cause } });
const linkFault = (id: string) => ({
  ok: false, error: { kind: 'failure', message: `the link of request "${id}" is invalid`, hint: expect.stringContaining('factory doctor') },
});

describe('work item lookup', () => {
  it('finds a branch match between items of another worker', () => {
    expect(find([decoys[0], target, decoys[1]])).toMatchObject(found(item));
  });

  it('requires the pinned head for a closed branch match', () => {
    const closed = { ...target, status: 'done' };
    expect(find([decoys[0], { ...closed, [boardKeys.mergedPrHead]: head }, decoys[1]])).toMatchObject(found(item));
    expect(find([decoys[0], closed, decoys[1]])).toEqual(refused('the closed item does not record the pinned head'));
  });

  it('reports several items if two open items match the branch', () => {
    expect(find([decoys[0], target, itemRecord('B-4', { lane: 'alpha' }), decoys[1]])).toEqual(refused('several items match the head branch'));
  });

  it('refuses a single link when two items match the branch at the pin', () => {
    const closed = { ...target, status: 'done', [boardKeys.mergedPrHead]: head };
    const open = itemRecord('B-4', { lane: 'beta' });
    const linked = [approvalRelay()];
    expect(find([decoys[0], closed, open, decoys[1]], [], linked)).toMatchObject(found(item));
    expect(find([decoys[0], closed, { ...open, lane: 'alpha' }, decoys[1]], [], linked))
      .toEqual(refused('several items match the head branch'));
  });

  it('does not match a closed item at the pin on another worker branch', () => {
    const closed = { ...target, status: 'done', [boardKeys.mergedPrHead]: head };
    expect(find([decoys[0], closed, decoys[1]])).toMatchObject(found(item));
    expect(find([decoys[0], { ...closed, lane: 'beta' }, decoys[1]]))
      .toEqual(refused('no item matches the reference or head branch'));
  });

  it('finds an open item from the branch of a former worker', () => {
    expect(find([decoys[0], itemRecord(item, { unassigned_from: ['beta', 'alpha'] }), decoys[1]])).toMatchObject(found(item));
  });

  it.each([
    { name: 'open request', waiting: [approvalRequest()], log: [] },
    { name: 'settled close', waiting: [], log: [approvalRelay()] },
    { name: 'settled answer', waiting: [], log: [approvalAnswer().row] },
  ])('requires the pinned head for a closed item from a link in a $name', ({ waiting, log }) => {
    const closed = { ...target, status: 'done', lane: 'beta' };
    expect(find([decoys[0], { ...closed, [boardKeys.mergedPrHead]: head }, decoys[1]], waiting, log)).toMatchObject(found(item));
    expect(find([decoys[0], closed, decoys[1]], waiting, log)).toEqual(refused('the closed item does not record the pinned head'));
  });

  it('ignores the display link on an answer when its request has no link', () => {
    const answer = approvalAnswer({ ...approvalRequest(), fields: [] });
    expect(find([target, ...decoys], [], [{ ...approvalRelay(), ...answer.row, board_item: 'B-2' }])).toMatchObject(found(item));
  });

  it('finds the same item when the branch and several requests name it', () => {
    expect(find([decoys[0], target, decoys[1]], [approvalRequest('D-2')], [approvalRelay()])).toMatchObject(found(item));
  });

  it('reports several items when an open request and a settled request link different items', () => {
    const other = approvalRelay('D-2', undefined, { ...APPROVAL_LINK, item: 'B-2' });
    expect(find([decoys[0], target, decoys[1]], [approvalRequest()], [other])).toEqual(refused('several items link to the reference'));
  });

  it('reports a conflict when the branch and link match different items', () => {
    const request = approvalRequest('D-1', { ...APPROVAL_LINK, item: 'B-2' });
    expect(find([decoys[0], target, decoys[1]], [request])).toEqual(refused('the linked item and the head branch match different items'));
  });

  it('refuses an open link if the item id differs only in letter case, even with a branch match', () => {
    const request = approvalRequest('D-1', { ...APPROVAL_LINK, item: item.toLowerCase() });
    expect(find([decoys[0], target, decoys[1]], [request])).toMatchObject(linkFault('D-1'));
  });

  it('refuses a settled link if the item id differs only in letter case, even with a branch match', () => {
    const row = approvalRelay('D-1', undefined, { ...APPROVAL_LINK, item: item.toLowerCase() });
    expect(find([decoys[0], target, decoys[1]], [], [row])).toMatchObject(linkFault('D-1'));
  });

  it('refuses a link to a missing item, even with a branch match', () => {
    const request = approvalRequest('D-1', { ...APPROVAL_LINK, item: 'B-9' });
    expect(find([target, ...decoys], [request])).toMatchObject({
      ok: false, error: { kind: 'failure', message: 'a linked request names an item that is not on the board', hint: expect.stringContaining('factory doctor') },
    });
  });

  it('compares references in the form that the recipe parser returns', () => {
    const normalized = { ...rules, parseRef: (text: string) => rules.parseRef(text.replace(/^ref:/u, '')) };
    const request = approvalRequest('D-1', { ...APPROVAL_LINK, ref: `ref:${ref}` });
    expect(findWorkItem(itemsOf({ ...target, lane: 'beta' }), waitingOf(request), valueOf(parseDecisionLog(logText())), normalized, query))
      .toMatchObject(found(item));
  });

  it('gives the lookup command in the remedy for an invalid former worker list', () => {
    const [row] = itemsOf(itemRecord(item, { unassigned_from: 'alpha' }));
    if (row === undefined) throw new Error('the fixture has no item');
    expect(branchesOf(row, null, query.remedy)).toMatchObject({
      ok: false, error: { kind: 'failure', message: expect.stringContaining('is not a list of text'), hint: `Check the item in board.json, then run "factory pr merge ${ref}" again.` },
    });
  });
});

describe('stored links in work lookup and approval proof', () => {
  const rows = [decoys[0], { ...target, lane: 'beta' }, decoys[1]];
  const proof = (log: readonly Row[], waiting = waitingOf(), stored = [approvalAnswer().record]) => {
    const docs = { waiting, log: valueOf(parseDecisionLog(logText(...log))) };
    const linked = linkedApprovalsOf(docs.waiting, docs.log, item, point, rules);
    return approvalProof({ docs, linked, stored: ok(stored), rules, ref, head });
  };

  it('uses the wrapped link even if an answer has only part of a display link', () => {
    const answer = { ...approvalAnswer().row, board_item: 'B-2' };
    expect(find(rows, [], [answer])).toMatchObject(found(item));
    expect(proof([answer])).toEqual(ok({ kind: 'record', id: 'D-1', decider: 'owner' }));
  });

  it('refuses a wrapped request id that differs from the row id, even before a newer approval', () => {
    const answer = approvalAnswer(approvalRequest('D-2'));
    const relay = approvalRelay();
    const stored = [answer.record];
    expect(find(rows, [], [answer.row, relay])).toMatchObject(found(item));
    expect(proof([answer.row, relay], waitingOf(), stored)).toEqual(ok({ kind: 'relayed', id: 'D-1', decider: 'coordinator' }));
    const broken = { ...answer.row, item: 'D-3: Private title' };
    expect(find(rows, [], [broken, relay])).toMatchObject(linkFault('D-3'));
    expect(proof([broken, relay], waitingOf(), stored)).toMatchObject(linkFault('D-3'));
  });

  it('limits proof to the named item but reads all rows for work lookup', () => {
    const relay = approvalRelay();
    const other = approvalAnswer(approvalRequest('D-2', { ...APPROVAL_LINK, item: 'B-2', ref: '43' }));
    expect(find(rows, [], [relay, other.row])).toMatchObject(found(item));
    const broken = { ...other.row, item: 'D-3: Private title' };
    expect(find(rows, [], [relay, broken])).toMatchObject(linkFault('D-3'));
    expect(proof([relay, broken], waitingOf(), [])).toEqual(ok({ kind: 'relayed', id: 'D-1', decider: 'coordinator' }));
  });

  it('keeps an item-only waiting mention out of link lookup and blocks approval', () => {
    const request = approvalRequest('D-2');
    const mention = { ...request, fields: request.fields.filter(({ label }) => label === approvalLinkLabels.item) };
    const waiting = waitingOf(mention);
    expect(find(rows, [mention])).toEqual(refused('no item matches the reference or head branch'));
    expect(openRequestsOf(waiting, rules, { item, ref })).toEqual(ok(['D-2']));
    expect(proof([approvalRelay()], waiting)).toMatchObject(linkFault('D-2'));
  });
});

describe('open requests for work', () => {
  it('waits only for the item named by an oversized item-only mention', () => {
    const request = approvalRequest('D-2', { ...APPROVAL_LINK, item: 'B-2', ref: '43' });
    const fields = [
      ...request.fields.filter(({ label }) => label === approvalLinkLabels.item),
      ...Array.from({ length: 12 }, (_, index) => ({ label: `Context ${index}`, text: 'OK' })),
    ];
    const waiting = waitingOf({ ...request, fields });
    expect(openRequestsOf(waiting, rules, { item, ref })).toEqual(ok([]));
    expect(openRequestsOf(waiting, rules, { item: 'B-2', ref: '43' })).toEqual(ok(['D-2']));
  });

  it('lists open requests that name the item or link the reference', () => {
    const unrelated = (id: string) => approvalRequest(id, { ...APPROVAL_LINK, item: 'B-2', ref: '43' });
    const sameItem = approvalRequest('D-2', { ...APPROVAL_LINK, ref: '43' });
    const sameRef = approvalRequest('D-3', { ...APPROVAL_LINK, item: 'B-2' });
    expect(openRequestsOf(waitingOf(unrelated('D-1'), sameItem, sameRef, unrelated('D-4')), rules, { item, ref }))
      .toEqual(ok(['D-2', 'D-3']));
  });

  it('does not treat a link without its item as an unrelated request', () => {
    const request = approvalRequest('D-2');
    const incomplete = { ...request, fields: request.fields.filter(({ label }) => label !== approvalLinkLabels.item) };
    expect(find([decoys[0], target, decoys[1]], [incomplete])).toMatchObject(linkFault('D-2'));
    expect(find([decoys[0], target, decoys[1]], [], [approvalAnswer(incomplete).row])).toMatchObject(linkFault('D-2'));
  });

  it('refuses an invalid link even after a valid request matches', () => {
    const broken = approvalRequest('D-2', { ...APPROVAL_LINK, head: 'not-a-head' });
    expect(openRequestsOf(waitingOf(approvalRequest(), broken), rules, { item, ref })).toMatchObject(linkFault('D-2'));
  });
});

describe('head conflicts', () => {
  const rows = itemsOf(decoys[0], target, { ...decoys[1], [boardKeys.mergedPrHead]: head });

  it('names another item that records the head', () => {
    expect(headConflictIn(rows, item, head)).toBe('the item B-3 records the head of this check already');
  });

  it('refuses a different head on the same item', () => {
    expect(headConflictIn(itemsOf({ ...target, [boardKeys.mergedPrHead]: 'b'.repeat(40) }), item, head)).toBe(`${item} records another head already`);
  });

  it('permits a rerun for the same head even when another item holds it', () => {
    expect(headConflictIn(itemsOf({ ...target, [boardKeys.mergedPrHead]: head }, { ...decoys[1], [boardKeys.mergedPrHead]: head }), item, head)).toBeNull();
  });
});

it('records one item while an oversized approval request waits for another item', async () => {
  const checked = { head, ref, stage: check.stage, summary: 'work complete' } as CheckedRecord;
  const sample = sampleConfigWithBoard();
  const config = { ...sample, entry: { ...softwareRecipe, recordCheck: { ...check, check: async () => ok(checked) } } };
  const request = approvalRequest('D-2', { ...APPROVAL_LINK, item: 'B-2', ref: '43' });
  const fields = [...request.fields, ...Array.from({ length: 9 }, (_, index) => ({ label: `Context ${index}`, text: 'OK' }))];
  const waiting = JSON.stringify({ intro: '', groups: [], items: [{ ...request, fields }] });
  const repo = await boardNode({ config, board: boardText([target, ...decoys]), waiting, decisionLog: logText(approvalRelay()) });
  const board = { home: HOME, config, connector: localBoardOf(repo.deps, HOME, config, commands.item) };
  const before = new Map(repo.deps.files);

  expect(await recordWork(repo.deps, board, { id: 'B-2', ref: '43', project: 'web' })).toMatchObject({
    ok: false, error: { kind: 'failure', message: 'request "D-2" is still open' },
  });
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toEqual([]);

  expect(await recordWork(repo.deps, board, { id: item, ref, project: 'web' })).toMatchObject({
    ok: true, value: { recorded: { changed: true, item: { id: item } } },
  });
  expect(repo.textOf('waiting.json')).toBe(waiting);
  expect(repo.commits.map((commit) => commit.staged)).toEqual([['board.json']]);
});

it.each([{ off: [] }, { off: [softwareGuardIds.prRules, guardIds.ownerGo] }])('returns record data and off guard ids: $off', async ({ off }) => {
  const checked = { head, ref, stage: check.stage, summary: 'work complete' } as CheckedRecord;
  const sample = withGuardsOff(sampleConfigWithBoard(), off);
  const config = { ...sample, entry: { ...softwareRecipe, recordCheck: { ...check, check: async () => ok(checked) } } };
  const repo = await boardNode({ config, board: boardText([target]), decisionLog: logText(approvalRelay()) });
  repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
  const { deps } = await guardReadOf(repo.deps, HOME, config, 'always');
  const board = { home: HOME, config, connector: localBoardOf(deps, HOME, config, commands.item) };
  const record = () => recordWork(deps, board, { id: item, ref, project: 'web' });

  expect(await recordWork(deps, board, { id: item, ref, project: 'web', head: 'b'.repeat(40) })).toMatchObject({
    ok: false, error: {
      message: 'the head of the record does not match the confirmed head',
      hint: 'Check the reference and its current head. Run "factory item record --help" to see the options.',
    },
  });
  expect(repo.commits).toHaveLength(0);
  expect(await record()).toMatchObject({ ok: true, value: {
    checked, recorded: { changed: true, item: { id: item, record: { result: { kind: 'merged', ref: '42', at: '2030-01-02T03:04:05.678Z' } } } },
    offGuards: off,
  } });
  const written = repo.textOf('board.json');
  expect(await record()).toMatchObject({ ok: true, value: { checked, recorded: { changed: false }, offGuards: off } });
  expect(repo.textOf('board.json')).toBe(written);
  expect(repo.commits.map((commit) => commit.staged)).toEqual([['board.json']]);
});

describe('item record and an answer that another person or session passed on', () => {
  const passed_on = 'owner answer, passed on, caller not checked, no owner proof';
  const answer = approvalAnswer();
  const relay = approvalRelay();
  const { decider: _decider, relayed: _relayed, ...noMarks } = relay;
  const checked = { head, ref, stage: check.stage, summary: 'work complete' } as CheckedRecord;

  const worldOf = async (row: Row, off: readonly string[]) => {
    const sample = withGuardsOff(sampleConfigWithBoard(), off);
    const config = { ...sample, entry: { ...softwareRecipe, recordCheck: { ...check, check: async () => ok(checked) } } };
    const repo = await boardNode({ config, board: boardText([target]), decisionLog: logText(row) });
    repo.deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, repo.deps.now()));
    repo.deps.seed(`/state/${program}/${files.ownerDecisions}`, JSON.stringify({ schema: 1, records: [answer.record] }));
    const { deps } = await guardReadOf(repo.deps, HOME, config, 'always');
    const board = { home: HOME, config, connector: localBoardOf(deps, HOME, config, commands.item) };
    return { repo, record: () => recordWork(deps, board, { id: item, ref, project: 'web' }), prove: () => board.connector.proveApproval(item, point, ref, head) };
  };
  const OFF = [[], [guardIds.sessionChecks, guardIds.boardEdits, softwareGuardIds.prRules]];
  /** The store holds a go for the same id, so a relay stops on that conflict. A relay of another id has no such record. */
  const relayRow = approvalRelay('D-2');
  const ROWS = [['a relayed go', relayRow, 'D-2'], ['an owner answer', answer.row, 'D-1']] as const;

  it.each(OFF.flatMap((off) => ROWS.map(([name, row, id]) => ({ name, row, id, off }))))(
    'refuses $name that also holds the passed-on key, with these guards off: $off', async ({ row, id, off }) => {
      const valid = await worldOf(row, off);
      expect(await valid.prove()).toMatchObject({ ok: true });
      expect(await valid.record()).toMatchObject({ ok: true });
      expect(valid.repo.commits).toHaveLength(1);

      const world = await worldOf({ ...row, passed_on }, off);
      const before = new Map(world.repo.deps.files);
      const refusal = { ok: false, error: { kind: 'failure', message: `request "${id}" has no settled approval` } };
      expect(await world.prove()).toMatchObject(refusal);
      expect(await world.record()).toMatchObject(refusal);
      expect(world.repo.deps.files).toEqual(before);
      expect(world.repo.commits).toEqual([]);
    },
  );

  it.each([guardIds.ownerGo, softwareGuardIds.approvalMerge])('gives no proof with %s off, although the record then needs none', async (guard) => {
    const valid = await worldOf(relayRow, [guard]);
    expect(await valid.prove()).toMatchObject({ ok: true });
    const world = await worldOf({ ...relayRow, passed_on }, [guard]);
    expect(await world.prove()).toMatchObject({ ok: false, error: { message: 'request "D-2" has no settled approval' } });
  });

  it('refuses a plain passed-on row, also with an owner record of the same id', async () => {
    const world = await worldOf({ ...noMarks, passed_on, relayed_by: 'session-2' }, []);
    expect(await world.record()).toMatchObject({ ok: false, error: { kind: 'failure', message: 'request "D-1" has no settled approval' } });
    expect(world.repo.commits).toEqual([]);
  });

  it('does not clear an earlier stop of the owner with an answer that holds the passed-on key', () => {
    const stop = approvalAnswer(approvalRequest('D-1'), 'stop');
    const go = approvalAnswer(approvalRequest('D-2'));
    const last = approvalRelay('D-3');
    const proof = (middle: Row) => {
      const docs = { waiting: waitingOf(), log: valueOf(parseDecisionLog(logText(stop.row, middle, last))) };
      return approvalProof({ docs, linked: linkedApprovalsOf(docs.waiting, docs.log, item, point, rules), stored: ok([stop.record, go.record]), rules, ref, head });
    };
    expect(proof(go.row)).toEqual(ok({ kind: 'relayed', id: 'D-3', decider: 'coordinator' }));
    expect(proof({ ...go.row, passed_on })).toMatchObject({ ok: false, error: { message: 'the owner answered stop on request "D-1"' } });
  });
});
