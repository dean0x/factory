import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { localBoardOf } from '../../src/commands/board-open.js';
import { commands, relayWords } from '../../src/names.js';
import { installGuard } from '../../src/state/guard.js';
import { boardNode, type BoardNodeOptions } from '../helpers/board-node.js';
import { LOG_PATH } from '../helpers/board-repo.js';
import { captureSink } from '../helpers/sink.js';
import { HOME, HOOK, STATE, make } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';

type Row = Readonly<Record<string, unknown>>;
const ID = 'D-1';
const AT = '2030-01-02T03:04:05.678Z';
const REQUEST = {
  id: ID, title: 'Pick a plan', question: 'Which plan?', kind: 'decision',
  options: [{ key: 'a', text: 'Use "Plan A" from docs\\plan', rec: true }, { key: 'b', text: 'Plan B', why: 'It is small.' }],
};
const canonicalOf = (request: Row): string => JSON.stringify({ request, tag: 'factory.decision-request', version: 1 });
const CLOSED = { item: `${ID}: Pick a plan`, date: '2030-01-02', decision: 'closed' };
const ANSWERED = { ...CLOSED, decision: 'a', at: AT, given_by: 'Ada', request: canonicalOf(REQUEST), note: 'It is safe.' };
const LINK = { point: 'merge', board_item: 'B-1', ref: '42', head: 'a'.repeat(40) };
const LINK_FIELDS = [
  { label: 'link point', text: LINK.point },
  { label: 'link item', text: LINK.board_item },
  { label: 'link reference', text: LINK.ref },
  { label: 'link head', text: LINK.head },
];

const nodeOf = (items: readonly Row[] = [], rows: readonly Row[] = [], options: BoardNodeOptions = {}) =>
  boardNode({ waiting: JSON.stringify({ intro: '', groups: [], items }), decisionLog: JSON.stringify({ rows }), ...options });
type Node = Awaited<ReturnType<typeof nodeOf>>;

