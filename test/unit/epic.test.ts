import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { files } from '../../src/names.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { HOME } from '../helpers/guard-fixture.js';
import { captureSink } from '../helpers/sink.js';

const epic = (id: string) => ({ id, title: `Work ${id}` });
const withEpics = (epics: unknown, items: readonly Record<string, unknown>[] = []) =>
  `${boardText(items).trimEnd().slice(0, -2)},\n  "epics": ${JSON.stringify(epics)}\n}\n`;

const run = async (repo: BoardRepo, ...words: readonly string[]) => {
  const sink = captureSink();
  const code = await runCli(['epic', ...words, '--home', HOME], repo.deps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

const refuses = async (repo: BoardRepo, code: number, reason: string, ...words: readonly string[]) => {
  const before = new Map(repo.deps.files);
  const count = repo.commits.length;
  const result = await run(repo, ...words);
  expect(result.code).toBe(code);
  expect(result.err).toContain(reason);
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toHaveLength(count);
  return result;
};

const ownerText = '[From Test Owner, typed by demo at the owner\'s explicit instruction, 2030-01-01] Work';
const token = `ghp_${'a'.repeat(36)}`;

describe('epic records', () => {
  it('adds, updates, lists and removes an epic with one commit per change', async () => {
    const repo = await boardNode();
    const before = repo.textOf(files.board);
    const added = await run(repo, 'add', '--title', 'Launch', '--project', 'web', '--priority', 'P1', '--json');
    expect(added.code).toBe(0);
    expect(JSON.parse(added.out)).toMatchObject({ schema: 'factory.epic/v1', action: 'add', epic: { id: 'E-1', title: 'Launch', project: 'web', priority: 'P1' } });
    expect((await run(repo, 'update', 'E-1', '--title', 'Release', '--priority', 'P0')).code).toBe(0);
    const listed = await run(repo, 'list', '--json');
    expect(JSON.parse(listed.out)).toMatchObject({ epics: [{ id: 'E-1', title: 'Release', project: 'web', priority: 'P0' }] });
    expect((await run(repo, 'update', 'E-1', '--title', 'Release')).out).toContain('no change');
    const removed = await run(repo, 'remove', 'E-1');
    expect(removed.code).toBe(0);
    expect(removed.out).toContain('--epic takes free text again');
    expect(repo.textOf(files.board)).toBe(before);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[files.board], [files.board], [files.board]]);
  });

  it('puts project before priority when an update adds a project', async () => {
    const repo = await boardNode({ board: withEpics([{ id: 'E-1', title: 'Launch', priority: 'P1' }]) });
    const updated = await run(repo, 'update', 'E-1', '--project', 'web', '--json');
    expect(updated.code).toBe(0);
    expect(repo.textOf(files.board)).toContain('"id": "E-1",\n      "title": "Launch",\n      "project": "web",\n      "priority": "P1"');
    expect(updated.out).toContain('"id": "E-1",\n    "title": "Launch",\n    "project": "web",\n    "priority": "P1"');
  });

  it('allocates above the highest epic record and exact epic-shaped item text', async () => {
    const repo = await boardNode({ board: withEpics([epic('E-2')], [itemRecord('B-1', { epic: 'E-9' }), itemRecord('B-2', { epic: 'E-099' })]) });
    expect((await run(repo, 'add', '--title', 'New')).out).toContain('E-10');
  });

  it('starts above an old epic-shaped label when there are no records', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { epic: 'E-5' })]) });
    expect((await run(repo, 'add', '--title', 'New')).out).toContain('E-6');
  });

  it.each([
    [withEpics([epic('E-999999')]), 'epic E-999999'],
    [boardText([itemRecord('B-1', { epic: 'E-999999' })]), 'item B-1'],
  ])('names the holder when no number is left', async (board, holder) => {
    await refuses(await boardNode({ board }), 1, holder, 'add', '--title', 'Launch');
  });

  it('refuses a 101st epic', async () => {
    const repo = await boardNode({ board: withEpics(Array.from({ length: 100 }, (_, index) => epic(`E-${index + 1}`))) });
    await refuses(repo, 2, 'at most 100 epics', 'add', '--title', 'Launch');
  });

  it('refuses removal of an epic that a closed item names', async () => {
    const repo = await boardNode({ board: withEpics([epic('E-1')], [itemRecord('B-1', { epic: 'E-1', status: 'done' })]) });
    await refuses(repo, 1, 'item B-1 names the epic E-1', 'remove', 'E-1');
  });

  it('names the known ids when an update or removal names no record', async () => {
    const repo = await boardNode({ board: withEpics([epic('E-2'), epic('E-4')]) });
    await refuses(repo, 2, 'the epics are: E-2, E-4', 'update', 'E-1', '--title', 'Launch');
    await refuses(repo, 2, 'the epics are: E-2, E-4', 'remove', 'E-1');
  });

  it('refuses an unknown project or priority and an invalid title', async () => {
    const repo = await boardNode();
    await refuses(repo, 2, 'is not in the config', 'add', '--title', 'Launch', '--project', 'absent');
    await refuses(repo, 2, 'P0, P1, P2', 'add', '--title', 'Launch', '--priority', 'P3');
    await refuses(repo, 2, 'longer than 100 characters', 'add', '--title', 'x'.repeat(101));
  });

  it('moves open and closed items with the exact label in one commit', async () => {
    const board = boardText([
      itemRecord('B-1', { epic: 'Launch', issues: 'old text' }),
      itemRecord('B-2', { epic: 'Launch', status: 'done', result: [] }),
      itemRecord('B-3', { epic: 'launch' }),
      itemRecord('B-4', { epic: 'Launch ' }),
    ]);
    const repo = await boardNode({ board });
    const added = await run(repo, 'add', '--from-label', 'Launch', '--json');
    expect(added.code).toBe(0);
    expect(JSON.parse(added.out)).toMatchObject({ epic: { id: 'E-1', title: 'Launch' }, moved: 2 });
    expect(JSON.parse(repo.textOf(files.board) ?? '')).toMatchObject({ items: [
      { id: 'B-1', epic: 'E-1', issues: 'old text' }, { id: 'B-2', epic: 'E-1', result: [] },
      { id: 'B-3', epic: 'launch' }, { id: 'B-4', epic: 'Launch ' },
    ] });
    const before = board.slice(board.indexOf('    {\n      "id": "B-3"'));
    expect(repo.textOf(files.board)).toContain(before.slice(0, before.lastIndexOf('\n}')));
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[files.board]]);
    await refuses(repo, 2, 'no item has that exact epic label', 'add', '--from-label', 'Launch');
  });

  it('needs a separate title when the old label exceeds 100 characters', async () => {
    const label = 'Long label '.repeat(10);
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { epic: label })]) });
    await refuses(repo, 2, 'use --title', 'add', '--from-label', label);
    const added = await run(repo, 'add', '--from-label', label, '--title', 'Long label', '--json');
    expect(added.code).toBe(0);
    expect(JSON.parse(added.out)).toMatchObject({ epic: { title: 'Long label' }, moved: 1 });
  });

  it('matches a legacy label without an echo or a check unless it becomes the title', async () => {
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { epic: token }), itemRecord('B-2', { epic: 'Launch' })]) });
    const stopped = await refuses(repo, 4, 'the epic title looks like a token', 'add', '--from-label', token);
    expect(stopped.err).not.toContain(token);
    const added = await run(repo, 'add', '--from-label', token, '--title', 'Launch', '--json');
    expect(added.code).toBe(0);
    expect(added.out).not.toContain(token);
    expect(JSON.parse(added.out)).toMatchObject({ epic: { id: 'E-1', title: 'Launch' }, moved: 1 });
    expect(JSON.parse(repo.textOf(files.board) ?? '')).toMatchObject({ items: [{ id: 'B-1', epic: 'E-1' }, { id: 'B-2', epic: 'Launch' }] });
    const absent = await refuses(repo, 2, 'no item has that exact epic label', 'add', '--from-label', token, '--title', 'Launch');
    expect(absent.err).not.toContain(token);
  });

  it('uses a visible title to move only the exact label with a hidden character', async () => {
    const label = 'Launch\u200b';
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { epic: label }), itemRecord('B-2', { epic: 'Launch' })]) });
    const added = await run(repo, 'add', '--from-label', label, '--title', 'Launch', '--json');
    expect(added.code).toBe(0);
    expect(JSON.parse(added.out)).toMatchObject({ epic: { id: 'E-1', title: 'Launch' }, moved: 1 });
    expect(JSON.parse(repo.textOf(files.board) ?? '')).toMatchObject({ items: [{ id: 'B-1', epic: 'E-1' }, { id: 'B-2', epic: 'Launch' }] });
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[files.board]]);
  });

  it('requires a title for a label with a hidden character', async () => {
    const label = 'Launch\u200b';
    const repo = await boardNode({ board: boardText([itemRecord('B-1', { epic: label })]) });
    await refuses(repo, 2, 'the label holds a character that the screen does not show; use --title TEXT', 'add', '--from-label', label);
  });

  it('refuses to read a board with 101 epic records', async () => {
    const repo = await boardNode({ board: withEpics(Array.from({ length: 101 }, (_, index) => epic(`E-${index + 1}`))) });
    await refuses(repo, 1, 'the board has more than 100 epics', 'list');
  });

  it('leaves only the original board keys after the last epic is cleared and removed', async () => {
    const board = JSON.stringify({ merge: [], items: [itemRecord('B-1', { epic: 'E-1' })], tracks: [], epics: [epic('E-1')] });
    const repo = await boardNode({ board });
    const args = ['item', 'update', 'B-1', '--clear', 'epic', '--home', HOME];
    expect(await runCli(args, repo.deps, captureSink())).toBe(0);
    expect((await run(repo, 'remove', 'E-1')).code).toBe(0);
    expect(JSON.parse(repo.textOf(files.board) ?? '')).toEqual({ merge: [], items: [itemRecord('B-1')], tracks: [] });
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[files.board], [files.board]]);
  });

  it('counts only items with epic text and no matching record', async () => {
    const repo = await boardNode({ board: withEpics([epic('E-1')], [
      itemRecord('B-1', { epic: 'Legacy' }), itemRecord('B-2', { epic: 'E-1' }), itemRecord('B-3'),
    ]) });
    expect((await run(repo, 'list')).out).toContain('1 item(s) name no epic record');
    expect(JSON.parse((await run(repo, 'list', '--json')).out)).toMatchObject({ unmatchedItems: 1 });
    expect(repo.commits).toEqual([]);
  });

  it.each([
    [[epic('E-1'), epic('E-1')], 'the epic id E-1 is used twice'],
    [[{ id: 'E-1', title: 1 }], 'has a bad title'],
    [[{ id: 'E-1', title: `${'x'.repeat(100)} ` }], 'has a bad title'],
    [[{ id: 'E-1', title: 'Launch\u200b' }], 'has a bad title'],
    [[{ id: 'E-01', title: 'Launch' }], 'has a bad id'],
    [[{ ...epic('E-1'), other: 'extra' }], 'has an unknown key'],
    [[{ ...epic('E-1'), priority: 'P3' }], 'has a bad priority'],
    [[{ ...epic('E-1'), project: null }], 'has a bad project'],
    ['E-1', '"epics" is not a list'],
  ])('stops a read on invalid epic records', async (epics, reason) => {
    await refuses(await boardNode({ board: withEpics(epics) }), 1, reason, 'list');
  });

  it.each(['add', 'update'])('checks the title of an epic %s before it writes', async (action) => {
    const repo = await boardNode({ board: withEpics([epic('E-1')]) });
    const words = action === 'add' ? [action] : [action, 'E-1'];
    await refuses(repo, 2, 'screen does not show', ...words, '--title', 'Launch\u200b');
    await refuses(repo, 2, 'owner prefix', ...words, '--title', ownerText);
    const refused = await refuses(repo, 4, 'looks like a token', ...words, '--title', token);
    expect(refused.err).not.toContain(token);
  });
});
