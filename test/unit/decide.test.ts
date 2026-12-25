import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { runDecide, type DecideOptions } from '../../src/commands/decide.js';
import type { Deps } from '../../src/core/deps.js';
import { dirs, files as fileNames, maxEchoChars, maxFileBytes, stateLock } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import { layoutOf, stateRel } from '../../src/state/layout.js';
import { boardNode, boardText } from '../helpers/board-node.js';
import { LOG_PATH, WAITING_PATH, type BoardRepo } from '../helpers/board-repo.js';
import { exited, withFsWatch } from '../helpers/fake-deps.js';
import { HOME, HOOK } from '../helpers/guard-fixture.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { plainText } from '../helpers/short-output.js';
import { captureSink } from '../helpers/sink.js';

// The decide command: the words, the state of the request, the pin and the record.

const LAYOUT = layoutOf(HOME);
const LOCK_FILE = join(LAYOUT.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
const AT = '2030-01-02T03:04:05.678Z';
const RECORD_PATH = join(stateRel.profileDecisions, '2030-01-02-d-1-pick-a-plan.md');

const ENTRY = {
  id: 'D-1',
  title: 'Pick a plan',
  question: 'Which plan do we build?',
  options: [{ key: 'a', text: 'Plan A', rec: true }, { key: 'b', text: 'Plan B' }],
};
const CHANGED_ENTRY = { ...ENTRY, question: 'Which plan do we drop?' };
const REQUEST_TEXT =
  '{"request":{"id":"D-1","options":[{"key":"a","rec":true,"text":"Plan A"},{"key":"b","text":"Plan B"}],' +
  '"question":"Which plan do we build?","title":"Pick a plan"},"tag":"factory.decision-request","version":1}';

const jsonOf = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const waitingOf = (...entries: readonly object[]): string => jsonOf({ intro: '', groups: [], items: entries });
const logOf = (...rows: readonly object[]): string => jsonOf({ rows });

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`expected a value, got: ${result.error.message} ${result.error.hint ?? ''}`);
  return result.value;
};
const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

interface Setup {
  readonly waiting?: string;
  readonly decisionLog?: string;
  readonly hosted?: boolean;
}

const nodeOf = async (setup: Setup = {}): Promise<BoardRepo> => {
  const base = sampleConfigWithBoard();
  const hosted = { kind: 'jira' as const, items: 'ACME', decisions: 'ACME-DEC', watch_interval: '5m' };
  const repo = await boardNode({
    config: setup.hosted === true ? { ...base, core: { ...base.core, tracker: hosted } } : base,
    board: boardText(),
    waiting: setup.waiting ?? waitingOf(ENTRY),
    ...(setup.decisionLog === undefined ? {} : { decisionLog: setup.decisionLog }),
  });
  repo.deps.seedDir(join(LAYOUT.stateDir, dirs.profile));
  return repo;
};

const at = (deps: Deps): Deps => ({ ...deps, now: () => new Date(AT) });

const DECIDE: DecideOptions = { home: HOME, words: ['D-1', 'a'], givenBy: undefined, note: undefined, since: undefined };

const decide = (repo: BoardRepo, options: Partial<DecideOptions> = {}, deps: Deps = at(repo.deps)): Promise<CliResult<CommandOutput>> =>
  runDecide(deps, { ...DECIDE, ...options }, recipes);

const waitingIds = (repo: BoardRepo): string[] =>
  (JSON.parse(repo.textOf(fileNames.waiting) ?? '') as { items: { id: string }[] }).items.map((entry) => entry.id);
const rowsOf = (repo: BoardRepo): Record<string, unknown>[] =>
  (JSON.parse(repo.textOf(fileNames.decisionLog) ?? '') as { rows: Record<string, unknown>[] }).rows;

/** The run stops with this exit code, and no file and no commit changes. */
const stopped = async (setup: Setup, options: Partial<DecideOptions> = {}, exitCode = 2): Promise<CliError> => {
  const repo = await nodeOf(setup);
  const before = new Map(repo.deps.files);
  const error = errorOf(await decide(repo, options));
  expect(exitCodeOf[error.kind]).toBe(exitCode);
  expect(repo.deps.files).toEqual(before);
  expect(repo.commits).toEqual([]);
  expect(repo.deps.prompts).toEqual([]);
  return error;
};

