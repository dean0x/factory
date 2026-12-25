import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkNote,
  chosenOptionOf,
  decideLogRow,
  recheckRequest,
  requestStateOf,
  requireLogRoom,
  requireOpen,
  strictRequestOf,
  type DecideRequest,
} from '../../src/board/decide.js';
import { parseDecisionLog, parseWaiting, type DecisionLogDoc, type WaitingDoc } from '../../src/board/files.js';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import { canonicalRequestText } from '../../src/core/request-text.js';
import { commandLines, commandText, files, maxFileBytes } from '../../src/names.js';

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

const AT = '2030-01-02T10:11:12.345Z';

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
  it('gives the request and its canonical text, with the stored strings as they are', () => {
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
  });

  it('gives one canonical text, whatever the order of the keys', () => {
    const reordered = { options: entry().options, question: entry().question, title: entry().title, id: 'D-3' };
    expect(unwrap(strictRequestOf(waitingOf(reordered), 'D-3')).canonical).toBe(strictOf().canonical);
  });

  it('accepts one option, nine options and a rec mark of false', () => {
    const nine = Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, text: `Option ${index}` }));
    expect(strictOf({ options: [{ key: 'a', text: 'Only.' }] }).options).toHaveLength(1);
    expect(strictOf({ options: nine }).options).toHaveLength(9);
    expect(strictOf({ options: [{ key: 'a', text: 'One.', rec: false }] }).options).toEqual([{ key: 'a', text: 'One.' }]);
  });

  const OPENED_AT = '2030-01-02T10:11:12.345Z';

  it('keeps the canonical text of a row of four keys, and gives no open time and no group', () => {
    const request = strictOf();
    expect(request.openedAt).toBeNull();
    expect(request.group).toBeNull();
    expect(request.canonical).toBe(
      '{"request":{"id":"D-3","options":[{"key":"a","rec":true,"text":"Use SQLite."},{"key":"b","text":"Use Postgres."}],"question":"Which database do we use for the queue?","title":"Which database?"},"tag":"factory.decision-request","version":1}',
    );
  });

  it('gives the open time and the group of a row of six keys, and covers the whole row', () => {
    const six = entry({ opened_at: OPENED_AT, group: 'later' });
    const request = unwrap(strictRequestOf(waitingOf(six), 'D-3'));
    expect(request.openedAt).toBe(OPENED_AT);
    expect(request.group).toBe('later');
    expect(request.canonical).toBe(canonicalOf(six));
    expect(request.canonical).toContain(`"opened_at":"${OPENED_AT}"`);
    expect(request.canonical).not.toBe(strictOf().canonical);
  });

  it('covers the change time, and gives null for a row with no such key', () => {
    const request = strictOf({ changed_at: OPENED_AT });
    expect(request.changedAt).toBe(OPENED_AT);
    expect(request.canonical).toContain(`"changed_at":"${OPENED_AT}"`);
    expect(request.canonical).not.toBe(strictOf({ changed_at: '2030-01-02T10:11:12.346Z' }).canonical);
    expect(strictOf().changedAt).toBeNull();
  });

  it.each(['2030-01-02', '2030-01-02T10:11:12Z', 5, null])('refuses the change time %j with exit 1, also next to a valid open time', (changedAt) => {
    const error = errorOf(strictRequestOf(waitingOf(entry({ opened_at: OPENED_AT, changed_at: changedAt })), 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('waiting.json: D-3 has the key "changed_at" with a value that is not an exact ISO time in UTC');
    expect(error.hint).toContain('Restore the entry in waiting.json');
  });

  it('keeps the whole entry of an open request of version 0.7.0', () => {
    const text = readFileSync(join(__dirname, '../fixtures/waiting-0.7.0.json'), 'utf8');
    const request = unwrap(strictRequestOf(unwrap(parseWaiting(text)), 'D-1'));
    const { items } = JSON.parse(text) as { items: readonly Entry[] };
    expect(JSON.parse(request.canonical)).toEqual({ tag: 'factory.decision-request', version: 1, request: items.find(({ id }) => id === 'D-1') });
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

  it('keeps ordered fields, docs and each why as stored, and covers the whole entry', () => {
    const stored = entry(CONTEXT);
    const before = JSON.stringify(stored);
    const request = unwrap(strictRequestOf(waitingOf(stored), 'D-3'));
    expect(request).toMatchObject({ kind: 'command', fields: CONTEXT['fields'], docs: CONTEXT['docs'], options: CONTEXT['options'] });
    expect(request.canonical).toBe(canonicalOf(stored));
    expect(JSON.stringify(stored)).toBe(before);
  });

  it('reads a web link and a folder link by the form alone, and covers the stored text', () => {
    const docs = ['guides:plan.md', 'https://example.test/a?b=1#c', 'docs/plan.md'];
    const request = strictOf({ docs });
    expect(request.docs).toEqual(docs);
    expect(request.canonical).toContain('"docs":["guides:plan.md","https://example.test/a?b=1#c","docs/plan.md"]');
    expect(request.canonical).not.toBe(strictOf({ docs: ['guides:plan.md', 'https://example.test/a?b=1#d', 'docs/plan.md'] }).canonical);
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
  ] as const)('refuses a changed %s', (_key, change) => {
    const original = strictOf(CONTEXT);
    const error = errorOf(recheckRequest(waitingOf(entry({ ...CONTEXT, ...change })), logOf(), original));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed while this command ran');
  });

  it('keeps the whole canonical text in the log row', () => {
    const row = unwrap(decideLogRow(strictOf(CONTEXT), { option: 'a', givenBy: null, note: null, at: AT }));
    expect(row['request']).toBe(canonicalOf(entry(CONTEXT)));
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

  it('is closed, with the date, for a plain row', () => {
    expect(unwrap(requestStateOf(waitingOf(), logOf(ROW), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02' });
  });

  it.each([
    ['a name', { given_by: 'Ada' }], ['a decider', { decider: 'delegate' }], ['an unknown decider', { decider: 5 }],
    ['by and the request text', { by: 'owner', request: 'the text of the row' }], ['a relay mark', { decider: 'coordinator', relayed: 'x' }],
    ['the passed-on key', { passed_on: 'x', relayed_by: 'session-2' }], ['every key of an earlier version', { by: 'owner', decider: 'x', relayed: 'x', passed_on: 'x' }],
  ])('is closed, with the date, for a row that has %s', (_name, keys) => {
    expect(unwrap(requestStateOf(waitingOf(), logOf({ ...ROW, ...keys }), 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02' });
  });

  it('has a null date for a row with no date text', () => {
    const row = { item: 'D-3: t', decision: 'a', date: 5 };
    expect(unwrap(requestStateOf(waitingOf(), logOf(row), 'D-3'))).toEqual({ kind: 'closed', date: null });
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

describe('the states that stop decide', () => {
  it('lets an open request go on', () => {
    expect(requireOpen({ kind: 'open' }, 'D-3').ok).toBe(true);
  });

  it('exits 2 for an unknown number', () => {
    const error = errorOf(requireOpen({ kind: 'unknown' }, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('D-3');
  });

  it('exits 2 for a closed number and names the date and the read command', () => {
    const error = errorOf(requireOpen({ kind: 'closed', date: '2030-01-02' }, 'D-3'));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toBe('request "D-3" is closed ("2030-01-02")');
    expect(error.hint).toContain('factory decide read D-3');
  });

  it('shows a stored date through the echo rule: clean and cut', () => {
    const date = `${ESCAPE}[31mEVIL${'x'.repeat(100)}`;
    const message = errorOf(requireOpen({ kind: 'closed', date }, 'D-3')).message;
    expect(message).not.toContain(ESCAPE);
    expect(message).not.toContain('x'.repeat(60));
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
  const read = strictOf();

  it('gives the request again when nothing changed', () => {
    expect(unwrap(recheckRequest(waitingOf(entry()), logOf(), read))).toEqual(read);
  });

  it('exits 1 when the text is not equal', () => {
    const error = errorOf(recheckRequest(waitingOf(entry({ question: 'Another question?' })), logOf(), read));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed while this command ran');
  });

  it('exits 1 when the group changes, because the text covers the whole row', () => {
    const six = { opened_at: '2030-01-02T10:11:12.345Z', group: 'now' };
    const shown = strictOf(six);
    expect(unwrap(recheckRequest(waitingOf(entry(six)), logOf(), shown))).toEqual(shown);
    const error = errorOf(recheckRequest(waitingOf(entry({ ...six, group: 'later' })), logOf(), shown));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed while this command ran');
  });

  it('exits 1 when the request has one more option', () => {
    const more = entry({ options: [...(entry()['options'] as unknown[]), { key: 'c', text: 'Use a file.' }] });
    expect(exitCodeOf[errorOf(recheckRequest(waitingOf(more), logOf(), read)).kind]).toBe(1);
  });

  it('exits 2 when the request is gone or closed', () => {
    for (const log of [logOf(), logOf({ item: 'D-3: t', decision: 'closed', date: '2030-01-02' })]) {
      expect(exitCodeOf[errorOf(recheckRequest(waitingOf(), log, read)).kind]).toBe(2);
    }
  });

  it('exits 1 and names both files when the number is in both', () => {
    const row = { item: 'D-3: Which database?', decision: 'a', date: '2030-01-02' };
    const error = errorOf(recheckRequest(waitingOf(entry()), logOf(row), read));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.decisionLog);
  });

  it('runs the strict read again: an entry that breaks a rule exits 1 and names the waiting file', () => {
    const error = errorOf(recheckRequest(waitingOf(entry({ title: `Which${ZERO_WIDTH_SPACE}?` })), logOf(), read));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(files.waiting);
  });

  it('gives a remedy line that names the decide command', () => {
    const error = errorOf(recheckRequest(waitingOf(entry({ title: 'Changed' })), logOf(), read));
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

describe('the log row of an answer', () => {
  const request = strictOf();
  const ANSWER = { option: 'b', givenBy: null, note: null, at: AT };

  it('holds item, decision, date, at and request, and no other key, when no one stated a name or a note', () => {
    expect(unwrap(decideLogRow(request, ANSWER))).toEqual({
      item: 'D-3: Which database?', decision: 'b', date: '2030-01-02', at: AT, request: canonicalOf(entry()),
    });
  });

  it('adds the name and the note', () => {
    expect(unwrap(decideLogRow(request, { ...ANSWER, givenBy: 'Ada', note: 'It is small.' }))).toMatchObject({ given_by: 'Ada', note: 'It is small.' });
  });

  it('reads back as a closed row, through the file readers', () => {
    const log = logOf(unwrap(decideLogRow(request, ANSWER)));
    expect(log.rows[0]?.id).toBe('D-3');
    expect(unwrap(requestStateOf(waitingOf(), log, 'D-3'))).toEqual({ kind: 'closed', date: '2030-01-02' });
  });

  it('exits 1 for an option that the request does not have', () => {
    expect(exitCodeOf[errorOf(decideLogRow(request, { ...ANSWER, option: 'zzz' })).kind]).toBe(1);
  });

  it.each(['2030-01-02', '2030-01-02T10:00:00Z', '', 'today'])('exits 1 for the time %j', (time) => {
    expect(exitCodeOf[errorOf(decideLogRow(request, { ...ANSWER, at: time })).kind]).toBe(1);
  });
});