const run = async (repo: Node, words: readonly string[] = [ID]) => {
  const sink = captureSink();
  const code = await runCli(['decide', 'read', ...words, '--home', HOME], repo.deps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};
const docOf = async (repo: Node): Promise<Row> => JSON.parse((await run(repo, [ID, '--json'])).out) as Row;

describe('decide read', () => {
  it('shows a closed request with its question, options, answer, name, time and note', async () => {
    const repo = await nodeOf([], [ANSWERED]);
    const result = await run(repo);
    expect(result.code, result.err).toBe(0);
    expect(result.out.split('\n')).toEqual([
      expect.stringContaining('D-1 is closed.'),
      'Title: Pick a plan',
      'Kind: decision',
      'Question: Which plan?',
      'Option: a: Use "Plan A" from docs\\plan (recommended)',
      'Option: b: Plan B',
      '> Answer: a: Use "Plan A" from docs\\plan (recommended)',
      'Given by: Ada',
      `Date: ${AT}`,
      'Note: It is safe.',
      '',
    ]);
    expect(await docOf(repo)).toEqual({
      schema: 'factory.decide-read/v1', id: ID, state: 'closed', title: 'Pick a plan', request_kind: 'decision', question: 'Which plan?',
      options: REQUEST.options, option: 'a', option_text: 'Use "Plan A" from docs\\plan', decision: 'a', given_by: 'Ada', date: '2030-01-02',
      at: AT, note: 'It is safe.', point: null, board_item: null, ref: null, head: null,
    });
  });

  it('says that no one stated who answered', async () => {
    const repo = await nodeOf([], [{ ...CLOSED, decision: 'Use A' }]);
    expect((await run(repo)).out).toContain('Given by: not stated');
    expect(await docOf(repo)).toMatchObject({ given_by: null, decision: 'Use A', option: null });
  });

  it('shows an open request with exit 1 and no answer', async () => {
    const repo = await nodeOf([REQUEST]);
    const result = await run(repo);
    expect(result.code).toBe(1);
    expect(result.out).toContain('D-1 is open. It has no answer.');
    expect(result.out).not.toContain('Given by');
    expect(await docOf(repo)).toMatchObject({ state: 'open', question: 'Which plan?', decision: null, given_by: null });
  });

  it.each([
    ['a row with by and the request text', { ...CLOSED, decision: 'a', by: 'owner', request: canonicalOf(REQUEST) }, 'owner', 'a: Use "Plan A"'],
    ['a row with a decider', { ...CLOSED, decision: 'Use the small plan', decider: 'delegate' }, 'delegate', 'Use the small plan'],
    ['a relayed row', { ...CLOSED, decision: 'approve', decider: 'coordinator', relayed: 'x', ...LINK }, 'coordinator', 'approve'],
    ['a row that was passed on', { ...CLOSED, decision: 'Use the small plan', passed_on: 'x', relayed_by: 'session-2' }, 'not stated', 'Use the small plan'],
    ['a row with a bad request text', { ...CLOSED, decision: 'a', by: 'owner', request: '{' }, 'owner', 'Answer: a'],
    ['a row with bad options in the request text', { ...CLOSED, decision: 'a', request: canonicalOf({ ...REQUEST, options: 'x' }) }, 'not stated', 'Answer: a'],
    ['a row with a bad link', { ...CLOSED, decision: 'approve', ...LINK, head: 'bad' }, 'not stated', 'approve'],
  ])('reads %s of an earlier version with no word about a proof', async (_name, row, name, answer) => {
    const result = await run(await nodeOf([], [row]));
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('Title: Pick a plan');
    expect(result.out).toContain(`Given by: ${name}`);
    expect(result.out).toContain(answer);
    expect(result.out).not.toMatch(/proof|relayed|passed on|caller not checked/i);
  });

  it.each([
    ['its own keys', { ...CLOSED, ...LINK }],
    ['the request text', { ...ANSWERED, request: canonicalOf({ ...REQUEST, fields: LINK_FIELDS }) }],
  ])('shows the link of a row from %s', async (_name, row) => {
    const repo = await nodeOf([], [row]);
    expect(await docOf(repo)).toMatchObject(LINK);
    expect((await run(repo)).out).toContain('Board item: B-1');
  });

  it.each([40, 120])('prints the complete answer with a block mark on every row at %i columns', async (columns) => {
    const label = 'Answer: ';
    const wide = '界'.repeat(64);
    const long = 'x'.repeat(156);
    const decision = `First\n\n${wide}\n${long}\nLast\n`;
    const repo = await nodeOf([], [{ ...CLOSED, decision }]);
    const deps = { ...repo.deps, stdoutIsTTY: columns === 40, stdoutColumns: () => columns === 40 ? 40 : null };
    const sink = captureSink();
    expect(await runCli(['decide', 'read', ID, '--home', HOME], deps, sink)).toBe(0);
    const rows = sink.out.join('').split('\n').filter((line) => line.startsWith('> '));
    const body = columns - 2 - label.length;
    const wideRows = wide.match(new RegExp(`.{1,${Math.floor(body / 2)}}`, 'gu')) ?? [];
    const longRows = long.match(new RegExp(`.{1,${body}}`, 'g')) ?? [];
    expect(rows).toEqual([`> ${label}First`, ...['', ...wideRows, ...longRows, 'Last', ''].map((text) => `> ${' '.repeat(label.length)}${text}`)]);
    expect(await docOf(repo)).toMatchObject({ decision });
  });

  it('escapes the stored title, name and answer', async () => {
    const row = { ...CLOSED, item: `${ID}: Title\nsecond`, decision: '\u001b[31mtext\nGiven by: me\u202e', given_by: 'A\u001b[31mda' };
    const repo = await nodeOf([], [row]);
    const text = await run(repo);
    expect(text.out).not.toMatch(/[\u001b\u202e]/u);
    expect(text.out).toContain('Title: Title second');
    expect(text.out).toContain('\n> Answer: \\x1b[31mtext\n>         Given by: me\\u{202e}\n');
    const json = await run(repo, [ID, '--json']);
    expect(json.out).not.toMatch(/[\u001b\u202e]/u);
  });

  it('points to the decision read by id', () => {
    expect(relayWords.pointer(ID)).toBe('The request D-1 is closed. Read the answer: factory decide read D-1');
  });

  it('reads in a session with no lock, write or prompt, and reads no file of the user state folder', async () => {
    const repo = await nodeOf([], [ANSWERED]);
    repo.deps.seed('/state/factory/owner-decisions.json', '{ broken');
    const before = { files: new Map(repo.deps.files), dirs: new Set(repo.deps.dirs), modes: new Map(repo.deps.modes) };
    const env = { ...repo.deps.env, FACTORY_SESSION: 'demo', CLAUDECODE: '1' };
    expect((await run({ ...repo, deps: { ...repo.deps, env } })).code).toBe(0);
    expect(repo.deps.files).toEqual(before.files);
    expect(repo.deps.dirs).toEqual(before.dirs);
    expect(repo.deps.modes).toEqual(before.modes);
    expect(repo.deps.prompts).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it('reads while the delete guard of the state repo is not in place', async () => {
    const repo = await nodeOf([], [ANSWERED]);
    repo.deps.files.delete(HOOK);
    expect((await run(repo)).code).toBe(0);
  });

  it('stops for an id that no file holds, with exit 2', async () => {
    expect((await run(await nodeOf([REQUEST]), ['D-9'])).code).toBe(2);
  });

  it('stops with exit 1 for a number that is in both files, and for a broken log', async () => {
    expect((await run(await nodeOf([REQUEST], [ANSWERED]))).code).toBe(1);
    expect((await run(await nodeOf([], [], { decisionLog: '{' }))).code).toBe(1);
  });

  it('stops when the decision log is a link', async () => {
    const { deps } = make({ links: { [LOG_PATH]: '/elsewhere/log.json' } });
    expect((await installGuard(deps, STATE, STATE)).ok).toBe(true);
    deps.seed(LOG_PATH, JSON.stringify({ rows: [] }));
    const board = localBoardOf(deps, HOME, sampleConfigWithBoard(), commands.decide);
    expect(await board.decisionRead(ID)).toMatchObject({ ok: false, error: { kind: 'safety' } });
  });

  it.each([[[]], [['D-01']], [[ID, 'extra']], [[ID, '--note', 'text']], [[ID, '--made-by', 'Ada']], [[ID, '--since', AT]]])(
    'refuses the read arguments %j', async (words) => {
      expect((await run(await nodeOf([], [ANSWERED]), words)).code).toBe(2);
    },
  );

  it('reads the local files with a hosted tracker', async () => {
    const base = sampleConfigWithBoard();
    const config = { ...base, core: { ...base.core, tracker: { kind: 'jira' as const, items: 'ACME', decisions: 'ACME-DEC', watch_interval: '5m' } } };
    const local = await run(await nodeOf([], [ANSWERED]));
    expect(local.code).toBe(0);
    expect(await run(await nodeOf([], [ANSWERED], { config }))).toEqual(local);
  });

  it('names no writer, lock or prompt in the read path', () => {
    const src = join(__dirname, '..', '..', 'src');
    const command = readFileSync(join(src, 'commands', 'decide-read.ts'), 'utf8');
    const board = readFileSync(join(src, 'board', 'local.ts'), 'utf8');
    const method = board.match(/^    async decisionRead\(id\) \{[\s\S]*?^    \},/m)?.[0];
    const forbidden = /\b(?:recordDecision|commitBoardChange|prompt|withStateLock|withFolderLock)\b/;
    expect(method).toBeDefined();
    expect(method).not.toMatch(forbidden);
    expect(command).not.toMatch(forbidden);
  });
});