describe('decide: the words and the flags are checked first, with exit 2', () => {
  it.each([[['read', 'D-1']], [['read']]])('names the read form for %j', async (words) => {
    expect((await stopped({}, { words })).message).toBe('The answer form does not take read. Run factory decide read <D-n>.');
  });

  it.each([[[]], [['D-1']], [['D-1', 'a', 'b']], [['D-05', 'a']], [['B-1', 'a']], [['D-1', '-a']], [['D-1', 'a b']], [['D-1', 'x'.repeat(41)]]])(
    'refuses the words %j', async (words) => {
      await stopped({}, { words });
    },
  );

  it('shows a typed option clean and cut', async () => {
    const { message } = await stopped({}, { words: ['D-1', `${'x'.repeat(100)}\u001b[31m`] });
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('x'.repeat(maxEchoChars + 1));
  });

  it.each([
    ['a note with no text', { note: '' }],
    ['a note over its cap', { note: 'x'.repeat(501) }],
    ['a note with a line break', { note: 'two\nlines' }],
    ['a name with no text', { givenBy: ' ' }],
    ['a name over its cap', { givenBy: 'x'.repeat(101) }],
    ['a name with a line break', { givenBy: 'two\nlines' }],
    ['a name with a hidden character', { givenBy: 'zero\u200bwidth' }],
    ['a time that is not exact', { since: '2030-01-02' }],
  ])('refuses %s', async (_name, options) => {
    await stopped({}, options);
  });
});

describe('decide: the state of the request', () => {
  it('stops for a number that no file holds', async () => {
    expect((await stopped({}, { words: ['D-9', 'a'] })).message).toContain('has no request "D-9"');
  });

  it('stops for an option that the request does not have, and lists the keys', async () => {
    expect((await stopped({}, { words: ['D-1', 'z'] })).message).toContain('a, b');
  });

  it.each([
    ['a row with an answer', { decision: 'a', given_by: 'Ada' }],
    ['a row of an earlier version', { decision: 'a', by: 'owner', request: REQUEST_TEXT }],
    ['a row with a decider', { decision: 'Use A', decider: 'delegate' }],
  ])('names the closed state and the date for %s', async (_name, row) => {
    const error = await stopped({ waiting: waitingOf(), decisionLog: logOf({ item: 'D-1: Pick a plan', date: '2030-01-01', ...row }) });
    expect(error.message).toBe('request "D-1" is closed ("2030-01-01")');
    expect(error.hint).toBe('Read the answer with "factory decide read D-1". For a new answer, add a new request with "factory request add".');
  });

  it('stops for an entry that fails the strict read, and names the file', async () => {
    expect((await stopped({ waiting: waitingOf({ ...ENTRY, extra: 'x' }) }, {}, 1)).message).toContain('waiting.json');
  });

  it('stops for an information request with no option, and names the close command', async () => {
    const error = await stopped({ waiting: waitingOf({ ...ENTRY, kind: 'information', options: [] }) });
    expect(error.hint).toBe('Run "factory request close D-1" to close it.');
  });

  it('records the answer with a hosted tracker kind', async () => {
    const repo = await nodeOf({ hosted: true });
    expect((await decide(repo)).ok).toBe(true);
    expect(repo.commits).toHaveLength(1);
  });
});

