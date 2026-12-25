import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { headConflictOf } from '../../src/board/edit.js';
import { parseBoard, parseDecisionLog, parseWaiting } from '../../src/board/files.js';
import { findWorkItem, recordWork, type WorkItemQuery } from '../../src/board/record-flow.js';
import type { CliResult } from '../../src/cli/errors.js';
import { localBoardOf } from '../../src/commands/board-open.js';
import { ok } from '../../src/core/result.js';
import { requestLinkLabels, boardKeys, commands } from '../../src/names.js';
import type { CheckedRecord } from '../../src/recipes/entry.js';
import { softwareRecipe } from '../../src/recipes/software/entry.js';
import { softwareQueueKey } from '../../src/recipes/software/words.js';
import { branchOf } from '../../src/workers/registry.js';
import { REQUEST_LINK, answeredLinkRow, closedLinkRow, linkedRequest } from '../helpers/linked-request.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { importPathsOf, stripComments } from '../helpers/source-scan.js';

type Row = Readonly<Record<string, unknown>>;
const { point, ref, head, item } = REQUEST_LINK;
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
    const linked = [closedLinkRow()];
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
    { name: 'open request', waiting: [linkedRequest()], log: [] },
    { name: 'settled close', waiting: [], log: [closedLinkRow()] },
    { name: 'settled answer', waiting: [], log: [answeredLinkRow()] },
    { name: 'close of an earlier version', waiting: [], log: [{ ...closedLinkRow(), decider: 'coordinator', relayed: 'marker', relayed_by: 'ada' }] },
    { name: 'answer of an earlier version', waiting: [], log: [{ ...answeredLinkRow(), by: 'owner' }] },
  ])('requires the pinned head for a closed item from a link in a $name', ({ waiting, log }) => {
    const closed = { ...target, status: 'done', lane: 'beta' };
    expect(find([decoys[0], { ...closed, [boardKeys.mergedPrHead]: head }, decoys[1]], waiting, log)).toMatchObject(found(item));
    expect(find([decoys[0], closed, decoys[1]], waiting, log)).toEqual(refused('the closed item does not record the pinned head'));
  });

  it('ignores the display link on an answer when its request has no link', () => {
    const answer = answeredLinkRow({ ...linkedRequest(), fields: [] });
    expect(find([target, ...decoys], [], [{ ...closedLinkRow(), ...answer, board_item: 'B-2' }])).toMatchObject(found(item));
  });

  it('finds the same item when the branch and several requests name it', () => {
    expect(find([decoys[0], target, decoys[1]], [linkedRequest('D-2')], [closedLinkRow()])).toMatchObject(found(item));
  });

  it('reports several items when an open request and a settled request link different items', () => {
    const other = closedLinkRow('D-2', { ...REQUEST_LINK, item: 'B-2' });
    expect(find([decoys[0], target, decoys[1]], [linkedRequest()], [other])).toEqual(refused('several items link to the reference'));
  });

  it('reports a conflict when the branch and link match different items', () => {
    const request = linkedRequest('D-1', { ...REQUEST_LINK, item: 'B-2' });
    expect(find([decoys[0], target, decoys[1]], [request])).toEqual(refused('the linked item and the head branch match different items'));
  });

  it('refuses an open link if the item id differs only in letter case, even with a branch match', () => {
    const request = linkedRequest('D-1', { ...REQUEST_LINK, item: item.toLowerCase() });
    expect(find([decoys[0], target, decoys[1]], [request])).toMatchObject(linkFault('D-1'));
  });

  it('refuses a settled link if the item id differs only in letter case, even with a branch match', () => {
    const row = closedLinkRow('D-1', { ...REQUEST_LINK, item: item.toLowerCase() });
    expect(find([decoys[0], target, decoys[1]], [], [row])).toMatchObject(linkFault('D-1'));
  });

  it('refuses a link to a missing item, even with a branch match', () => {
    const request = linkedRequest('D-1', { ...REQUEST_LINK, item: 'B-9' });
    expect(find([target, ...decoys], [request])).toMatchObject({
      ok: false, error: { kind: 'failure', message: 'a linked request names an item that is not on the board', hint: expect.stringContaining('factory doctor') },
    });
  });

  it('compares references in the form that the recipe parser returns', () => {
    const normalized = { ...rules, parseRef: (text: string) => rules.parseRef(text.replace(/^ref:/u, '')) };
    const request = linkedRequest('D-1', { ...REQUEST_LINK, ref: `ref:${ref}` });
    expect(findWorkItem(itemsOf({ ...target, lane: 'beta' }), waitingOf(request), valueOf(parseDecisionLog(logText())), normalized, query))
      .toMatchObject(found(item));
  });

  it('gives the lookup command in the remedy for an invalid former worker list', () => {
    expect(find([itemRecord(item, { unassigned_from: 'alpha' })])).toMatchObject({
      ok: false, error: { kind: 'failure', message: expect.stringContaining('is not a list of text'), hint: `Check the item in board.json, then run "factory pr merge ${ref}" again.` },
    });
  });
});

