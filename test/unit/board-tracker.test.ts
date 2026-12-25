import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DecisionAskInput, DecisionProofWriter, DecisionRecordCall, LocalBoard } from '../../src/board/contract.js';
import { createLocalBoard } from '../../src/board/local.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import type { DecisionInput } from '../../src/core/owner-record.js';
import { ok } from '../../src/core/result.js';
import { commands, commandText, files as fileNames, flags, stateLock, values, type CommandName } from '../../src/names.js';
import { softwareBoard } from '../../src/recipes/software/board.js';
import { boardRepo, LAYOUT, type BoardRepo } from '../helpers/board-repo.js';
import { withFsWatch } from '../helpers/fake-deps.js';
import { HOME, HOOK } from '../helpers/guard-fixture.js';
import { sampleBoard } from '../helpers/sample-config.js';

const QUEUE = 'merge';
const LOCK_FILE = join(LAYOUT.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
const DOC_PATH = 'docs/design.md';
const HOSTED_LINE = 'Hosted boards come in FAC-M3 (provider plugin).';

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

/** The command that `connectorOf` gives the connector, which the remedy line of a refusal names. */
const PASSED_COMMAND = commands.start;

const connectorOf = (deps: Deps, tracker: string, command: CommandName = PASSED_COMMAND): LocalBoard =>
  createLocalBoard(deps, LAYOUT, {
    queueKey: QUEUE,
    recipe: softwareBoard,
    config: sampleBoard(),
    command,
    tracker,
    node: 'demo',
  });

/** The input of a decision record, from a request of the waiting file. The writer is never called by a refused write. */
const RECORD_CALL: DecisionRecordCall = {
  request: { id: 'D-1', title: 'Open', question: 'Why?', options: [{ key: 'a', text: 'Yes' }], openedAt: null, changedAt: null, group: null, kind: null, fields: null, docs: [], canonical: '{}', hash: 'f'.repeat(64) },
  option: 'a',
  note: null,
  at: '2030-01-02T03:04:05.678Z',
};

const writerCalls: DecisionInput[] = [];
const WRITER: DecisionProofWriter = async (input) => {
  writerCalls.push(input);
  return ok({ outcome: 'stored', warning: null });
};

type Write = (connector: LocalBoard) => Promise<CliResult<unknown>>;

/** Each write of the connector, with input that the local connector accepts. */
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

/** Each write of the connector, with input that the local connector refuses with exit 2. */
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
  ['item note with a full commit id', (c) => c.noteItem('B-1', 'a1b2c3d4e5'.repeat(4))],
  ['item close', (c) => c.closeItem('nope')],
  ['item close with a reason and a bad id', (c) => c.closeItem('nope', 'Work is complete')],
  ['item close with a line break in the reason', (c) => c.closeItem('B-1', 'Work\nis complete')],
  ['item close with a full commit id in the reason', (c) => c.closeItem('B-1', 'a1b2c3d4e5'.repeat(4))],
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
  ['decision record', (c) => c.recordDecision({ ...RECORD_CALL, at: 'yesterday' }, WRITER)],
];

/** The decision operations of the local board. A hosted kind refuses both. */
const DECISION_OPS: readonly (readonly [string, Write])[] = [
  ['decision request', (c) => c.decisionRequest('D-1')],
  ['decision record', (c) => c.recordDecision(RECORD_CALL, WRITER)],
];

const FILES = [fileNames.board, fileNames.waiting, fileNames.decisionLog];