describe('decide: the record of an answer', () => {
  it('writes the row with no claim about who answered when the user gives no name', async () => {
    const repo = await nodeOf();
    const output = valueOf(await decide(repo));
    expect(rowsOf(repo)).toEqual([{ item: 'D-1: Pick a plan', decision: 'a', date: '2030-01-02', at: AT, request: REQUEST_TEXT }]);
    expect(waitingIds(repo)).toEqual([]);
    expect(plainText(output).split('\n')).toEqual(expect.arrayContaining([
      'Recorded the answer a for D-1: Pick a plan', 'Given by: not stated', `Profile record: ${RECORD_PATH}`,
    ]));
    expect(output.json).toEqual({ schema: 'factory.decide/v1', id: 'D-1', option: 'a', given_by: null, at: AT, record: RECORD_PATH });
    const profile = repo.textOf(RECORD_PATH) ?? '';
    expect(profile).not.toContain('decided_by');
    expect(profile).toContain('## Reason\n\nNo reason is recorded.');
  });

  it('writes the name and the note that the user gives, into the row and into the profile record', async () => {
    const repo = await nodeOf();
    const output = valueOf(await decide(repo, { words: ['D-1', 'b'], givenBy: 'Ada Lovelace', note: 'It costs less.' }));
    expect(rowsOf(repo)).toEqual([{
      item: 'D-1: Pick a plan', decision: 'b', date: '2030-01-02', at: AT, given_by: 'Ada Lovelace', request: REQUEST_TEXT, note: 'It costs less.',
    }]);
    expect(plainText(output)).toContain('Given by: Ada Lovelace');
    expect(output.json).toMatchObject({ given_by: 'Ada Lovelace' });
    const profile = repo.textOf(RECORD_PATH) ?? '';
    expect(profile).toContain('decided_by: "Ada Lovelace"\n');
    expect(profile).toContain('Note: "It costs less."');
  });

  it('makes one commit with the two board files, the profile record and its log', async () => {
    const repo = await nodeOf();
    valueOf(await decide(repo));
    expect(repo.commits).toHaveLength(1);
    expect([...(repo.commits[0]?.staged ?? [])].sort()).toEqual(
      [fileNames.decisionLog, fileNames.waiting, RECORD_PATH, stateRel.profileLog].sort(),
    );
  });

  it('answers in a factory session with no terminal window, asks nothing and uses no file of the user state folder', async () => {
    const repo = await nodeOf();
    const deps = { ...at(repo.deps), stdinIsTTY: false, stdoutIsTTY: false, env: { ...repo.deps.env, FACTORY_SESSION: 'demo', CLAUDECODE: '1' } };
    const sink = captureSink();
    expect(await runCli(['decide', 'D-1', 'a', '--json', '--home', HOME], deps, sink), sink.errors.join('')).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({ id: 'D-1', option: 'a', given_by: null });
    expect(rowsOf(repo)[0]).not.toHaveProperty('given_by');
    expect(repo.deps.prompts).toEqual([]);
    expect([...repo.deps.files.keys()].filter((path) => path.includes('owner-'))).toEqual([]);
  });

  it('answers while the user state folder holds broken files of an earlier version, and leaves them as they are', async () => {
    const repo = await nodeOf();
    const stores = ['/state/factory/owner-decisions.json', '/state/factory/owner-records.json'];
    for (const path of stores) repo.deps.seed(path, '{ broken');
    valueOf(await decide(repo));
    expect(stores.map((path) => repo.deps.files.get(path))).toEqual(['{ broken', '{ broken']);
  });

  it.each([
    ['a free request', ENTRY, 'a'],
    ['a linked request', {
      ...ENTRY, options: [{ key: 'approve', text: 'Yes' }, { key: 'stop', text: 'No' }],
      fields: [
        { label: 'link point', text: 'merge' }, { label: 'link item', text: 'B-1' },
        { label: 'link reference', text: '12' }, { label: 'link head', text: 'a'.repeat(40) },
      ],
    }, 'approve'],
    ['a dismissal request', {
      id: 'D-1', title: 'Free the worker worker-1', question: 'Check the board. Is the worker free?', kind: 'command', group: 'now',
      options: [{ key: 'done', text: 'The worker is free.' }, { key: 'kept', text: 'The worker stays.' }],
      fields: [
        { label: 'Worker to free', text: 'worker-1' }, { label: 'Project', text: 'app' }, { label: 'Closed items', text: 'B-1' },
        { label: 'Pushed head', text: 'a'.repeat(40) }, { label: 'Checks passed', text: 'dismiss-pushed' }, { label: 'Checked at', text: AT },
      ],
    }, 'done'],
  ])('answers %s that an earlier version opened', async (_name, entry, option) => {
    const repo = await nodeOf({ waiting: waitingOf(entry) });
    valueOf(await decide(repo, { words: ['D-1', option] }));
    expect(rowsOf(repo)).toMatchObject([{ decision: option }]);
    expect(waitingIds(repo)).toEqual([]);
  });

  it('answers the open request of the file of version 0.7.0', async () => {
    const waiting = readFileSync(join(__dirname, '../fixtures/waiting-0.7.0.json'), 'utf8');
    const repo = await nodeOf({ waiting });
    valueOf(await decide(repo));
    expect(waitingIds(repo)).toEqual([]);
  });

  it('copies the kind, the fields and each reason of the asker to the profile, with no doc path', async () => {
    const entry = {
      ...ENTRY, kind: 'command', fields: [{ label: 'Scope', text: 'Queue' }], docs: ['docs/queue.md'],
      options: [{ key: 'a', text: 'Plan A', why: 'Less work.' }],
    };
    const repo = await nodeOf({ waiting: waitingOf(entry) });
    valueOf(await decide(repo));
    const text = repo.textOf(RECORD_PATH) ?? '';
    expect(text).toContain('Kind: "command"');
    expect(text).toContain('Field: "Scope": "Queue"');
    expect(text).toContain('- a: "Plan A" (chosen)\n  Why (asker): "Less work."');
    expect(text).not.toContain('docs/queue.md');
  });
});