describe('stored links in work lookup', () => {
  const rows = [decoys[0], { ...target, lane: 'beta' }, decoys[1]];

  it('uses the wrapped link even if an answer has only part of a display link', () => {
    expect(find(rows, [], [{ ...answeredLinkRow(), board_item: 'B-2' }])).toMatchObject(found(item));
  });

  it('refuses a wrapped request id that differs from the row id', () => {
    const answer = answeredLinkRow(linkedRequest('D-2'));
    const close = closedLinkRow();
    expect(find(rows, [], [answer, close])).toMatchObject(found(item));
    expect(find(rows, [], [{ ...answer, item: 'D-3: Private title' }, close])).toMatchObject(linkFault('D-3'));
  });

  it('reads a request that only names an item as a request with no link', () => {
    const request = linkedRequest('D-2');
    const mention = { ...request, fields: request.fields.filter(({ label }) => label === requestLinkLabels.item) };
    expect(find(rows, [mention])).toEqual(refused('no item matches the reference or head branch'));
    expect(find([target, ...decoys], [mention])).toMatchObject(found(item));
  });

  it('reads a stored request that has more fields than a new request can have', () => {
    const request = linkedRequest('D-2');
    const extra = Array.from({ length: 12 }, (_, index) => ({ label: `Context ${index}`, text: 'OK' }));
    const mention = request.fields.filter(({ label }) => label === requestLinkLabels.item);
    expect(find(rows, [{ ...request, fields: [...request.fields, ...extra] }])).toMatchObject(found(item));
    expect(find([target, ...decoys], [{ ...request, fields: [...mention, ...extra] }])).toMatchObject(found(item));
  });

  it('does not treat a link without its item as an unrelated request', () => {
    const request = linkedRequest('D-2');
    const incomplete = { ...request, fields: request.fields.filter(({ label }) => label !== requestLinkLabels.item) };
    expect(find([decoys[0], target, decoys[1]], [incomplete])).toMatchObject(linkFault('D-2'));
    expect(find([decoys[0], target, decoys[1]], [], [answeredLinkRow(incomplete)])).toMatchObject(linkFault('D-2'));
  });

  it('refuses an invalid link even after a valid request matches', () => {
    const broken = linkedRequest('D-2', { ...REQUEST_LINK, head: 'not-a-head' });
    expect(find([target, ...decoys], [linkedRequest(), broken])).toMatchObject(linkFault('D-2'));
  });
});

describe('head conflicts', () => {
  const [row] = itemsOf({ ...target, [boardKeys.mergedPrHead]: head });
  if (row === undefined) throw new Error('the fixture has no item');

  it('refuses a different head on the same item', () => {
    expect(headConflictOf(row, 'b'.repeat(40))).toBe(`${item} records another head already`);
  });

  it('permits a rerun for the same head', () => {
    expect(headConflictOf(row, head)).toBeNull();
  });
});

it('records checked work once, with no request and no answer on the board', async () => {
  const checked = { head, ref, stage: 'merged', summary: 'work complete' } as CheckedRecord;
  const sample = sampleConfigWithBoard();
  const config = { ...sample, entry: { ...softwareRecipe, recordCheck: { ...check, check: async () => ok(checked) } } };
  const repo = await boardNode({ config, board: boardText([target]), decisionLog: logText() });
  const board = { home: HOME, config, connector: localBoardOf(repo.deps, HOME, config, commands.item) };
  const record = () => recordWork(repo.deps, board, { id: item, ref, project: 'web' });

  expect(await recordWork(repo.deps, board, { id: item, ref, project: 'web', head: 'b'.repeat(40) })).toMatchObject({
    ok: false, error: {
      message: 'the head of the record does not match the confirmed head',
      hint: 'Check the reference and its current head. Run "factory item record --help" to see the options.',
    },
  });
  expect(repo.commits).toHaveLength(0);
  expect(await record()).toMatchObject({ ok: true, value: {
    checked, recorded: { changed: true, item: { id: item, record: { result: { kind: 'merged', ref: '42', at: '2030-01-02T03:04:05.678Z' } } } },
  } });
  const written = repo.textOf('board.json');
  expect(await record()).toMatchObject({ ok: true, value: { checked, recorded: { changed: false } } });
  expect(repo.textOf('board.json')).toBe(written);
  expect(repo.commits.map((commit) => commit.staged)).toEqual([['board.json']]);
});

describe('the layers of the record flow: static checks of the source', () => {
  it.each(['board/decide.ts', 'board/local.ts', 'board/record-flow.ts', 'commands/item.ts'])('%s has no command import outside its layer', (path) => {
    const file = join(__dirname, '..', '..', 'src', path);
    const imported = importPathsOf(stripComments(readFileSync(file, 'utf8'))).map((name) => resolve(dirname(file), name));
    const forbidden = path === 'board/record-flow.ts'
      ? /[/\\]commands[/\\]/
      : /[/\\](?:decide-read|commands[/\\]decide)(?:\.[cm]?[jt]s)?$/;
    expect(imported.length).toBeGreaterThan(0);
    expect(imported.filter((name) => forbidden.test(name))).toEqual([]);
  });
});
