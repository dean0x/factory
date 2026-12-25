import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DecisionAskInput, DecisionRecordCall, LocalBoard } from '../../src/board/contract.js';
import { createLocalBoard } from '../../src/board/local.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { commands, dirs, flags, values } from '../../src/names.js';
import { softwareBoard } from '../../src/recipes/software/board.js';
import { boardRepo, LAYOUT, type BoardRepo } from '../helpers/board-repo.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleBoard } from '../helpers/sample-config.js';

const QUEUE = 'merge';
const DOC_PATH = 'docs/design.md';

const START_BOARD = `${JSON.stringify(
  {
    [QUEUE]: [],
    items: [
      { id: 'B-1', title: 'First', status: 'open', stage: 'ticket' },
      { id: 'B-2', title: 'Next', status: 'open', stage: 'ticket' },
    ],
    tracks: [],
  },
  null,
  2,
)}\n`;

/** A waiting file that holds two requests, so a close has a request to take off and a rank has an order to change. */
const START_WAITING = `${JSON.stringify({ intro: '', groups: [], items: ['D-1', 'D-2'].map((id) => ({ id, title: 'Open', question: 'Why?', options: [{ key: 'a', text: 'Yes' }] })) }, null, 2)}\n`;

const DECISION: DecisionAskInput = {
  title: 'Pick a plan',
  question: 'Which plan do we build?',
  options: [{ key: 'a', text: 'Plan A' }],
};

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

const repoWith = async (): Promise<BoardRepo> => {
  const repo = await boardRepo({ board: START_BOARD, waiting: START_WAITING, env: { PATH: '/bin', XDG_STATE_HOME: '/state' } });
  repo.deps.seed(join(HOME, DOC_PATH), '# Design\n');
  return repo;
};

const connectorOf = (deps: Deps, tracker: string): LocalBoard =>
  createLocalBoard(deps, LAYOUT, {
    queueKey: QUEUE,
    recipe: softwareBoard,
    config: sampleBoard(),
    command: commands.start,
    tracker,
    node: 'demo',
  });

/** The input of a decision record, from a request of the waiting file. */
const RECORD_CALL: DecisionRecordCall = {
  request: { id: 'D-1', title: 'Open', question: 'Why?', options: [{ key: 'a', text: 'Yes' }], openedAt: null, changedAt: null, group: null, kind: null, fields: null, docs: [], canonical: '{}' },
  option: 'a',
  givenBy: null,
  note: null,
  at: '2030-01-02T03:04:05.678Z',
};

type Write = (connector: LocalBoard) => Promise<CliResult<unknown>>;

/** Each write of the connector, with input that the connector accepts. */
const WRITES: readonly (readonly [string, Write])[] = [
  ['item add', (c) => c.addItem({ title: 'Second', fields: { priority: 'P1' } })],
  ['item add with an epic', (c) => c.addItem({ title: 'Second', epic: 'Launch', fields: { priority: 'P1' } })],
  ['item update', (c) => c.updateItem('B-1', { title: 'Changed' })],
  ['item update with an epic only', (c) => c.updateItem('B-1', { epic: 'Launch' })],
  ['item move to a state', (c) => c.moveItem('B-1', { state: 'doing' })],
  ['item move to a stage', (c) => c.moveItem('B-1', { stage: 'building' })],
  ['item rank', (c) => c.rankItem('B-2', { edge: flags.first })],
  ['item note', (c) => c.noteItem('B-1', 'Progress is steady')],
  ['item close', (c) => c.closeItem('B-1')],
  ['item close with a reason', (c) => c.closeItem('B-1', 'Work is complete')],
  ['track add', (c) => c.addTrack({ id: 'core', name: 'Core', roadmap: true })],
  ['doc link', (c) => c.linkDoc({ id: 'B-1', path: DOC_PATH })],
  ['decision ask', (c) => c.askDecision(DECISION)],
  ['request doc link', (c) => {
    expect(typeof c.linkRequestDoc).toBe('function');
    return c.linkRequestDoc({ id: 'D-1', path: DOC_PATH });
  }],
  ['request update', (c) => c.updateRequest('D-1', { title: 'Changed' })],
  ['request rank', (c) => c.rankRequest('D-2', { edge: flags.first })],
  ['request close', (c) => c.closeRequest('D-1')],
  ['queue set', (c) => c.setQueueRow({ name: 'Docs', items: ['B-1'] })],
  ['queue set with a release group', (c) => c.setQueueRow({ name: 'Docs', items: ['B-1'], releaseGroup: 'Release 2' })],
];