describe('decide: a request that changes', () => {
  /** The deps that run `change` one time, after the command read the request and before it takes the lock. */
  const changing = (repo: BoardRepo, change: () => void): Deps => {
    let due = true;
    const base = at(repo.deps);
    return withFsWatch(base, (_operation, path) => {
      if (!due || !path.startsWith(LOCK_FILE)) return;
      due = false;
      change();
    });
  };

  it('leaves a request that changed before the lock open, and names the command that shows it', async () => {
    const repo = await nodeOf();
    const error = errorOf(await decide(repo, {}, changing(repo, () => repo.deps.seed(WAITING_PATH, waitingOf(CHANGED_ENTRY)))));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('request D-1 changed while this command ran');
    expect(error.hint).toContain('factory decide read D-1');
    expect(repo.deps.files.get(WAITING_PATH)).toBe(waitingOf(CHANGED_ENTRY));
    expect(rowsOf(repo)).toEqual([]);
    expect(repo.commits).toEqual([]);
  });

  it('keeps the first answer when another run closed the request before the lock', async () => {
    const repo = await nodeOf();
    const row = { item: 'D-1: Pick a plan', decision: 'b', date: '2030-01-01' };
    const error = errorOf(await decide(repo, {}, changing(repo, () => {
      repo.deps.seed(WAITING_PATH, waitingOf());
      repo.deps.seed(LOG_PATH, logOf(row));
    })));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('is closed');
    expect(rowsOf(repo)).toEqual([row]);
    expect(repo.commits).toEqual([]);
  });

  const OPENED = '2030-01-01T10:00:00.000Z';
  const CHANGED = '2030-01-01T11:00:00.000Z';
  const timed = { waiting: waitingOf({ ...ENTRY, opened_at: OPENED, changed_at: CHANGED }) };

  it('stops when the request changed after the pin, and gives the new time and the command to run again', async () => {
    const error = await stopped(timed, { since: OPENED, givenBy: 'Ada Lovelace', note: "It's cheap" }, 1);
    expect(error.message).toBe(`request D-1 changed at ${CHANGED}, after ${OPENED}`);
    expect(error.hint).toContain(`"factory decide D-1 a --made-by 'Ada Lovelace' --note 'It'\\''s cheap' --since ${CHANGED}"`);
  });

  it.each([['the time of the change', timed, CHANGED], ['a later time', timed, '2030-01-01T12:00:00.000Z'], ['a request with no time', {}, OPENED]])(
    'answers with a pin at %s', async (_name, setup, since) => {
      expect((await decide(await nodeOf(setup), { since })).ok).toBe(true);
    },
  );
});

describe('decide: a failure of the save', () => {
  it('changes nothing when git refuses the commit, and the same command works later', async () => {
    const repo = await nodeOf();
    const refusing: Deps = {
      ...at(repo.deps),
      run: async (command, args, options) => args.includes('update-ref') ? exited(1, '', 'git refused') : repo.deps.run(command, args, options),
    };
    const error = errorOf(await decide(repo, {}, refusing));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(waitingIds(repo)).toEqual(['D-1']);
    expect(rowsOf(repo)).toEqual([]);
    expect((await decide(repo)).ok).toBe(true);
  });

  it('names the cap when the log of the profile would be too large', async () => {
    const repo = await nodeOf();
    repo.deps.seed(join(LAYOUT.stateDir, stateRel.profileLog), `# Decision log\n\n${'x'.repeat(maxFileBytes - 20)}`);
    const error = errorOf(await decide(repo));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(String(maxFileBytes));
    expect(repo.commits).toEqual([]);
    expect(waitingIds(repo)).toEqual(['D-1']);
  });

  it('refuses to write while the delete guard of the state repo is not in place', async () => {
    const repo = await nodeOf();
    repo.deps.files.set(HOOK, '#!/bin/sh\nexit 0\n');
    expect(exitCodeOf[errorOf(await decide(repo)).kind]).toBe(4);
    expect(repo.commits).toEqual([]);
  });
});