describe('a hosted tracker kind refuses new board writes before any state read', () => {
  const cases: readonly (readonly [string, Write])[] = [
    ['epic add', (c) => c.addEpic({ title: 'Launch' })],
    ['epic update', (c) => c.updateEpic('E-1', { title: 'Release' })],
    ['epic remove', (c) => c.removeEpic('E-1')],
    ['epic add from label', (c) => c.addEpic({ fromLabel: 'Launch' })],
    ['track update', (c) => c.updateTrack('core', 'Release')],
    ['track remove', (c) => c.removeTrack('core')],
    ['queue remove', (c) => c.removeQueueRow('Docs')],
  ];

  it.each(cases)('%s exits 4 and leaves the board as it was', async (_name, write) => {
    const board = JSON.stringify({ merge: [{ name: 'Docs' }], items: [{ id: 'B-1', title: 'First', status: 'open', epic: 'Launch' }], tracks: [{ id: 'core', name: 'Core', roadmap: true }], epics: [{ id: 'E-1', title: 'Launch' }] });
    const repo = await boardRepo({ board });
    const before = new Map(repo.deps.files);
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    const error = errorOf(await write(connectorOf(watched, 'github')));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(HOSTED_LINE);
    expect(touched).toEqual([]);
    expect(repo.deps.files).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('a hosted tracker kind: each board write refuses with exit 4 and one line', () => {
  const CASES = values.trackerHosted.flatMap((kind) => WRITES.map(([name, write]) => [kind, name, write] as const));

  it.each(CASES)('%s: %s exits 4 with one line and a remedy', async (kind, _name, write) => {
    const repo = await repoWith();
    const error = errorOf(await write(connectorOf(repo.deps, kind)));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(kind);
    expect(error.message).toContain(HOSTED_LINE);
    expect(error.message).not.toContain('\n');
    expect(error.hint).toContain(`Set the tracker kind to ${values.trackerLocal}`);
  });

  it('names the command to run again in the remedy line, and the local tracker kind', async () => {
    const repo = await repoWith();
    const error = errorOf(await connectorOf(repo.deps, 'github').addItem({ title: 'Second', fields: { priority: 'P1' } }));
    expect(error.hint).toContain(commandText(PASSED_COMMAND));
    expect(error.hint).toContain(values.trackerLocal);
    expect(error.hint).not.toContain('\n');
  });

  it('names the command that the connector was given, and no other, in the remedy line', async () => {
    const repo = await repoWith();
    const error = errorOf(await connectorOf(repo.deps, 'github', commands.decide).addItem({ title: 'Second', fields: { priority: 'P1' } }));
    expect(error.hint).toContain(`"${commandText(commands.decide)}"`);
    expect(error.hint).not.toContain(commandText(commands.start));
  });

  it.each(BAD_WRITES)('%s exits 4 for bad input before any input check', async (_name, write) => {
    const repo = await repoWith();
    const error = errorOf(await write(connectorOf(repo.deps, 'jira')));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(HOSTED_LINE);
    expect(error.hint).toContain(`Set the tracker kind to ${values.trackerLocal}`);
    expect(error.hint).toContain(commandText(PASSED_COMMAND));
  });

  it('exits 4 for the hosted kind when the delete guard is off, because the refusal comes before the guard check', async () => {
    const repo = await repoWith();
    repo.deps.files.delete(HOOK);
    const error = errorOf(await connectorOf(repo.deps, 'linear').closeItem('B-1'));
    expect(error.message).toContain(HOSTED_LINE);
  });

  it('names the kind of the setup in the line, cleaned of control characters', async () => {
    const repo = await repoWith();
    const error = errorOf(await connectorOf(repo.deps, 'bad\nkind').closeItem('B-1'));
    expect(error.message).toContain('bad kind board');
    expect(error.message).not.toContain('\n');
  });
});

describe('a hosted tracker kind: a refused write changes nothing', () => {
  it.each(WRITES)('%s makes no commit, takes no lock, makes no copy and leaves the files byte for byte', async (_name, write) => {
    const repo = await repoWith();
    const before = new Map(repo.deps.files);
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    expect((await write(connectorOf(watched, 'github'))).ok).toBe(false);
    expect(touched).toEqual([]);
    expect(repo.gitCommands()).toEqual([]);
    expect(repo.commits).toEqual([]);
    expect(repo.deps.files.has(LOCK_FILE)).toBe(false);
    expect(repo.deps.files).toEqual(before);
    expect(repo.deps.warned).toEqual([]);
  });

  it('leaves the board file, the waiting file and the decision log as they were after every refused write', async () => {
    const repo = await repoWith();
    const before = FILES.map((file) => repo.textOf(file));
    const connector = connectorOf(repo.deps, 'github');
    for (const [, write] of WRITES) await write(connector);
    expect(FILES.map((file) => repo.textOf(file))).toEqual(before);
    expect(repo.textOf(fileNames.board)).toBe(START_BOARD);
    expect(repo.commits).toEqual([]);
  });
});

describe('a hosted tracker kind: the decision operations refuse before any read', () => {
  const CASES = values.trackerHosted.flatMap((kind) => DECISION_OPS.map(([name, op]) => [kind, name, op] as const));

  it.each(CASES)('%s: %s exits 4 with the hosted line, reads and writes no file, runs no git and never calls the writer', async (kind, _name, op) => {
    const repo = await repoWith();
    const before = new Map(repo.deps.files);
    const touched: string[] = [];
    const watched = withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`));
    writerCalls.length = 0;
    const error = errorOf(await op(connectorOf(watched, kind)));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(kind);
    expect(error.message).toContain(HOSTED_LINE);
    expect(error.hint).toContain(commandText(PASSED_COMMAND));
    expect(touched).toEqual([]);
    expect(repo.gitCommands()).toEqual([]);
    expect(writerCalls).toEqual([]);
    expect(repo.commits).toEqual([]);
    expect(repo.deps.files).toEqual(before);
  });

  it.each(DECISION_OPS)('%s exits 4 for the hosted kind when the delete guard is off, because the refusal comes first', async (_name, op) => {
    const repo = await repoWith();
    repo.deps.files.delete(HOOK);
    const error = errorOf(await op(connectorOf(repo.deps, 'github')));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(HOSTED_LINE);
  });
});

describe('a hosted tracker kind reads the local files; the local kind writes', () => {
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

  it.each(WRITES)('with the local kind, %s makes one commit and prints no tracker line', async (_name, write) => {
    const repo = await repoWith();
    const connector = connectorOf(repo.deps, values.trackerLocal);
    expect(connector.kind).toBe(values.trackerLocal);
    expect((await write(connector)).ok).toBe(true);
    expect(repo.commits).toHaveLength(1);
    expect(repo.deps.warned).toEqual([]);
  });

  it('with the local kind, a write that fails keeps its own exit kind and prints no tracker line', async () => {
    const repo = await repoWith();
    const error = errorOf(await connectorOf(repo.deps, values.trackerLocal).addItem({ title: 'x'.repeat(101), fields: { priority: 'P1' } }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(repo.deps.warned).toEqual([]);
    expect(repo.commits).toEqual([]);
  });
});
