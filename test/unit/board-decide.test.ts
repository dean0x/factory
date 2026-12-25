import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BLOCK_MARK,
  checkNote,
  chosenOptionOf,
  decideLogRow,
  proofOf,
  recheckRequest,
  requestBlockLines,
  requestStateOf,
  requireLogRoom,
  requireOpen,
  strictRequestOf,
  type DecideRequest,
} from '../../src/board/decide.js';
import { parseDecisionLog, parseWaiting, type DecisionLogDoc, type WaitingDoc } from '../../src/board/files.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import { canonicalRequestText, requestHashOf } from '../../src/core/request-hash.js';
import { ok } from '../../src/core/result.js';
import { commandLines, commandText, files, maxDisplayWidth, maxFileBytes, relayedMarker, requestDeciders, roles } from '../../src/names.js';

/** Characters that tools and editors turn into other characters, so they are built from their code points. */
const at = (code: number): string => String.fromCodePoint(code);
const ZERO_WIDTH_SPACE = at(0x200b);
const BIDI_OVERRIDE = at(0x202e);
const TAG_LETTER = at(0xe0041);
const VARIATION_SELECTOR = at(0xfe0f);
const LINE_SEPARATOR = at(0x2028);
const ESCAPE = at(0x1b);

const unwrap = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('the call worked');
  return result.error;
};

type Entry = Record<string, unknown>;

const canonicalOf = (stored: Entry): string => {
  const text = canonicalRequestText(stored);
  if (!text.ok) throw new Error(text.error);
  return text.value;
};

const entry = (changes: Entry = {}): Entry => ({
  id: 'D-3',
  title: 'Which database?',
  question: 'Which database do we use for the queue?',
  options: [
    { key: 'a', text: 'Use SQLite.', rec: true },
    { key: 'b', text: 'Use Postgres.' },
  ],
  ...changes,
});

const waitingOf = (...entries: readonly Entry[]): WaitingDoc =>
  unwrap(parseWaiting(JSON.stringify({ intro: 'Items that wait.', groups: [], items: entries })));

const logOf = (...rows: readonly Entry[]): DecisionLogDoc => unwrap(parseDecisionLog(JSON.stringify({ rows })));

const strictOf = (changes: Entry = {}): DecideRequest => unwrap(strictRequestOf(waitingOf(entry(changes)), 'D-3'));