/** Each write of the connector, with input that the connector refuses with exit 2. */
const BAD_WRITES: readonly (readonly [string, Write])[] = [
  ['item add', (c) => c.addItem({ title: 'x'.repeat(101), fields: { priority: 'P1' } })],
  ['item add with an epic', (c) => c.addItem({ title: 'Second', epic: 'x'.repeat(61), fields: { priority: 'P1' } })],
  ['item update', (c) => c.updateItem('nope', { title: 'Changed' })],
  ['item update with an epic', (c) => c.updateItem('B-1', { epic: 'two\nlines' })],
  ['item move', (c) => c.moveItem('nope', { state: 'unknown' })],
  ['item rank with a bad id', (c) => c.rankItem('nope', { edge: flags.first })],
  ['item rank after a bad id', (c) => c.rankItem('B-2', { after: 'nope' })],
  ['item rank after itself', (c) => c.rankItem('B-2', { after: 'B-2' })],
  ['item note with a bad id', (c) => c.noteItem('nope', 'Progress is steady')],
  ['item note with a line break', (c) => c.noteItem('B-1', 'Progress\nis steady')],
  ['item close', (c) => c.closeItem('nope')],
  ['item close with a reason and a bad id', (c) => c.closeItem('nope', 'Work is complete')],
  ['item close with a line break in the reason', (c) => c.closeItem('B-1', 'Work\nis complete')],
  ['track add', (c) => c.addTrack({ id: 'Bad Id', name: '', roadmap: true })],
  ['doc link', (c) => c.linkDoc({ id: 'B-1', path: '../outside.md' })],
  ['decision ask', (c) => c.askDecision({ title: '', question: '', options: [] })],
  ['request doc link', (c) => {
    expect(typeof c.linkRequestDoc).toBe('function');
    return c.linkRequestDoc({ id: 'nope', path: '../outside.md' });
  }],
  ['request close', (c) => c.closeRequest('nope')],
  ['queue set', (c) => c.setQueueRow({ name: ' ' })],
  ['queue set with a release group', (c) => c.setQueueRow({ name: 'Docs', releaseGroup: 'two\nlines' })],
  ['decision request', (c) => c.decisionRequest('nope')],
];

const KINDS = [values.trackerLocal, ...values.trackerHosted];

describe('the local files are the board for each tracker kind', () => {
  it.each(values.trackerHosted)('reads the items, the tracks and the changes from the local files for %s, and exits 0', async (kind) => {
    const repo = await repoWith();
    const connector = connectorOf(repo.deps, kind);
    expect(connector.kind).toBe(kind);
    expect(valueOf(await connector.listItems({ all: true })).map((item) => item.id)).toEqual(['B-1', 'B-2']);
    expect(valueOf(await connector.listTracks())).toEqual([]);
    const request = { title: 'Open', options: ['a'], openedAt: null, group: 'now', kind: 'decision', question: 'Why?', changedAt: null };
    expect(valueOf(await connector.listRequests())).toEqual([{ id: 'D-1', ...request }, { id: 'D-2', ...request }]);
    expect(valueOf(await connector.listQueue())).toEqual([]);
    expect(valueOf(await connector.readChanges(null))).toEqual({ events: [], cursor: null });
    expect(repo.deps.warned).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it.each(KINDS.flatMap((kind) => WRITES.map(([name, write]) => [kind, name, write] as const)))('with the kind %s, %s makes one commit and prints no tracker line', async (kind, _name, write) => {
    const repo = await repoWith();
    const connector = connectorOf(repo.deps, kind);
    expect(connector.kind).toBe(kind);
    expect((await write(connector)).ok).toBe(true);
    expect(repo.commits).toHaveLength(1);
    expect(repo.deps.warned).toEqual([]);
  });

  it.each(BAD_WRITES)('with a hosted kind, %s stops for bad input with exit 2 and changes no file', async (_name, write) => {
    const repo = await repoWith();
    const before = new Map(repo.deps.files);
    expect(exitCodeOf[errorOf(await write(connectorOf(repo.deps, 'jira'))).kind]).toBe(2);
    expect(repo.commits).toEqual([]);
    expect(repo.deps.files).toEqual(before);
  });

  it('with a hosted kind, reads and records a decision', async () => {
    const repo = await repoWith();
    repo.deps.seedDir(join(LAYOUT.stateDir, dirs.profile));
    const connector = connectorOf(repo.deps, 'github');
    const request = valueOf(await connector.decisionRequest('D-1'));
    expect(valueOf(await connector.recordDecision({ ...RECORD_CALL, request }))).toMatchObject({ id: 'D-1', option: 'a' });
    expect(repo.commits).toHaveLength(1);
  });
});
