import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runItem, type ItemOptions } from '../../src/commands/item.js';
import { runQueue, type QueueOptions } from '../../src/commands/queue.js';
import type { BoardConfig } from '../../src/config/schema.js';
import { boardKeys, boardTextLimits, commands, commandText, files as fileNames, maxTrackLines, queueCommands, queueLimits } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import type { BoardRepo } from '../helpers/board-repo.js';
import { withFsWatch } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { HOME } from '../helpers/guard-fixture.js';
import { sampleBoard, sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';

const BASE: QueueOptions = { home: HOME, words: [], items: [], note: undefined, releaseGroup: undefined, fields: [], position: undefined };

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message}`);
  return result.value;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

const run = (repo: BoardRepo, overrides: Partial<QueueOptions>): Promise<CliResult<CommandOutput>> =>
  runQueue(repo.deps, { ...BASE, ...overrides }, recipes);

const linesOf = (output: CliResult<CommandOutput>): string[] => plainText(valueOf(output)).trimEnd().split('\n');

const ITEMS = [itemRecord('B-1'), itemRecord('B-2'), itemRecord('B-3', { status: 'done' })];

const row = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, items: [], ...extra });

/** A node whose board holds the three items B-1 to B-3 and the given queue rows. */
const nodeWith = (rows: readonly Record<string, unknown>[], config?: ReturnType<typeof sampleConfigWithBoard>): Promise<BoardRepo> =>
  boardNode({ board: boardText(ITEMS, [], rows), ...(config === undefined ? {} : { config }) });

const rowsOf = (repo: BoardRepo): Record<string, unknown>[] => (JSON.parse(repo.textOf(fileNames.board) ?? '') as { merge: Record<string, unknown>[] }).merge;

const ROWS = [
  row('Board connector', { items: ['B-1'], release: true, note: 'Merge after the review', unknownKey: { nested: [1, 2] } }),
  row('Docs', { note: 'Café notes' }),
];

const configWith = (board: BoardConfig): ReturnType<typeof sampleConfigWithBoard> => sampleConfigWithBoard(board);

describe('queue remove', () => {
  it('removes only the row with the exact name and commits once', async () => {
    const rows = [row('docs'), row('Docs ', { note: 'Keep this note' }), row('Docs')];
    const repo = await nodeWith(rows);
    const removed = valueOf(await run(repo, { words: ['remove', 'Docs'] }));
    expect(removed.json).toMatchObject({ schema: 'factory.queue/v1', action: 'remove', row: { name: 'Docs' } });
    expect(rowsOf(repo)).toEqual(rows.slice(0, 2));
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it('refuses an unknown or ambiguous name without a change', async () => {
    const repo = await nodeWith([row('Docs'), row('Docs'), row('Other')]);
    const before = new Map(repo.deps.files);
    const unknown = errorOf(await run(repo, { words: ['remove', 'docs'] }));
    expect(exitCodeOf[unknown.kind]).toBe(2);
    expect(unknown.message).toContain('no row with that exact name');
    const ambiguous = errorOf(await run(repo, { words: ['remove', 'Docs'] }));
    expect(exitCodeOf[ambiguous.kind]).toBe(2);
    expect(ambiguous.message).toContain('two rows with that exact name');
    expect(repo.deps.files).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('queue set', () => {
  it('adds a row at the end with its name, items and note, prints one line, and makes one commit that holds only the board file', async () => {
    const repo = await nodeWith(ROWS);
    expect(linesOf(await run(repo, { words: ['set', 'Release'], items: ['B-2', 'B-1'], note: 'Last one' }))).toEqual(['Added row 3 to the queue: Release']);
    expect(rowsOf(repo)[2]).toEqual({ name: 'Release', items: ['B-2', 'B-1'], note: 'Last one' });
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it('adds the first row to an empty queue, with no items', async () => {
    const repo = await nodeWith([]);
    expect(linesOf(await run(repo, { words: ['set', 'First'] }))).toEqual(['Added row 1 to the queue: First']);
    expect(rowsOf(repo)).toEqual([{ name: 'First', items: [] }]);
  });

  it('keeps the release flag and every other key of a row through queue set', async () => {
    const repo = await nodeWith(ROWS);
    expect(linesOf(await run(repo, { words: ['set', 'Board connector'], note: 'New note', items: ['B-1', 'B-2'] }))).toEqual([
      'Saved row 1 of the queue: Board connector',
    ]);
    expect(rowsOf(repo)[0]).toEqual({ ...ROWS[0], note: 'New note', items: ['B-1', 'B-2'] });
    expect(rowsOf(repo)[0]?.['release']).toBe(true);
    expect(rowsOf(repo)[1]).toEqual(ROWS[1]);
  });

  it('stores the release group of a row, keeps every other key of the row, and makes one commit that holds only the board file', async () => {
    const repo = await nodeWith(ROWS);
    expect(linesOf(await run(repo, { words: ['set', 'Board connector'], releaseGroup: 'Release 2' }))).toEqual(['Saved row 1 of the queue: Board connector']);
    expect(rowsOf(repo)[0]).toEqual({ ...ROWS[0], [boardKeys.releaseGroup]: 'Release 2' });
    expect(rowsOf(repo)[1]).toEqual(ROWS[1]);
    expect(repo.commits.map((commit) => commit.staged)).toEqual([[fileNames.board]]);
  });

  it('adds a new row with a release group, and makes no commit for a set of the group that the row holds already', async () => {
    const repo = await nodeWith([]);
    expect(linesOf(await run(repo, { words: ['set', 'First'], releaseGroup: 'Release 1' }))).toEqual(['Added row 1 to the queue: First']);
    expect(rowsOf(repo)).toEqual([{ name: 'First', items: [], [boardKeys.releaseGroup]: 'Release 1' }]);
    expect(linesOf(await run(repo, { words: ['set', 'First'], releaseGroup: 'Release 1' }))).toEqual(['Row 1 of the queue: First (no change)']);
    expect(repo.commits).toHaveLength(1);
  });

  it('keeps the release flag of a row through an item update', async () => {
    const repo = await nodeWith(ROWS);
    const options: ItemOptions = {
      home: HOME,
      words: ['update', 'B-1'],
      title: 'A new title',
      text: undefined,
      track: undefined,
      epic: undefined,
      fields: [],
      state: undefined,
      stage: undefined,
      all: false,
      follow: false,
      ref: undefined,
      project: undefined,
      json: false,
    };
    valueOf(await runItem(repo.deps, options, recipes));
    expect(rowsOf(repo)).toEqual(ROWS);
    expect(repo.commits).toHaveLength(1);
  });

  it('sets the release flag of a row with the field flag, and a later set of the note keeps it', async () => {
    const repo = await nodeWith([row('Docs')]);
    valueOf(await run(repo, { words: ['set', 'Docs'], fields: ['release=true'] }));
    expect(rowsOf(repo)[0]).toEqual({ name: 'Docs', items: [], release: true });
    valueOf(await run(repo, { words: ['set', 'Docs'], note: 'Later' }));
    expect(rowsOf(repo)[0]).toEqual({ name: 'Docs', items: [], release: true, note: 'Later' });
    valueOf(await run(repo, { words: ['set', 'Docs'], fields: ['release=false'] }));
    expect(rowsOf(repo)[0]?.['release']).toBe(false);
  });

  it('changes nothing and makes no commit for a set that holds the values of the row already', async () => {
    const repo = await nodeWith(ROWS);
    const before = repo.textOf(fileNames.board);
    expect(linesOf(await run(repo, { words: ['set', 'Board connector'], note: 'Merge after the review', items: ['B-1'], fields: ['release=true'] }))).toEqual([
      'Row 1 of the queue: Board connector (no change)',
    ]);
    expect(repo.textOf(fileNames.board)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it('prints the JSON document of a set', async () => {
    const repo = await nodeWith(ROWS);
    expect(valueOf(await run(repo, { words: ['set', 'Docs'], items: ['B-3'] })).json).toEqual({
      schema: 'factory.queue/v1',
      action: 'set',
      row: { name: 'Docs', position: 2, items: ['B-3'], releaseGroup: null, created: false, changed: true },
    });
  });

  it('gives the release group of the row in the JSON document of a set, as text or as null', async () => {
    const repo = await nodeWith(ROWS);
    const grouped = valueOf(await run(repo, { words: ['set', 'Docs'], releaseGroup: 'Release 2' })).json;
    expect(grouped['row']).toEqual({ name: 'Docs', position: 2, items: [], releaseGroup: 'Release 2', created: false, changed: true });
    const kept = valueOf(await run(repo, { words: ['set', 'Docs'], note: 'Later' })).json;
    expect((kept['row'] as Record<string, unknown>)['releaseGroup']).toBe('Release 2');
  });

  it('keeps the old form of the file: 2-space indent, non-ASCII escaped, and a line break at the end', async () => {
    const repo = await nodeWith(ROWS);
    valueOf(await run(repo, { words: ['set', 'Café 日本語'] }));
    const text = repo.textOf(fileNames.board) ?? '';
    expect(text).toContain('"name": "Caf\\u00e9 \\u65e5\\u672c\\u8a9e"');
    expect(text.endsWith('}\n')).toBe(true);
  });
});

describe('queue set: a field of the kind text', () => {
  const setup = sampleBoard();
  const config = configWith({ ...setup, fields: [...(setup.fields ?? []), { name: 'reason', target: 'row', kind: 'text', required: false }] });

  it('stores the text and shows it in the JSON of the queue', async () => {
    const repo = await nodeWith(ROWS, config);
    valueOf(await run(repo, { words: ['set', 'Docs'], fields: ['reason=Wait for the demo'] }));
    expect(rowsOf(repo)[1]).toEqual({ ...ROWS[1], reason: 'Wait for the demo' });
  });

  it.each([
    ['x '.repeat(101), 2, 'is longer than 200 characters'], ['two\nlines', 2, 'is not one line'], [FAKE_GITHUB_TOKEN, 4, 'looks like a token'],
  ] as const)('refuses the text %j and changes no file', async (text, exit, reason) => {
    const repo = await nodeWith(ROWS, config);
    const before = new Map(repo.deps.files);
    const error = errorOf(await run(repo, { words: ['set', 'Docs'], fields: [`reason=${text}`] }));
    expect(exitCodeOf[error.kind]).toBe(exit);
    expect(error.message).toContain(`the text of the field reason ${reason}`);
    expect(repo.deps.files).toEqual(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('queue set: the position of a row', () => {
  it('moves a row to the place that the position flag names, and keeps the other rows in order', async () => {
    const repo = await nodeWith([row('One'), row('Two'), row('Three')]);
    expect(linesOf(await run(repo, { words: ['set', 'Three'], position: '1' }))).toEqual(['Saved row 1 of the queue: Three']);
    expect(rowsOf(repo).map((entry) => entry['name'])).toEqual(['Three', 'One', 'Two']);
  });

  it('puts a new row at the place that the position flag names', async () => {
    const repo = await nodeWith([row('One'), row('Two')]);
    expect(linesOf(await run(repo, { words: ['set', 'New'], position: '2' }))).toEqual(['Added row 2 to the queue: New']);
    expect(rowsOf(repo).map((entry) => entry['name'])).toEqual(['One', 'New', 'Two']);
  });

  it('makes no commit for a row that is at its place already', async () => {
    const repo = await nodeWith([row('One'), row('Two')]);
    expect(linesOf(await run(repo, { words: ['set', 'Two'], position: '2' }))).toEqual(['Row 2 of the queue: Two (no change)']);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    ['a place after the end for an old row', 'One', '3'],
    ['a place two after the end for a new row', 'New', '4'],
  ])('refuses %s with exit 2 and the range, and writes nothing', async (_name, name, position) => {
    const repo = await nodeWith([row('One'), row('Two')]);
    const before = repo.textOf(fileNames.board);
    const error = errorOf(await run(repo, { words: ['set', name], position }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('1 to');
    expect(repo.textOf(fileNames.board)).toBe(before);
    expect(repo.commits).toEqual([]);
  });
});

describe('queue set: the rules of the input', () => {
  const REFUSED: readonly (readonly [string, Partial<QueueOptions>, string])[] = [
    ['an item that the board does not hold', { items: ['B-9'] }, 'B-9'],
    ['an item id of a bad form', { items: ['x-1'] }, 'item id'],
    ['an item that the line names twice', { items: ['B-1', 'B-1'] }, 'twice'],
    ['more items than a row holds', { items: Array.from({ length: queueLimits.maxRowItems + 1 }, (_, at) => `B-${at + 1}`) }, String(queueLimits.maxRowItems)],
    ['a note with a line break', { note: 'Two\nlines' }, 'note'],
    ['a note of more than the most characters', { note: 'x'.repeat(501) }, 'note'],
    ['an empty release group', { releaseGroup: ' ' }, boardKeys.releaseGroup],
    ['a release group with a line break', { releaseGroup: 'Two\nlines' }, boardKeys.releaseGroup],
    ['a release group with a hidden character', { releaseGroup: `Re${String.fromCodePoint(0x200b)}lease` }, boardKeys.releaseGroup],
    ['a release group of more than the most characters', { releaseGroup: 'g'.repeat(boardTextLimits.maxReleaseGroupChars + 1) }, boardKeys.releaseGroup],
    ['a field that the setup does not declare for a row', { fields: ['priority=P1'] }, 'priority'],
    ['a field that the setup does not name', { fields: ['nope=1'] }, 'nope'],
    ['a value that the flag field does not take', { fields: ['release=maybe'] }, 'release'],
    ['a field that is given twice', { fields: ['release=true', 'release=false'] }, 'twice'],
  ];

  it.each(REFUSED)('refuses %s with exit 2, names the cause, and writes nothing', async (_name, overrides, message) => {
    const repo = await nodeWith(ROWS);
    const before = repo.textOf(fileNames.board);
    const error = errorOf(await run(repo, { words: ['set', 'Docs'], ...overrides }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(message);
    expect(repo.textOf(fileNames.board)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it.each([
    ['an empty name', ' '],
    ['a name with a line break', 'Two\nlines'],
    ['a name of more than the most characters', 'x'.repeat(101)],
  ])('refuses %s with exit 2 and writes nothing', async (_name, name) => {
    const repo = await nodeWith(ROWS);
    const before = repo.textOf(fileNames.board);
    expect(exitCodeOf[errorOf(await run(repo, { words: ['set', name] })).kind]).toBe(2);
    expect(repo.textOf(fileNames.board)).toBe(before);
  });

  it('accepts a closed item in a row, because the board keeps it', async () => {
    const repo = await nodeWith(ROWS);
    valueOf(await run(repo, { words: ['set', 'Docs'], items: ['B-3'] }));
    expect(rowsOf(repo)[1]?.['items']).toEqual(['B-3']);
  });

  it('refuses a name that two rows hold, with exit 2, and writes nothing', async () => {
    const repo = await nodeWith([row('Same'), row('Same')]);
    const before = repo.textOf(fileNames.board);
    const error = errorOf(await run(repo, { words: ['set', 'Same'], note: 'x' }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('two rows');
    expect(repo.textOf(fileNames.board)).toBe(before);
  });

  it('refuses a new row when the queue holds the most rows already, and still changes an old row', async () => {
    const rows = Array.from({ length: queueLimits.maxRows }, (_, at) => row(`Row ${at + 1}`));
    const repo = await nodeWith(rows);
    const error = errorOf(await run(repo, { words: ['set', 'One more'] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(String(queueLimits.maxRows));
    expect(repo.commits).toEqual([]);
    valueOf(await run(repo, { words: ['set', 'Row 1'], note: 'still works' }));
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses a new row that lacks a field that the setup requires for a row, and still changes an old row', async () => {
    const board = sampleBoard();
    const config = configWith({ ...board, fields: [...(board.fields ?? []), { name: 'gate', target: 'row', kind: 'flag', required: true }] });
    const repo = await nodeWith([row('Old')], config);
    const error = errorOf(await run(repo, { words: ['set', 'Fresh'] }));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('gate');
    expect(repo.commits).toEqual([]);
    valueOf(await run(repo, { words: ['set', 'Old'], note: 'fine' }));
    valueOf(await run(repo, { words: ['set', 'Fresh'], fields: ['gate=false'] }));
    expect(repo.commits).toHaveLength(2);
  });
});

describe('the words and the flags of queue', () => {
  const BAD: readonly (readonly [string, Partial<QueueOptions>, string])[] = [
    ['no subcommand', { words: [] }, 'needs a subcommand'],
    ['an unknown subcommand', { words: ['rotate', 'Docs'] }, 'unknown subcommand'],
    ['remove with no name', { words: ['remove'] }, 'one argument'],
    ['remove with a set flag', { words: ['remove', 'Docs'], position: '1' }, '--position is not for'],
    ['set with no name', { words: ['set'] }, 'one argument'],
    ['set with two names', { words: ['set', 'One', 'Two'] }, 'one argument'],
    ['set with a position that is not a number', { words: ['set', 'Docs'], position: 'x' }, '--position'],
    ['set with the position zero', { words: ['set', 'Docs'], position: '0' }, '--position'],
    ['set with a field word that has no value', { words: ['set', 'Docs'], fields: ['release'] }, 'NAME=VALUE'],
    ['show with an argument', { words: ['show', 'Docs'] }, 'takes no argument'],
    ['show with the item flag', { words: ['show'], items: ['B-1'] }, '--item is not for'],
    ['show with the note flag', { words: ['show'], note: 'x' }, '--note is not for'],
    ['show with the release group flag', { words: ['show'], releaseGroup: 'Release 2' }, '--release-group is not for'],
    ['show with the field flag', { words: ['show'], fields: ['release=true'] }, '--field is not for'],
    ['show with the position flag', { words: ['show'], position: '1' }, '--position is not for'],
  ];

  it.each(BAD)('%s exits 2 and touches no file', async (_name, overrides, message) => {
    const repo = await nodeWith(ROWS);
    const touched: string[] = [];
    const error = errorOf(await runQueue(withFsWatch(repo.deps, (method, path) => touched.push(`${method} ${path}`)), { ...BASE, ...overrides }, recipes));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain(message);
    expect(error.hint).toContain(commandText(commands.queue));
    expect(touched).toEqual([]);
  });

  it('lists the available subcommands for an unknown subcommand', async () => {
    const repo = await nodeWith(ROWS);
    expect(errorOf(await run(repo, { words: ['rotate'] })).message).toContain(Object.values(queueCommands).join(', '));
  });
});

describe('queue show', () => {
  it('shows the rows with their places, names, items, owner fields and notes, and makes no commit', async () => {
    const repo = await nodeWith(ROWS);
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(lines[0]).toBe('2 rows in the queue.');
    expect(lines.slice(1).map((line) => line.split(/ {2,}/))).toEqual([
      ['NO', 'NAME', 'ITEMS', 'RELEASE', 'NOTE'],
      ['1', 'Board connector', 'B-1', 'true', 'Merge after the review'],
      ['2', 'Docs', '-', '-', 'Café notes'],
    ]);
    expect(repo.commits).toEqual([]);
  });

  it('says that the queue is empty for a board with no row', async () => {
    const repo = await nodeWith([]);
    expect(linesOf(await run(repo, { words: ['show'] }))).toEqual(['0 rows in the queue.']);
  });

  it('prints a name with a bidi mark and a line break as one clean line', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const repo = await nodeWith([row(`Doc${bidi}\ns`, { note: `A${bidi}\tnote` })]);
    const text = plainText(valueOf(await run(repo, { words: ['show'] })));
    expect(text).not.toContain(bidi);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('Doc s');
    expect(lines[2]).toContain('A note');
  });

  it('shows a row with no name, no note and a bad item list as a dash', async () => {
    const repo = await nodeWith([{ items: 'B-1' }]);
    expect(linesOf(await run(repo, { words: ['show'] })).slice(2).map((line) => line.split(/ {2,}/))).toEqual([['1', '-', '-', '-', '-']]);
  });

  it('prints at most 20 lines for a long queue, and a last line that says how many rows are not shown', async () => {
    const repo = await nodeWith(Array.from({ length: 25 }, (_, at) => row(`Row ${at + 1}`)));
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe('25 rows in the queue.');
    expect(lines[19]).toBe('8 more rows.');
  });

  it('prints the JSON document with each row as it is stored', async () => {
    const repo = await nodeWith(ROWS);
    const json = valueOf(await run(repo, { words: ['show'] })).json;
    expect(json['schema']).toBe('factory.queue-show/v1');
    expect(json['rows']).toEqual([
      { position: 1, name: 'Board connector', items: ['B-1'], note: 'Merge after the review', releaseGroup: null, fields: { release: true } },
      { position: 2, name: 'Docs', items: [], note: 'Café notes', releaseGroup: null, fields: {} },
    ]);
  });
});

/** A row that belongs to a release group. */
const grouped = (name: string, group: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  row(name, { [boardKeys.releaseGroup]: group, ...extra });

/** The rows `Row from` to `Row to`, all in one group. */
const groupRows = (group: string, from: number, to: number): Record<string, unknown>[] =>
  Array.from({ length: to - from + 1 }, (_, at) => grouped(`Row ${from + at}`, group));

const HEADING = /^(group: |no group$)/;

const headingsOf = (lines: readonly string[]): string[] => lines.filter((line) => HEADING.test(line));

const MORE_LINE = /^\d+ more rows?\.$/;

/** The cells of the rows of the table: the summary, the heading of the table, the heading lines of the groups and the more line are left out. */
const rowCellsOf = (lines: readonly string[]): string[][] =>
  lines
    .slice(2)
    .filter((line) => !HEADING.test(line) && !MORE_LINE.test(line))
    .map((line) => line.split(/ {2,}/));

describe('queue show: the rows under the heading of their release group', () => {
  it('shows one heading for each group in the order that the groups first appear, the rows with no group last under their own heading, and the stored place of each row', async () => {
    const repo = await nodeWith([
      grouped('One', 'Beta'),
      grouped('Two', 'Alpha'),
      row('Three'),
      grouped('Four', 'Beta'),
      grouped('Five', 'Gamma'),
      grouped('Six', 'Alpha'),
    ]);
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(lines[0]).toBe('6 rows in the queue.');
    expect(lines[1]?.split(/ {2,}/)).toEqual(['NO', 'NAME', 'ITEMS', 'RELEASE', 'NOTE']);
    expect(lines.slice(2).map((line) => (HEADING.test(line) ? line : (line.split(/ {2,}/).slice(0, 2).join('|'))))).toEqual([
      'group: Beta',
      '1|One',
      '4|Four',
      'group: Alpha',
      '2|Two',
      '6|Six',
      'group: Gamma',
      '5|Five',
      'no group',
      '3|Three',
    ]);
    expect(repo.commits).toEqual([]);
  });

  it('shows no heading for the rows with no group when every row has a group', async () => {
    const repo = await nodeWith([grouped('One', 'Beta'), grouped('Two', 'Alpha')]);
    expect(headingsOf(linesOf(await run(repo, { words: ['show'] })))).toEqual(['group: Beta', 'group: Alpha']);
  });

  it('prints the same lines as before for rows with no group, and reads a group that is not text as no group', async () => {
    const plain = await nodeWith([row('One'), row('Two')]);
    const odd = await nodeWith([grouped('One', 7), grouped('Two', null)]);
    const before = linesOf(await run(plain, { words: ['show'] }));
    expect(before).toEqual(['2 rows in the queue.', 'NO  NAME  ITEMS  RELEASE  NOTE', '1   One   -      -        -', '2   Two   -      -        -']);
    expect(linesOf(await run(odd, { words: ['show'] }))).toEqual(before);
  });

  it('prints a group as one clean line', async () => {
    const bidi = String.fromCodePoint(0x202e);
    const repo = await nodeWith([grouped('One', `Re${bidi}\nlease`)]);
    const text = plainText(valueOf(await run(repo, { words: ['show'] })));
    expect(text).not.toContain(bidi);
    expect(headingsOf(text.trimEnd().split('\n'))).toEqual(['group: Re lease']);
  });

  it('puts the rows of two stored groups that differ only by a hidden character under one heading', async () => {
    const hidden = String.fromCodePoint(0x200b);
    const repo = await nodeWith([grouped('One', 'Beta'), grouped('Two', 'Alpha'), grouped('Three', `Be${hidden}ta`)]);
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(headingsOf(lines)).toEqual(['group: Beta', 'group: Alpha']);
    expect(lines.slice(2).map((line) => (HEADING.test(line) ? line : line.split(/ {2,}/).slice(0, 2).join('|')))).toEqual([
      'group: Beta',
      '1|One',
      '3|Three',
      'group: Alpha',
      '2|Two',
    ]);
  });

  it('holds 30 rows in 5 groups to 20 lines, counts the headings in the lines of the table, and says how many rows are not shown', async () => {
    const names = ['Delta', 'Alpha', 'Echo', 'Bravo', 'Charlie'];
    const repo = await nodeWith(Array.from({ length: 30 }, (_, at) => grouped(`Row ${at + 1}`, names[at % names.length])));
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe('30 rows in the queue.');
    expect(headingsOf(lines)).toEqual(['group: Delta', 'group: Alpha', 'group: Echo']);
    expect(rowCellsOf(lines).map((cells) => cells[0])).toEqual(['1', '6', '11', '16', '21', '26', '2', '7', '12', '17', '22', '27', '3', '8']);
    expect(lines[19]).toBe('16 more rows.');
  });

  it('shows a heading when the heading and the first row of its group both fit in the lines of the table', async () => {
    const repo = await nodeWith([...groupRows('Alpha', 1, maxTrackLines - 3), ...groupRows('Beta', 20, 24)]);
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(headingsOf(lines)).toEqual(['group: Alpha', 'group: Beta']);
    expect(lines).toHaveLength(20);
    expect(lines[19]).toBe('4 more rows.');
  });

  it('shows no heading in the last line of the table, because its first row would not fit, and no heading with no row under it', async () => {
    const repo = await nodeWith([...groupRows('Alpha', 1, maxTrackLines - 2), ...groupRows('Beta', 20, 24)]);
    const lines = linesOf(await run(repo, { words: ['show'] }));
    expect(headingsOf(lines)).toEqual(['group: Alpha']);
    expect(rowCellsOf(lines)).toHaveLength(maxTrackLines - 2);
    expect(lines).toHaveLength(19);
    expect(lines[18]).toBe('5 more rows.');
  });

  it('keeps the rows of the JSON document flat, in the order of their places, with no cap, and gives the group of each row as text or as null', async () => {
    const repo = await nodeWith([...groupRows('Beta', 1, 20), row('Plain'), grouped('Alpha row', 'Alpha'), grouped('Odd', 7)]);
    const rows = valueOf(await run(repo, { words: ['show'] })).json['rows'] as { position: number; releaseGroup: string | null }[];
    expect(rows.map((entry) => entry.position)).toEqual(Array.from({ length: 23 }, (_, at) => at + 1));
    expect(rows.map((entry) => entry.releaseGroup)).toEqual([...Array<string>(20).fill('Beta'), null, 'Alpha', null]);
  });
});

describe('queue: an old queue key and a hosted tracker kind', () => {
  it('exits 1 with the remedy to upgrade for a board that has the old queue key, and writes nothing', async () => {
    const repo = await boardNode({ board: `${JSON.stringify({ queue: [], items: [] }, null, 2)}\n` });
    const before = repo.textOf(fileNames.board);
    for (const overrides of [{ words: ['set', 'Docs'] }, { words: ['show'] }]) {
      const error = errorOf(await run(repo, overrides));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.hint).toContain(commandText(commands.upgrade));
    }
    expect(repo.textOf(fileNames.board)).toBe(before);
    expect(repo.commits).toEqual([]);
  });

  it('refuses queue set with exit 4 and writes nothing, and queue show still works', async () => {
    const base = sampleConfigWithBoard();
    const config = { ...base, core: { ...base.core, tracker: { kind: 'jira' as const, items: 'ACME', decisions: 'ACME-DEC', watch_interval: '5m' } } };
    const repo = await boardNode({ config, board: boardText(ITEMS, [], ROWS) });
    const before = repo.textOf(fileNames.board);
    const error = errorOf(await run(repo, { words: ['set', 'Docs'], note: 'x' }));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('FAC-M3 (provider plugin)');
    expect(repo.textOf(fileNames.board)).toBe(before);
    expect(repo.commits).toEqual([]);
    expect(linesOf(await run(repo, { words: ['show'] }))[0]).toBe('2 rows in the queue.');
  });
});