describe('the strict read of a request', () => {
  it('gives the request, its canonical text and its hash, with the stored strings as they are', () => {
    const padded = entry({ title: '  Which database?  ' });
    const request = unwrap(strictRequestOf(waitingOf(padded), 'D-3'));
    expect(request.id).toBe('D-3');
    expect(request.title).toBe('  Which database?  ');
    expect(request.question).toBe('Which database do we use for the queue?');
    expect(request.options).toEqual([
      { key: 'a', text: 'Use SQLite.', rec: true },
      { key: 'b', text: 'Use Postgres.' },
    ]);
    expect(request.canonical).toBe(canonicalOf(padded));
    expect(request.hash).toBe(requestHashOf(request.canonical));
  });

  it('hashes the same request to the same value, whatever the order of the keys', () => {
    const reordered = { options: entry().options, question: entry().question, title: entry().title, id: 'D-3' };
    expect(unwrap(strictRequestOf(waitingOf(reordered), 'D-3')).hash).toBe(strictOf().hash);
  });

  it('accepts one option, nine options and a rec mark of false', () => {
    const nine = Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, text: `Option ${index}` }));
    expect(strictOf({ options: [{ key: 'a', text: 'Only.' }] }).options).toHaveLength(1);
    expect(strictOf({ options: nine }).options).toHaveLength(9);
    expect(strictOf({ options: [{ key: 'a', text: 'One.', rec: false }] }).options).toEqual([{ key: 'a', text: 'One.' }]);
  });

  const OPENED_AT = '2030-01-02T10:11:12.345Z';

  it('keeps the canonical text and the hash of a row of four keys, and gives no open time and no group', () => {
    const request = strictOf();
    expect(request.openedAt).toBeNull();
    expect(request.group).toBeNull();
    expect(request.canonical).toBe(
      '{"request":{"id":"D-3","options":[{"key":"a","rec":true,"text":"Use SQLite."},{"key":"b","text":"Use Postgres."}],"question":"Which database do we use for the queue?","title":"Which database?"},"tag":"factory.decision-request","version":1}',
    );
    expect(request.hash).toBe('5dd3bf677d8d1f74b648f6a6d24b92bbf8eb5dfab95f31ae142e544b2b4f0efb');
  });

  it('gives the open time and the group of a row of six keys, and hashes the whole row', () => {
    const six = entry({ opened_at: OPENED_AT, group: 'later' });
    const request = unwrap(strictRequestOf(waitingOf(six), 'D-3'));
    expect(request.openedAt).toBe(OPENED_AT);
    expect(request.group).toBe('later');
    expect(request.canonical).toBe(canonicalOf(six));
    expect(request.canonical).toContain(`"opened_at":"${OPENED_AT}"`);
    expect(request.hash).not.toBe(strictOf().hash);
  });

  it('covers the change time with the hash, and gives null for a row with no such key', () => {
    const request = strictOf({ changed_at: OPENED_AT });
    expect(request.changedAt).toBe(OPENED_AT);
    expect(request.canonical).toContain(`"changed_at":"${OPENED_AT}"`);
    expect(request.hash).not.toBe(strictOf({ changed_at: '2030-01-02T10:11:12.346Z' }).hash);
    expect(strictOf().changedAt).toBeNull();
  });

  it.each(['2030-01-02', '2030-01-02T10:11:12Z', 5, null])('refuses the change time %j with exit 1, also next to a valid open time', (changedAt) => {
    const error = errorOf(strictRequestOf(waitingOf(entry({ opened_at: OPENED_AT, changed_at: changedAt })), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('waiting.json: D-3 has the key "changed_at" with a value that is not an exact ISO time in UTC');
    expect(error.hint).toContain('Restore the entry in waiting.json');
  });

  it('keeps the hash of an open request of version 0.7.0', () => {
    const text = readFileSync(join(__dirname, '../fixtures/waiting-0.7.0.json'), 'utf8');
    const request = unwrap(strictRequestOf(unwrap(parseWaiting(text)), 'D-1'));
    expect(request.hash).toBe('2654bf198013e3d3168708dafb32200eb3b12768e2e15f2ac4fe8219a79835e9');
  });

  it.each(['now', 'later'])('accepts the group %s alone, and the open time alone', (group) => {
    expect(strictOf({ group }).group).toBe(group);
    expect(strictOf({ group }).openedAt).toBeNull();
    expect(strictOf({ opened_at: OPENED_AT }).openedAt).toBe(OPENED_AT);
    expect(strictOf({ opened_at: OPENED_AT }).group).toBeNull();
  });

  it.each([
    ['text', 'EVIL'],
    ['a number', 5],
    ['null', null],
    ['a time without milliseconds', '2030-01-02T10:11:12Z'],
    ['a time with an offset', '2030-01-02T10:11:12.345+00:00'],
    ['a time with a lower case z', '2030-01-02T10:11:12.345z'],
    ['a time that does not exist', '2030-02-30T10:11:12.345Z'],
    ['a time with a space in front', ' 2030-01-02T10:11:12.34Z'],
    ['a time of a long year', '+012030-01-02T10:11:12.345Z'],
  ])('refuses an open time of %s with exit 1, names the key and repeats no value', (_name, openedAt) => {
    const error = errorOf(strictRequestOf(waitingOf(entry({ opened_at: openedAt })), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
    expect(error.message).toContain('opened_at');
    expect(error.message).not.toContain(String(openedAt));
    expect(error.hint ?? '').toContain(commandText(commandLines.requestClose));
  });

  it.each([
    ['another word', 'EVIL'],
    ['a word in upper case', 'Now'],
    ['a word with a space', 'now '],
    ['a number', 1],
    ['null', null],
    ['a list', ['now']],
  ])('refuses a group of %s with exit 1, names the key and repeats no value', (_name, group) => {
    const error = errorOf(strictRequestOf(waitingOf(entry({ group })), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
    expect(error.message).toContain('group');
    expect(error.message).not.toContain('EVIL');
    expect(error.hint ?? '').toContain(commandText(commandLines.requestClose));
  });

  it('refuses a hand-set key beside the two new keys, with exit 1', () => {
    const error = errorOf(strictRequestOf(waitingOf(entry({ opened_at: OPENED_AT, group: 'now', extra: 'EVIL' })), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('a key other than');
    expect(error.message).toContain('opened_at');
    expect(error.message).toContain('group');
    expect(error.message).not.toContain('EVIL');
  });

  it('gives exit 1 for a request that is not in the waiting file', () => {
    const error = errorOf(strictRequestOf(waitingOf(entry()), 'D-9'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
  });

  const LONG = (length: number): string => 'x'.repeat(length);

  const FAULTS: readonly (readonly [string, Entry])[] = [
    ['a key outside the allowed keys', entry({ extra: 'EVIL' })],
    ['a key with the name of a proto', JSON.parse('{"id":"D-3","title":"t","question":"q","options":[{"key":"a","text":"x"}],"__proto__":{"a":1}}') as Entry],
    ['an option with another key', entry({ options: [{ key: 'a', text: 'Use SQLite.', extra: 'EVIL' }] })],
    ['no title', { id: 'D-3', question: 'q', options: entry().options }],
    ['a title that is not text', entry({ title: 5 })],
    ['a question that is not text', entry({ question: ['EVIL'] })],
    ['a title with a line break', entry({ title: 'EVIL\nline' })],
    ['a question with a line separator', entry({ question: `EVIL${LINE_SEPARATOR}line` })],
    ['an option text with a tab', entry({ options: [{ key: 'a', text: 'EVIL\tcolumn' }] })],
    ['a title with a mark of text direction', entry({ title: `EVIL${BIDI_OVERRIDE}` })],
    ['an empty title', entry({ title: '' })],
    ['a title of spaces', entry({ title: '   ' })],
    ['a title over its cap', entry({ title: LONG(101) })],
    ['a question over its cap', entry({ question: LONG(501) })],
    ['an option text over its cap', entry({ options: [{ key: 'a', text: LONG(501) }] })],
    ['an option key that is not a token', entry({ options: [{ key: 'a b EVIL', text: 'x' }] })],
    ['an empty option key', entry({ options: [{ key: '', text: 'x' }] })],
    ['an option key that starts with a hyphen', entry({ options: [{ key: '-a', text: 'x' }] })],
    ['an option key that is not text', entry({ options: [{ key: 1, text: 'x' }] })],
    ['a repeated option key', entry({ options: [{ key: 'a', text: 'x' }, { key: 'a', text: 'y' }] })],
    ['no options', entry({ options: [] })],
    ['ten options', entry({ options: Array.from({ length: 10 }, (_, index) => ({ key: `k${index}`, text: 'x' })) })],
    ['options that are not a list', entry({ options: 'EVIL' })],
    ['an option that is not an object', entry({ options: ['EVIL'] })],
    ['an option with no text', entry({ options: [{ key: 'a' }] })],
    ['a rec mark that is not true or false', entry({ options: [{ key: 'a', text: 'x', rec: 'EVIL' }] })],
    ['two rec marks', entry({ options: [{ key: 'a', text: 'x', rec: true }, { key: 'b', text: 'y', rec: true }] })],
    ['an id with a leading zero', entry({ id: 'D-05' })],
  ];

  it.each(FAULTS)('refuses %s with exit 1, names the waiting file and repeats no stored text', (_name, stored) => {
    const id = typeof stored['id'] === 'string' ? stored['id'] : 'D-3';
    const error = errorOf(strictRequestOf(waitingOf(stored), id));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
    expect(error.message).not.toContain('EVIL');
    expect(error.hint ?? '').not.toContain('EVIL');
  });

  it.each(FAULTS)('gives a second remedy sentence for %s: close the request that is not changed and add a new one', (_name, stored) => {
    const id = typeof stored['id'] === 'string' ? stored['id'] : 'D-3';
    const hint = errorOf(strictRequestOf(waitingOf(stored), id)).hint ?? '';
    expect(hint).toContain(`${commandText(commandLines.requestClose)} ${id}`);
    expect(hint).toContain(commandText(commandLines.requestAdd));
  });
});

const CONTEXT: Entry = {
  opened_at: '2030-01-02T10:11:12.345Z',
  group: 'later',
  kind: 'command',
  fields: [{ label: 'Cost', text: 'Small' }, { label: 'Scope', text: 'Queue only' }],
  docs: ['docs/queue.md', 'docs/cost.md'],
  options: [
    { key: 'a', text: 'Use SQLite.', rec: true, why: 'Less work.' },
    { key: 'b', text: 'Use Postgres.', why: 'More room.' },
  ],
};

describe('the strict read of request context', () => {
  it('gives null kind and fields and no docs for an old request', () => {
    expect(strictOf()).toMatchObject({ kind: null, fields: null, docs: [] });
  });

  it.each(['decision', 'command', 'information'])('reads the kind %s without a default or a trim', (kind) => {
    expect(strictOf({ kind }).kind).toBe(kind);
  });

  it('keeps ordered fields, docs and each why as stored, and hashes the whole entry', () => {
    const stored = entry(CONTEXT);
    const before = JSON.stringify(stored);
    const request = unwrap(strictRequestOf(waitingOf(stored), 'D-3'));
    expect(request).toMatchObject({ kind: 'command', fields: CONTEXT['fields'], docs: CONTEXT['docs'], options: CONTEXT['options'] });
    expect(request.canonical).toBe(canonicalOf(stored));
    expect(request.hash).toBe(requestHashOf(canonicalOf(stored)));
    expect(JSON.stringify(stored)).toBe(before);
  });

  it('reads a web link and a folder link by the form alone, and hashes the stored text', () => {
    const docs = ['guides:plan.md', 'https://example.test/a?b=1#c', 'docs/plan.md'];
    const request = strictOf({ docs });
    expect(request.docs).toEqual(docs);
    expect(request.canonical).toContain('"docs":["guides:plan.md","https://example.test/a?b=1#c","docs/plan.md"]');
    expect(request.hash).not.toBe(strictOf({ docs: ['guides:plan.md', 'https://example.test/a?b=1#d', 'docs/plan.md'] }).hash);
  });

  it('accepts empty context lists and the exact write caps without a trim', () => {
    expect(strictOf({ fields: [], docs: [] })).toMatchObject({ fields: [], docs: [] });
    const fields = Array.from({ length: 12 }, (_, index) => ({ label: `${index}`.padEnd(60, 'l'), text: 't'.repeat(500) }));
    const docs = Array.from({ length: 10 }, (_, index) => `${index}${'d'.repeat(196)}.md`);
    const options = [{ key: 'a', text: 'y'.repeat(500), why: ` ${'w'.repeat(498)} ` }];
    expect(strictOf({ fields, docs, options })).toMatchObject({ fields, docs, options });
    expect(strictOf({ fields: [{ label: ' Cost ', text: ' Small ' }] }).fields).toEqual([{ label: ' Cost ', text: ' Small ' }]);
  });

  const BAD: readonly (readonly [string, string, Entry])[] = [
    ...['EVIL', 'Decision', 'decision ', '', null, 1, [], {}].map((kind) => ['a bad kind', 'kind', { kind }] as const),
    ['fields that are not a list', 'fields', { fields: 'EVIL' }],
    ['null fields', 'fields', { fields: null }],
    ['thirteen fields', 'fields', { fields: Array.from({ length: 13 }, (_, index) => ({ label: String(index), text: 'x' })) }],
    ['a field that is not an object', 'fields', { fields: ['EVIL'] }],
    ['a null field', 'fields', { fields: [null] }],
    ['a field with no label', 'fields', { fields: [{ text: 'EVIL' }] }],
    ['a field with no text', 'fields', { fields: [{ label: 'EVIL' }] }],
    ['a field with an extra key', 'fields', { fields: [{ label: 'Cost', text: 'Small', extra: 'EVIL' }] }],
    ['a field with a proto key', 'fields', { fields: [JSON.parse('{"label":"Cost","text":"Small","__proto__":{}}')] }],
    ...[null, 1, '', '   ', 'l'.repeat(61)].map((label) => ['a bad field label', 'fields', { fields: [{ label, text: 'EVIL' }] }] as const),
    ...[null, 1, '', '   ', 't'.repeat(501)].map((text) => ['bad field text', 'fields', { fields: [{ label: 'EVIL', text }] }] as const),
    ['a repeated label', 'fields', { fields: [{ label: 'EVIL', text: 'x' }, { label: 'EVIL', text: 'y' }] }],
    ...[null, 1, '', '   ', 'w'.repeat(501)].map((why) => ['a bad why', 'why', { options: [{ key: 'a', text: 'Yes', why }] }] as const),
    ['docs that are not a list', 'docs', { docs: 'EVIL' }],
    ['null docs', 'docs', { docs: null }],
    ['eleven docs', 'docs', { docs: Array.from({ length: 11 }, (_, index) => `docs/${index}.md`) }],
    ['a doc that is not text', 'docs', { docs: [1] }],
    ...['', '/EVIL.md', '../EVIL.md', 'docs/../EVIL.md', 'docs//EVIL.md', 'docs\\EVIL.md', '.EVIL', 'docs/.EVIL', '.factory/orders/EVIL.md', 'factory.local.yaml', 'FaCtOrY.LoCaL.YaMl', 'd'.repeat(201)].map((path) => ['a bad doc path', 'docs', { docs: [path] }] as const),
    ...['guides:..\\EVIL.md', 'guides:/EVIL/..', 'http://EVIL.test', 'https://EVIL@x.test/', 'https://EVIL.test/a b', `https://${'EVIL'.repeat(80)}.test`].map((text) => ['a bad link', 'docs', { docs: [text] }] as const),
    ['a repeated web link', 'docs', { docs: ['https://EVIL.test/', 'https://EVIL.test/'] }],
    ['a repeated doc path', 'docs', { docs: ['docs/EVIL.md', 'docs/EVIL.md'] }],
  ];

  it.each(BAD)('refuses %s in %s with exit 1 and the restore, close and add remedy', (_name, key, changes) => {
    const error = errorOf(strictRequestOf(waitingOf(entry(changes)), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
    expect(error.message).toContain(key);
    expect(error.message).not.toContain('EVIL');
    expect(error.hint).toBe(`Restore the entry in ${files.waiting} from the last commit. If the request is not changed, close it with "${commandText(commandLines.requestClose)} D-3" and add a new request with "${commandText(commandLines.requestAdd)}".`);
  });

  it.each(['\n', '\r', '\t', ESCAPE, BIDI_OVERRIDE, ZERO_WIDTH_SPACE, TAG_LETTER, VARIATION_SELECTOR, LINE_SEPARATOR])(
    'refuses hidden or multiline context with character %j', (hidden) => {
      const changes: readonly Entry[] = [
        { fields: [{ label: `EVIL${hidden}`, text: 'x' }] },
        { fields: [{ label: 'Cost', text: `EVIL${hidden}` }] },
        { options: [{ key: 'a', text: 'Yes', why: `EVIL${hidden}` }] },
        { docs: [`docs/EVIL${hidden}.md`] },
      ];
      for (const change of changes) {
        const error = errorOf(strictRequestOf(waitingOf(entry(change)), 'D-3'));
        expect(exitCodeOf[error.kind]).toBe(1);
        expect(error.message).not.toContain('EVIL');
        expect(error.message).not.toContain('key other than');
        expect(error.hint).toContain('Restore the entry');
      }
    },
  );

  it.each([
    ['kind', { kind: 'information' }],
    ['fields', { fields: [{ label: 'Cost', text: 'Large' }] }],
    ['docs', { docs: ['docs/other.md'] }],
    ['why', { options: [{ key: 'a', text: 'Use SQLite.', rec: true, why: 'More work.' }, { key: 'b', text: 'Use Postgres.', why: 'More room.' }] }],
  ] as const)('refuses a changed %s after the prompt', (_key, change) => {
    const original = strictOf(CONTEXT);
    const error = errorOf(recheckRequest(waitingOf(entry({ ...CONTEXT, ...change })), logOf(), 'D-3', original.hash));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed after the prompt');
  });

  it('keeps all new canonical text in the log row for the owner proof', () => {
    const request = strictOf(CONTEXT);
    const row = unwrap(decideLogRow(request, 'a', '2030-01-02'));
    expect(row['request']).toBe(canonicalOf(entry(CONTEXT)));
    expect(requestHashOf(String(row['request']))).toBe(request.hash);
  });
});

describe('a character that the display removes', () => {
  const HIDDEN = [
    ['a zero width space', ZERO_WIDTH_SPACE],
    ['a tag character', TAG_LETTER],
    ['a variation selector', VARIATION_SELECTOR],
    ['an escape', ESCAPE],
    ['a combining grapheme joiner', at(0x34f)],
    ['an unassigned default ignorable code point', at(0x2065)],
    ['a lone surrogate', at(0xd800)],
  ] as const;

  it.each(HIDDEN)('refuses %s in the title, the question and the text of an option, with exit 1', (_name, hidden) => {
    const changes: readonly Entry[] = [
      { title: `Which${hidden} database?` },
      { question: `Which${hidden} database?` },
      { options: [{ key: 'a', text: `Use${hidden} SQLite.` }] },
    ];
    for (const change of changes) {
      const error = errorOf(strictRequestOf(waitingOf(entry(change)), 'D-3'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain(files.waiting);
    }
  });

  it('refuses the joiner of an emoji, because the display removes it', () => {
    const error = errorOf(strictRequestOf(waitingOf(entry({ title: `a${at(0x200d)}b` })), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
  });
});

describe('the state of a request', () => {
  const ROW = { item: 'D-3: Which database?', decision: 'a', date: '2030-01-02' };

  it('is open for an entry that the log does not name', () => {
    expect(unwrap(requestStateOf(waitingOf(entry()), logOf(), 'D-3'))).toEqual({ kind: 'open' });
  });

  it('is unknown for a number that neither file holds', () => {
    expect(unwrap(requestStateOf(waitingOf(entry()), logOf(ROW), 'D-9'))).toEqual({ kind: 'unknown' });
  });

  it('is closed, with the date, for a row that has no by key', () => {
    expect(unwrap(requestStateOf(waitingOf(), logOf(ROW), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02' });
  });

  it('is closed for a row that has a who key and no by key, because it gives no proof', () => {
    const row = { ...ROW, who: 'owner' };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3')).kind).toBe('closed');
  });

  it('has a null date for a row with no date text', () => {
    const row = { item: 'D-3: t', decision: 'a', date: 5 };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'))).toEqual({ kind: 'closed', date: null });
  });

  it.each(Object.values(requestDeciders))('is closed, with the decider %s, for a row that names the decider and holds no by key', (decider) => {
    const row = { ...ROW, decider };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02', decider });
  });

  it.each(['owner', 'someone', 5, null])('is closed with no decider for a row whose decider %j is no value of the deciders', (decider) => {
    const row = { ...ROW, decider };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02' });
  });

  it('is answered, a candidate only, for a row that has a by key, and gives the date and the request text of the row and no option', () => {
    const row = { ...ROW, decision: 'zzz-edited', by: 'owner', request: 'the text of the row' };
    const state = unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'));
    expect(state).toEqual({ kind: 'answered', date: '2030-01-02', request: 'the text of the row' });
    expect(JSON.stringify(state)).not.toContain('zzz-edited');
  });

  it('is answered for a row with a by key of any value, because the owner store decides', () => {
    const row = { ...ROW, by: 'someone else' };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'))).toEqual({ kind: 'answered', date: '2030-01-02', request: null });
  });

  it('is closed and relayed for a row that holds the relayed key, with the decider of the row', () => {
    const row = { ...ROW, decider: requestDeciders.coordinator, relayed: relayedMarker };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'))).toEqual({
      kind: 'closed',
      date: '2030-01-02',
      decider: requestDeciders.coordinator,
      relayed: true,
    });
  });

  it.each(['', 7, null, 'any other text'])('is closed and relayed for a row whose relayed key holds %j, because the key is the mark', (relayed) => {
    const state = unwrap(requestStateOf(waitingOf(), logOf({ ...ROW, relayed }), 'D-3'));
    expect(state).toEqual({ kind: 'closed', date: '2030-01-02', relayed: true });
  });

  it('stays a candidate answer for a row that holds the by key and the relayed key, because only the owner store proves an answer', () => {
    const row = { ...ROW, by: 'owner', relayed: relayedMarker };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3')).kind).toBe('answered');
  });

  describe('a row of an answer that a caller with no check passed on', () => {
    const PASSED_ON = { ...ROW, passed_on: 'owner answer, passed on, caller not checked, no owner proof', relayed_by: 'session-2' };

    it('is closed and passed on, with no decider', () => {
      expect(unwrap(requestStateOf(waitingOf(), logOf(PASSED_ON), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02', passedOn: true });
    });

    it.each(['', 7, null, false, 'any other text'])('is passed on when the key holds %j, because the key is the mark', (value) => {
      expect(unwrap(requestStateOf(waitingOf(), logOf({ ...PASSED_ON, passed_on: value }), 'D-3'))).toMatchObject({ kind: 'closed', passedOn: true });
    });

    it.each([
      ['by', { by: 'owner', request: 'the text of the row' }], ['decider', { decider: 'coordinator' }],
      ['relayed', { relayed: 'owner answer, relayed by the coordinator, no owner proof' }],
    ])('is refused with exit 1 when it also holds the key %s', (key, mark) => {
      expect(requestStateOf(waitingOf(), logOf({ ...ROW, ...mark }), 'D-3').ok).toBe(true);
      const error = errorOf(requestStateOf(waitingOf(), logOf({ ...PASSED_ON, ...mark }), 'D-3'));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toBe(`decision-log.json: D-3 holds the key passed_on and also the key ${key}, so it is no answer`);
      expect(error.hint).toBe('Add a new request with "factory request add".');
    });

    it.each(['Passed_On', 'PASSED_ON', 'passed-on', 'passedOn', 'passed on'])('counts the key in the form %s too, and never reads it as absent', (key) => {
      expect(unwrap(requestStateOf(waitingOf(), logOf({ ...ROW, [key]: 'x' }), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02', passedOn: true });
      expect(requestStateOf(waitingOf(), logOf({ ...ROW, relayed: 'x', [key]: 'x' }), 'D-3').ok).toBe(false);
    });
  });

  it('exits 1 and names both files for a number that is in the waiting file and in the log', () => {
    const error = errorOf(requestStateOf(waitingOf(entry()), logOf(ROW), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
    expect(error.message).toContain(files.decisionLog);
  });

  it('exits 1 for a number that is in both files, also when the row has a by key', () => {
    const row = { ...ROW, by: 'owner' };
    expect(exitCodeOf[errorOf(requestStateOf(waitingOf(entry()), logOf(row), 'D-3')).kind]).toBe(1);
  });
});

describe('request proof', () => {
  const rules = { points: [], parseRef: (text: string) => ok(text), parseHead: (text: string) => ok(text) };
  const record = { node: 'node', root: '/root', id: 'D-3', option: 'b', at: '2030-01-02T03:04:05.678Z' };

  const boundRequest = entry({ kind: 'command' });
  const boundText = canonicalOf(boundRequest);
  const stored = ok({ record: { ...record, hash: requestHashOf(boundText) } });
  const openDocs = ok({ waiting: waitingOf(boundRequest), log: logOf() });
  const answeredDocsOf = (request: string) => ok({
    waiting: waitingOf(), log: logOf({ item: 'D-3: Pick', by: 'owner', request }),
  });

  it.each([['open', openDocs], ['answered', answeredDocsOf(boundText)]] as const)(
    'gives the chosen option text and stored kind of a %s request', (_state, docs) => {
      expect(proofOf('D-3', docs, stored, rules)).toMatchObject({
        kind: 'record', option: 'b', optionText: 'Use Postgres.', requestKind: 'command',
      });
    },
  );

  it.each([['open', openDocs], ['answered', answeredDocsOf(boundText)]] as const)(
    'keeps proof but gives no display context if the %s request has no chosen key', (_state, docs) => {
      const unmatched = ok({ record: { ...stored.value.record, option: 'c' } });
      expect(proofOf('D-3', docs, unmatched, rules)).toMatchObject({
        kind: 'record', option: 'c', optionText: null, requestKind: null,
      });
    },
  );

  it.each([
    ['option text', { options: [{ key: 'a', text: 'Use SQLite.', rec: true }, { key: 'b' }] }],
    ['request kind', { kind: 'unknown' }],
  ] as const)('keeps proof but gives no display context if the answered %s is invalid', (_field, change) => {
    const request = canonicalOf({ ...boundRequest, ...change });
    const matching = ok({ record: { ...record, hash: requestHashOf(request) } });
    expect(proofOf('D-3', answeredDocsOf(request), matching, rules)).toMatchObject({
      kind: 'record', option: 'b', optionText: null, requestKind: null,
    });
  });

  it('does not infer a kind for an older request with no kind', () => {
    const request = canonicalOf(entry());
    const matching = ok({ record: { ...record, hash: requestHashOf(request) } });
    expect(proofOf('D-3', answeredDocsOf(request), matching, rules)).toMatchObject({
      kind: 'record', optionText: 'Use Postgres.', requestKind: null,
    });
  });

  it('rejects a malformed hash wrapper even when its hash matches the store', () => {
    const request = '{}';
    const stored = ok({ record: { ...record, hash: requestHashOf(request) } });
    const docs = ok({ waiting: waitingOf(), log: logOf({ item: 'D-3: Pick', by: 'owner', request }) });
    expect(proofOf('D-3', docs, stored, rules)).toMatchObject({ kind: 'error', option: null });
  });

  it('does not accept request text for a different id', () => {
    const request = canonicalOf(entry({ id: 'D-4' }));
    const stored = ok({ record: { ...record, hash: requestHashOf(request) } });
    const docs = ok({ waiting: waitingOf(), log: logOf({ item: 'D-3: Pick', by: 'owner', request }) });
    expect(proofOf('D-3', docs, stored, rules)).toMatchObject({ kind: 'error', option: null });
  });

  it.each([
    [{ relayed: relayedMarker }, 'relayed', 'coordinator'],
    [{ decider: requestDeciders.delegate }, 'closed', 'delegate'],
    [{ decider: 'unknown' }, 'error', null],
  ] as const)('keeps the row with mark %j separate from owner proof', (mark, kind, decider) => {
    const request = canonicalOf(entry());
    const stored = ok({ record: { ...record, hash: requestHashOf(request) } });
    const docs = ok({ waiting: waitingOf(), log: logOf({ item: 'D-3: Pick', by: 'owner', request, ...mark }) });
    expect(proofOf('D-3', docs, stored, rules)).toMatchObject({ kind, option: null, decider });
  });

  it('gives no proof for a row that also holds the passed-on key, with the same store record', () => {
    const row = { item: 'D-3: Pick', by: 'owner', request: boundText };
    const docsOf = (extra: Record<string, unknown>) => ok({ waiting: waitingOf(), log: logOf({ ...row, ...extra }) });
    expect(proofOf('D-3', docsOf({}), stored, rules)).toMatchObject({ kind: 'record', option: 'b' });
    expect(proofOf('D-3', docsOf({ passed_on: 'x' }), stored, rules)).toMatchObject({ kind: 'error', option: null, decider: null });
  });

  it('reads a passed-on row as closed with no decider, also when a store record has the same id', () => {
    const log = logOf({ item: 'D-3: Pick', decision: 'b', passed_on: 'x', relayed_by: 'session-2' });
    expect(proofOf('D-3', ok({ waiting: waitingOf(), log }), stored, rules)).toMatchObject({
      kind: 'closed', option: null, decider: null, passedOn: true, relayedBy: 'session-2',
    });
  });

  it('gives a relay the same proof with a name, with no name and with a name in a wrong form', () => {
    const row = { item: 'D-3: Pick', decision: 'approve', decider: 'coordinator', relayed: relayedMarker };
    const proofWith = (extra: Record<string, unknown>) =>
      proofOf('D-3', ok({ waiting: waitingOf(), log: logOf({ ...row, ...extra }) }), ok({ record: null }), rules);
    const plain = proofWith({});
    expect(plain).toMatchObject({ kind: 'relayed', settled: true, decider: 'coordinator' });
    expect(plain).not.toHaveProperty('relayedBy');
    expect(proofWith({ relayed_by: 'session-2' })).toEqual({ ...plain, relayedBy: 'session-2' });
    for (const name of ['Owner', 'two words', '', 7, null]) expect(proofWith({ relayed_by: name })).toEqual(plain);
  });
});

describe('the states that stop decide', () => {
  it('lets an open request go on', () => {
    expect(requireOpen({ kind: 'open' }, 'D-3').ok).toBe(true);
  });

  it('exits 2 for an unknown number', () => {
    const error = errorOf(requireOpen({ kind: 'unknown' }, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('D-3');
  });

  it('exits 1 for a closed number and names the date', () => {
    const error = errorOf(requireOpen({ kind: 'closed', date: '2030-01-02' }, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('2030-01-02');
  });

  it('shows a stored date through the echo rule: clean and cut', () => {
    const date = `${ESCAPE}[31mEVIL${'x'.repeat(100)}`;
    const message = errorOf(requireOpen({ kind: 'closed', date }, 'D-3')).message;
    expect(message).not.toContain(ESCAPE);
    expect(message).not.toContain('x'.repeat(60));
  });

  it.each(Object.values(requestDeciders))('names the decider %s of a closed number, and says that the decider has no owner authority', (decider) => {
    const error = errorOf(requireOpen({ kind: 'closed', date: '2030-01-02', decider }, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`decided by the "${decider}"`);
    expect(error.message).toContain(`no ${roles.owner} authority`);
  });

  it('says that the closed number holds an owner answer that the coordinator relayed, with no owner proof, and keeps the remedy to add a new request', () => {
    const state = { kind: 'closed', date: '2030-01-02', decider: requestDeciders.coordinator, relayed: true } as const;
    const error = errorOf(requireOpen(state, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(relayedMarker);
    expect(error.message).toContain('2030-01-02');
    expect(error.hint).toContain(commandText(commandLines.requestAdd));
  });

  it('says that a closed number holds a passed-on answer with no owner proof, and names no decider', () => {
    const error = errorOf(requireOpen({ kind: 'closed', date: '2030-01-02', passedOn: true }, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('request "D-3" is closed ("2030-01-02"), owner answer, passed on, caller not checked, no owner proof');
    expect(error.hint).toBe('Add a new request with "factory request add".');
  });

  it('names no decider for a closed number that holds none', () => {
    expect(errorOf(requireOpen({ kind: 'closed', date: '2030-01-02' }, 'D-3')).message).not.toContain('decided by');
  });

  it('gives no pass to an answered row: the store read is the next step', () => {
    const state = { kind: 'answered', date: '2030-01-02', request: null } as const;
    expect(exitCodeOf[errorOf(requireOpen(state, 'D-3')).kind]).toBe(1);
  });
});

describe('the chosen option', () => {
  it('gives the option of the request', () => {
    expect(unwrap(chosenOptionOf(strictOf(), 'b'))).toEqual({ key: 'b', text: 'Use Postgres.' });
  });

  it('exits 2 for an option that the request does not have, and names the options', () => {
    const error = errorOf(chosenOptionOf(strictOf(), 'c'));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('a, b');
  });

  it('shows a typed key through the echo rule', () => {
    const error = errorOf(chosenOptionOf(strictOf(), `${ESCAPE}[31m${'y'.repeat(100)}`));
    expect(error.message).not.toContain(ESCAPE);
    expect(error.message).not.toContain('y'.repeat(60));
  });
});

describe('the recheck under the lock', () => {
  const hashNow = strictOf().hash;

  it('gives the request again when nothing changed', () => {
    const request = unwrap(recheckRequest(waitingOf(entry()), logOf(), 'D-3', hashNow));
    expect(request.hash).toBe(hashNow);
    expect(request.canonical).toBe(strictOf().canonical);
  });

  it('exits 1 when the hash is not equal: the request changed after the prompt', () => {
    const error = errorOf(recheckRequest(waitingOf(entry({ question: 'Another question?' })), logOf(), 'D-3', hashNow));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed after the prompt');
  });

  it('exits 1 when the group changes after the prompt, because the hash covers the whole row', () => {
    const six = { opened_at: '2030-01-02T10:11:12.345Z', group: 'now' };
    const shown = strictOf(six).hash;
    expect(unwrap(recheckRequest(waitingOf(entry(six)), logOf(), 'D-3', shown)).hash).toBe(shown);
    const error = errorOf(recheckRequest(waitingOf(entry({ ...six, group: 'later' })), logOf(), 'D-3', shown));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed after the prompt');
  });

  it('exits 1 when a moved separator or one more option changes the hash', () => {
    const more = entry({ options: [...(entry()['options'] as unknown[]), { key: 'c', text: 'Use a file.' }] });
    expect(exitCodeOf[errorOf(recheckRequest(waitingOf(more), logOf(), 'D-3', hashNow)).kind]).toBe(1);
  });

  it('exits 1 when the request is closed or answered after the prompt', () => {
    const row = { item: 'D-3: Which database?', decision: 'a', date: '2030-01-02', by: 'owner' };
    for (const [waiting, log] of [
      [waitingOf(), logOf()],
      [waitingOf(), logOf({ item: 'D-3: t', decision: 'closed', date: '2030-01-02' })],
      [waitingOf(), logOf(row)],
    ] as const) {
      const error = errorOf(recheckRequest(waiting, log, 'D-3', hashNow));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('changed after the prompt');
    }
  });

  it('exits 1 and names both files when the number is in both', () => {
    const row = { item: 'D-3: Which database?', decision: 'a', date: '2030-01-02' };
    const error = errorOf(recheckRequest(waitingOf(entry()), logOf(row), 'D-3', hashNow));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.decisionLog);
  });

  it('runs the strict read again: an entry that breaks a rule exits 1 and names the waiting file', () => {
    const error = errorOf(recheckRequest(waitingOf(entry({ title: `Which${ZERO_WIDTH_SPACE}?` })), logOf(), 'D-3', hashNow));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
  });

  it('gives a remedy line that names the decide command', () => {
    const error = errorOf(recheckRequest(waitingOf(entry({ title: 'Changed' })), logOf(), 'D-3', hashNow));
    expect(error.hint ?? '').toContain(commandText('decide'));
  });
});

describe('the room of the decision log', () => {
  it('accepts a text of exactly the cap in bytes', () => {
    expect(requireLogRoom('x'.repeat(maxFileBytes)).ok).toBe(true);
  });

  it('exits 1, names the file and the cap, and says not to remove rows, for a text over the cap', () => {
    const error = errorOf(requireLogRoom('x'.repeat(maxFileBytes + 1)));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.decisionLog);
    expect(error.message).toContain(String(maxFileBytes));
    expect(error.hint ?? '').toMatch(/do not remove rows/i);
  });

  it('counts bytes, not characters', () => {
    const twoBytes = 'é'.repeat(maxFileBytes / 2 + 1);
    expect(twoBytes.length).toBeLessThan(maxFileBytes);
    expect(exitCodeOf[errorOf(requireLogRoom(twoBytes)).kind]).toBe(1);
  });
});

describe('the note', () => {
  it('gives a note of one line as typed, with no trim', () => {
    expect(unwrap(checkNote(' Cheaper to run. '))).toBe(' Cheaper to run. ');
    expect(unwrap(checkNote('x'))).toBe('x');
    expect(unwrap(checkNote('é'.repeat(500)))).toHaveLength(500);
  });

  const BAD = [
    ['no text', ''],
    ['only spaces', '   '],
    ['more than 500 characters', 'x'.repeat(501)],
    ['a line break', 'one\ntwo'],
    ['a carriage return', 'one\rtwo'],
    ['a tab', 'one\ttwo'],
    ['a control character', `one${at(7)}two`],
    ['a line separator', `one${LINE_SEPARATOR}two`],
    ['a mark of text direction', `one${BIDI_OVERRIDE}two`],
    ['a zero width space', `one${ZERO_WIDTH_SPACE}two`],
    ['a tag character', `one${TAG_LETTER}two`],
    ['an escape', `${ESCAPE}[31mred`],
  ] as const;

  it.each(BAD)('exits 2 for a note with %s', (_name, text) => {
    const error = errorOf(checkNote(text));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).not.toContain(ESCAPE);
  });
});

describe('the log row of an owner answer', () => {
  const request = strictOf();

  it('holds item, decision, date, by and request, and no other key', () => {
    const row = unwrap(decideLogRow(request, 'b', '2030-01-02'));
    expect(Object.keys(row).sort()).toEqual(['by', 'date', 'decision', 'item', 'request']);
    expect(row['decision']).toBe('b');
    expect(row['date']).toBe('2030-01-02');
    expect(row['by']).toBe('owner');
    expect(row['item']).toBe('D-3: Which database?');
  });

  it('puts the canonical text in request exactly as the hash covers it', () => {
    const row = unwrap(decideLogRow(request, 'a', '2030-01-02'));
    expect(row['request']).toBe(request.canonical);
    expect(row['request']).toBe(canonicalOf(entry()));
  });

  it('lets a consumer hash the stored text with no other step and get the hash of the request', () => {
    const row = unwrap(decideLogRow(request, 'a', '2030-01-02'));
    expect(requestHashOf(String(row['request']))).toBe(request.hash);
  });

  it('gives a different hash for a row text that was edited', () => {
    const row = unwrap(decideLogRow(request, 'a', '2030-01-02'));
    const edited = String(row['request']).replace('SQLite', 'Oracle');
    expect(requestHashOf(edited)).not.toBe(request.hash);
  });

  it('reads back as an answered row with the same request text, through the file readers', () => {
    const row = unwrap(decideLogRow(request, 'a', '2030-01-02'));
    const log = logOf(row);
    expect(log.rows[0]?.id).toBe('D-3');
    expect(unwrap(requestStateOf(waitingOf(), log, 'D-3'))).toEqual({ kind: 'answered', date: '2030-01-02', request: request.canonical });
  });

  it('exits 1 for an option that the request does not have', () => {
    expect(exitCodeOf[errorOf(decideLogRow(request, 'zzz', '2030-01-02')).kind]).toBe(1);
  });

  it.each(['2030-1-2', '2030-01-02T10:00:00Z', '', 'today'])('exits 1 for the date %j', (date) => {
    expect(exitCodeOf[errorOf(decideLogRow(request, 'a', date)).kind]).toBe(1);
  });
});

describe('the request block', () => {
  /** The block lines without the mark, after a check that every line starts with it and stays inside the width. */
  const blockOf = (...args: Parameters<typeof requestBlockLines>): readonly string[] => {
    const lines = requestBlockLines(...args);
    expect(lines.every((line) => line.startsWith(BLOCK_MARK) && line.length <= maxDisplayWidth)).toBe(true);
    return lines.map((line) => line.slice(BLOCK_MARK.length));
  };

  const sectionOf = (lines: readonly string[], label: string, next: string): string => {
    const start = lines.findIndex((line) => line.startsWith(label));
    const end = lines.findIndex((line, index) => index > start && line.startsWith(next));
    return lines
      .slice(start, end === -1 ? undefined : end)
      .map((line) => line.slice(label.length))
      .join('');
  };

  it('shows the number, the title, the question, every option and the note', () => {
    const lines = blockOf(strictOf(), 'a', 'Cheaper to run.');
    expect(lines[0]).toBe('Decision D-3');
    expect(lines).toContain('Title:    Which database?');
    expect(lines).toContain('Question: Which database do we use for the queue?');
    expect(lines).toContain('Options:');
    expect(lines).toContain('  a (recommended) (chosen): Use SQLite.');
    expect(lines).toContain('  b: Use Postgres.');
    expect(lines).toContain('Note:     Cheaper to run.');
  });

  it('shows the open time and the group between the question and the options when the row holds them', () => {
    const lines = blockOf(strictOf({ opened_at: '2030-01-02T10:11:12.345Z', group: 'later' }), 'a', null);
    expect(lines).toContain('Opened:   2030-01-02T10:11:12.345Z');
    expect(lines).toContain('Group:    later');
    const question = lines.findIndex((line) => line.startsWith('Question:'));
    expect(lines.slice(question + 1, lines.indexOf('Options:'))).toEqual(['Opened:   2030-01-02T10:11:12.345Z', 'Group:    later']);
  });

  it('shows the time of the last change after the open time, and shows no such line for a request that never changed', () => {
    const changed = blockOf(strictOf({ opened_at: '2030-01-02T10:11:12.345Z', changed_at: '2030-01-03T01:02:03.004Z', group: 'later' }), 'a', null);
    const opened = changed.indexOf('Opened:   2030-01-02T10:11:12.345Z');
    expect(changed.slice(opened, opened + 3)).toEqual(['Opened:   2030-01-02T10:11:12.345Z', 'Changed:  2030-01-03T01:02:03.004Z', 'Group:    later']);
    expect(blockOf(strictOf({ opened_at: '2030-01-02T10:11:12.345Z' }), 'a', null).some((line) => line.startsWith('Changed:'))).toBe(false);
  });

  it('shows the group alone and the open time alone when the row holds one of them', () => {
    const groupOnly = blockOf(strictOf({ group: 'now' }), 'a', null);
    expect(groupOnly).toContain('Group:    now');
    expect(groupOnly.some((line) => line.startsWith('Opened:'))).toBe(false);
    const openedOnly = blockOf(strictOf({ opened_at: '2030-01-02T10:11:12.345Z' }), 'a', null);
    expect(openedOnly).toContain('Opened:   2030-01-02T10:11:12.345Z');
    expect(openedOnly.some((line) => line.startsWith('Group:'))).toBe(false);
  });

  it('shows neither line for a row of four keys', () => {
    const lines = blockOf(strictOf(), 'a', null);
    expect(lines.some((line) => line.startsWith('Opened:') || line.startsWith('Group:'))).toBe(false);
  });

  it('shows every allowed request and option key with fixed labels and separate context columns', () => {
    const lines = blockOf(strictOf(CONTEXT), 'a', null);
    expect(lines).toEqual([
      'Decision D-3',
      'Title:    Which database?',
      'Question: Which database do we use for the queue?',
      'Opened:   2030-01-02T10:11:12.345Z',
      'Group:    later',
      'Kind:     command',
      'Field:    "Cost": Small',
      'Field:    "Scope": Queue only',
      'Doc:      docs/queue.md',
      'Doc:      docs/cost.md',
      'A doc is context. No file text, folder place or web page is part of the request or of the owner proof.',
      'Options:',
      '  a (recommended) (chosen): Use SQLite.',
      '    Why (a): Less work.',
      '  b: Use Postgres.',
      '    Why (b): More room.',
    ]);
    expect(lines.filter((line) => /^  \S/.test(line))).toEqual([
      '  a (recommended) (chosen): Use SQLite.', '  b: Use Postgres.',
    ]);
  });

  it('quotes field labels with the record escape, so label and text separators remain distinct', () => {
    const fields = [
      { label: 'A: B', text: 'C' },
      { label: 'A', text: 'B: C' },
      { label: '[<"quoted">]', text: 'Plain' },
    ];
    const lines = blockOf(strictOf({ fields }), 'a', null);
    expect(lines.filter((line) => line.startsWith('Field:'))).toEqual([
      'Field:    "A: B": C',
      'Field:    "A": B: C',
      'Field:    "\\u005b\\u003c\\\"quoted\\\"\\u003e\\u005d": Plain',
    ]);
  });

  it('wraps fields, doc paths and each why without a cut or an option column', () => {
    const label = 'l'.repeat(60);
    const text = 't'.repeat(200);
    const doc = `docs/${'d'.repeat(192)}.md`;
    const why = 'w'.repeat(200);
    const lines = blockOf(strictOf({ fields: [{ label, text }], docs: [doc], options: [{ key: 'a', text: 'Yes', why }] }), 'a', null);
    expect(sectionOf(lines, 'Field:    ', 'Doc:')).toBe(`${JSON.stringify(label)}: ${text}`);
    expect(sectionOf(lines, 'Doc:      ', 'A doc')).toBe(doc);
    expect(sectionOf(lines, '    Why (a): ', 'zzz-no-next')).toBe(why);
    expect(lines.filter((line) => /^  \S/.test(line))).toEqual(['  a (chosen): Yes']);
  });

  it('shows no context or doc notice for an old request', () => {
    const lines = blockOf(strictOf(), 'a', null);
    expect(lines).toEqual([
      'Decision D-3', 'Title:    Which database?', 'Question: Which database do we use for the queue?',
      'Options:', '  a (recommended) (chosen): Use SQLite.', '  b: Use Postgres.',
    ]);
  });

  it('marks the chosen option when it is not the recommended one', () => {
    const lines = blockOf(strictOf(), 'b', null);
    expect(lines).toContain('  a (recommended): Use SQLite.');
    expect(lines).toContain('  b (chosen): Use Postgres.');
  });

  it('shows no note line when there is no note', () => {
    expect(blockOf(strictOf(), 'a', null).some((line) => line.startsWith('Note:'))).toBe(false);
  });

  it('wraps a question of 500 characters and cuts no text', () => {
    const question = Array.from({ length: 500 }, (_, index) => String.fromCharCode(97 + (index % 26))).join('');
    const lines = blockOf(strictOf({ question }), 'a', null);
    const shown = lines.slice(lines.findIndex((line) => line.startsWith('Question:')), lines.indexOf('Options:'));
    expect(shown.length).toBeGreaterThan(1);
    expect(shown.map((line) => line.slice('Question: '.length)).join('')).toBe(question);
  });

  it('wraps a title, an option text and a note at the width and cuts no text', () => {
    const title = 'T'.repeat(100);
    const text = 'o'.repeat(200);
    const note = 'n'.repeat(500);
    const request = strictOf({ title, options: [{ key: 'a', text }, { key: 'b', text: 'short' }] });
    const lines = blockOf(request, 'a', note);
    expect(sectionOf(lines, 'Title:    ', 'Question:')).toBe(title);
    expect(sectionOf(lines, 'Note:     ', 'zzz-no-next')).toBe(note);
    const first = lines.findIndex((line) => line.startsWith('  a (chosen): '));
    const second = lines.findIndex((line) => line.startsWith('  b: '));
    const prefix = '  a (chosen): ';
    expect(
      lines
        .slice(first, second)
        .map((line) => line.slice(prefix.length))
        .join(''),
    ).toBe(text);
  });

  it('wraps at the width also for the longest option key and both marks', () => {
    const key = 'k'.repeat(40);
    const text = 'z'.repeat(200);
    const request = strictOf({ options: [{ key, text, rec: true }] });
    const lines = blockOf(request, key, null);
    expect(lines.join('').split('z').length - 1).toBe(200);
  });

  it('marks every line, so a text that looks like an option line cannot pass for one in a narrow terminal', () => {
    const terminalWidth = 80;
    const fake = '  b (chosen): Use Postgres.';
    const question = `${'x'.repeat(terminalWidth - BLOCK_MARK.length - 'Question: '.length)}${fake}`;
    const lines = requestBlockLines(strictOf({ question }), 'a', null);
    const shown = lines.flatMap((line) => line.match(new RegExp(`.{1,${terminalWidth}}`, 'g')) ?? []);
    expect(shown).toContain(fake);
    expect(lines.every((line) => line.startsWith(BLOCK_MARK))).toBe(true);
    expect(shown.filter((line) => line.startsWith(BLOCK_MARK) && line.includes('(chosen)'))).toEqual([`${BLOCK_MARK}  a (recommended) (chosen): Use SQLite.`]);
  });
});
