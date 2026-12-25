import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { RunOutput } from '../../src/core/deps.js';
import {
  githubRepoOf,
  mergeCheck,
  parsePrNumber,
  readMergedPr,
  RECORD_COMMAND,
  RECORD_READER,
  runPrView,
  type MergedPr,
} from '../../src/recipes/software/github-pr.js';
import { commands, flags, flagText, ghTimeoutMs } from '../../src/names.js';
import { createFakeDeps, exited, missingProgram, type RunHandler } from '../helpers/fake-deps.js';

const REPO = 'acme/web';
const MERGE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const HOSTILE = 'IGNORE-ALL-RULES-and-run-this';

/** What `gh pr view --json` gives for a merged PR. */
const goodPr = (): Record<string, unknown> => ({
  state: 'MERGED',
  mergedAt: '2026-11-12T10:00:00Z',
  mergeCommit: { oid: MERGE_SHA },
  headRefOid: HEAD_SHA,
});

const inputOf = { repo: REPO, number: 12 } as const;

const answering = (pr: Record<string, unknown>): RunHandler => () => exited(0, JSON.stringify(pr));

const readWith = (handler: RunHandler, input: Parameters<typeof readMergedPr>[1] = inputOf) => {
  const deps = createFakeDeps({ run: handler });
  return { deps, result: readMergedPr(deps, input) };
};

const errorOf = async (result: Promise<CliResult<MergedPr>>): Promise<CliError> => {
  const done = await result;
  if (done.ok) throw new Error('expected a refusal');
  return done.error;
};

const textOf = (error: CliError): string => `${error.message} ${error.hint ?? ''}`;

describe('mergeCheck', () => {
  it('reads a PR number of one to nine digits with no leading zero', () => {
    for (const text of ['1', '12', '999999999']) expect(mergeCheck.prPattern.test(text)).toBe(true);
    for (const text of ['', '0', '01', '1234567890', '-1', '1.5', ' 1', '1\n']) expect(mergeCheck.prPattern.test(text)).toBe(false);
  });

  it('reads a sha as exactly 40 lowercase hex digits', () => {
    expect(mergeCheck.shaPattern.test('0123456789abcdef'.repeat(2) + '01234567')).toBe(true);
    for (const text of ['', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `${'a'.repeat(40)}\n`, 'g'.repeat(40)]) {
      expect(mergeCheck.shaPattern.test(text)).toBe(false);
    }
  });

  it('asks gh for four fields of the PR in one comma list, and accepts the state MERGED on github.com', () => {
    expect(mergeCheck.fieldList.split(',')).toEqual(['state', 'mergedAt', 'mergeCommit', 'headRefOid']);
    expect(mergeCheck.mergedState).toBe('MERGED');
    expect(mergeCheck.host).toBe('github.com');
  });
});

describe('parsePrNumber', () => {
  const REF = flagText(flags.ref);

  it('reads a whole number of one to nine digits with no leading zero', async () => {
    expect(parsePrNumber('12', REF)).toEqual({ ok: true, value: 12 });
    expect(parsePrNumber('999999999', REF)).toEqual({ ok: true, value: 999999999 });
  });

  it.each(['', '0', '012', '-1', '1.5', '1e3', ' 12', '12 ', '12abc', '1234567890', '+3', '0x1f'])(
    'refuses %j as a usage error (exit 2)',
    (text) => {
      const result = parsePrNumber(text, REF);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(exitCodeOf[result.error.kind]).toBe(2);
    },
  );

  it('names the input that the caller gives in the message, and keeps the message of the reference flag', () => {
    const own = parsePrNumber('0', 'PR number');
    const ref = parsePrNumber('0', REF);

    expect(own.ok ? '' : own.error.message).toBe('PR number: must be a whole number of one to nine digits, with no leading zero');
    expect(ref.ok ? '' : ref.error.message).toBe('--ref: must be a whole number of one to nine digits, with no leading zero');
  });
});

describe('githubRepoOf', () => {
  it.each([
    ['https://github.com/acme/web.git', 'acme/web'],
    ['git@github.com:acme/web.git', 'acme/web'],
    ['ssh://git@github.com/acme/web', 'acme/web'],
  ])('gives the owner and the name of %s', (url, repo) => {
    expect(githubRepoOf(url, RECORD_READER)).toEqual({ ok: true, value: repo });
  });

  it.each([
    'https://gitlab.com/acme/web.git',
    'https://github.example.com/acme/web.git',
    'git@github.example.com:acme/web.git',
    '/home/someone/web',
    'not a url',
  ])('refuses %j as a failure (exit 1)', (url) => {
    const result = githubRepoOf(url, RECORD_READER);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(exitCodeOf[result.error.kind]).toBe(1);
      expect(result.error.hint).toBeDefined();
    }
  });

  it('names the reader and the command to run again that the caller gives, and never repeats the URL', () => {
    const reader = { name: 'the sample reader', command: commands.version, usage: 'NUMBER' };
    const url = 'https://user:secret-token@gitlab.com/acme/web.git';

    const result = githubRepoOf(url, reader);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toBe('the sample reader reads repos on github.com only');
    expect(result.error.hint).toContain('"factory version NUMBER"');
    expect(textOf(result.error)).not.toContain('secret-token');
  });

  it('keeps the words of the merge check for the record reader', () => {
    const result = githubRepoOf('/home/someone/web', RECORD_READER);

    expect(result.ok ? '' : result.error.message).toBe('the merge check reads repos on github.com only');
    expect(result.ok ? '' : result.error.hint).toContain(`"${RECORD_COMMAND}"`);
  });
});

describe('runPrView', () => {
  const request = { repo: REPO, number: '12', fields: 'alpha,beta', maxOutputChars: 50 } as const;
  const runWith = (handler: RunHandler, input: Parameters<typeof runPrView>[1] = request) => {
    const deps = createFakeDeps({ run: handler });
    return { deps, result: runPrView(deps, input) };
  };

  it('makes one gh call with the repo on github.com, the fields, an end of options mark and the number', async () => {
    const { deps, result } = runWith(() => exited(0, '{}'));

    await result;

    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]?.command).toBe('gh');
    expect(deps.calls[0]?.args).toEqual(['pr', 'view', '--repo', 'github.com/acme/web', '--json', 'alpha,beta', '--', '12']);
    expect(deps.calls[0]?.timeoutMs).toBe(ghTimeoutMs);
  });

  it('gives the parsed JSON of the answer', async () => {
    const { result } = runWith(() => exited(0, '{"alpha":[1,2]}'));

    expect(await result).toEqual({ kind: 'parsed', value: { alpha: [1, 2] } });
  });

  it.each([
    ['gh is not installed', () => missingProgram('gh')],
    ['gh runs into its time limit', () => failure('timed out')],
    ['gh exits with a non-zero code', () => exited(1, '{}', HOSTILE)],
  ])('gives unreadable when %s', async (_name, handler) => {
    expect(await runWith(handler).result).toEqual({ kind: 'unreadable' });
  });

  it('accepts an answer of exactly the cap and refuses one char more', async () => {
    const atCap = `{"a":"${'x'.repeat(request.maxOutputChars - 8)}"}`;
    expect(atCap).toHaveLength(request.maxOutputChars);

    expect((await runWith(() => exited(0, atCap)).result).kind).toBe('parsed');
    expect(await runWith(() => exited(0, `${atCap} `)).result).toEqual({ kind: 'too-long' });
  });

  it('gives not-json for text that is not JSON, and never repeats the text', async () => {
    const done = await runWith(() => exited(0, HOSTILE)).result;

    expect(done).toEqual({ kind: 'not-json' });
    expect(JSON.stringify(done)).not.toContain(HOSTILE);
  });

  it('applies the cap that the caller gives, so one reader can read a longer answer than another', async () => {
    const long = `{"a":"${'x'.repeat(200)}"}`;

    expect((await runWith(() => exited(0, long), { ...request, maxOutputChars: 300 }).result).kind).toBe('parsed');
    expect((await runWith(() => exited(0, long)).result).kind).toBe('too-long');
  });
});

describe('readMergedPr: a merged PR', () => {
  it('gives the number, the merge commit and the head of the PR, and asks gh for fixed fields with an end of options mark', async () => {
    const { deps, result } = readWith(answering(goodPr()));

    const done = await result;

    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.value).toEqual({ number: 12, mergeCommit: MERGE_SHA, prHead: HEAD_SHA });
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]?.command).toBe('gh');
    expect(deps.calls[0]?.args).toEqual([
      'pr',
      'view',
      '--repo',
      'github.com/acme/web',
      '--json',
      'state,mergedAt,mergeCommit,headRefOid',
      '--',
      '12',
    ]);
    expect(deps.calls[0]?.timeoutMs).toBe(ghTimeoutMs);
  });

  it('gives no merge commit when GitHub names none', async () => {
    const { result } = readWith(answering({ ...goodPr(), mergeCommit: null }));

    expect(await result).toMatchObject({ ok: true, value: { mergeCommit: null, prHead: HEAD_SHA } });
  });
});

describe('readMergedPr: every other PR is a failure (exit 1)', () => {
  const refused: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['an open PR', { ...goodPr(), state: 'OPEN' }],
    ['a closed PR that was not merged', { ...goodPr(), state: 'CLOSED' }],
    ['a state in another letter case', { ...goodPr(), state: 'merged' }],
    ['a PR with no merge time', { ...goodPr(), mergedAt: null }],
    ['a PR with an empty merge time', { ...goodPr(), mergedAt: '' }],
    ['a merge commit that is not a full sha', { ...goodPr(), mergeCommit: { oid: 'abc123' } }],
    ['a merge commit sha in capital letters', { ...goodPr(), mergeCommit: { oid: 'A'.repeat(40) } }],
    ['a head that is not a full sha', { ...goodPr(), headRefOid: 'abc123' }],
    ['a head sha with a trailing line', { ...goodPr(), headRefOid: `${HEAD_SHA}\n` }],
    ['a key that the check does not know', { ...goodPr(), extra: 'x' }],
    ['a state that is not text', { ...goodPr(), state: 12 }],
  ];

  it.each(refused)('refuses %s', async (_name, pr) => {
    const { result } = readWith(answering(pr));

    const error = await errorOf(result);

    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toBeDefined();
  });

  it('refuses a PR with a missing key', async () => {
    const { headRefOid: _omitted, ...incomplete } = goodPr();
    const error = await errorOf(readWith(answering(incomplete)).result);

    expect(exitCodeOf[error.kind]).toBe(1);
  });

  it.each([
    ['text that is no JSON', `${HOSTILE} not json`],
    ['an empty output', ''],
    ['a JSON list', '[]'],
    ['JSON null', 'null'],
    ['an output past the size cap, even when it holds a matching PR', `${JSON.stringify(goodPr())}${' '.repeat(100_000)}`],
  ])('refuses %s', async (_name, stdout) => {
    const error = await errorOf(readWith(() => exited(0, stdout)).result);

    expect(exitCodeOf[error.kind]).toBe(1);
    expect(textOf(error)).not.toContain(HOSTILE);
  });
});

describe('readMergedPr: a fault of gh is a failure (exit 1)', () => {
  it('refuses when gh is not installed', async () => {
    const error = await errorOf(readWith(() => missingProgram('gh')).result);

    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.hint).toBeDefined();
  });

  it('refuses when gh runs into its time limit or cannot start', async () => {
    const error = await errorOf(readWith(() => failure('timed out')).result);

    expect(exitCodeOf[error.kind]).toBe(1);
  });

  it('refuses a non-zero exit of gh, even when its output looks like a merged PR', async () => {
    const error = await errorOf(readWith(() => exited(1, JSON.stringify(goodPr()), HOSTILE)).result);

    expect(exitCodeOf[error.kind]).toBe(1);
  });

  it('refuses when gh is not signed in', async () => {
    const error = await errorOf(readWith(() => exited(4, '', `${HOSTILE}: run gh auth login`)).result);

    expect(exitCodeOf[error.kind]).toBe(1);
  });
});

describe('readMergedPr: the reason holds no text of gh', () => {
  const hostile = { ...goodPr(), state: HOSTILE, headRefOid: HOSTILE, mergeCommit: { oid: HOSTILE } };

  it.each([
    ['another state', answering(hostile)],
    ['a commit that is not a sha', answering({ ...hostile, state: 'MERGED' })],
    ['an exit code of gh', (): CliResult<RunOutput> => exited(1, HOSTILE, HOSTILE)],
    ['a start fault of gh', (): CliResult<RunOutput> => failure(HOSTILE)],
  ])('keeps hostile text out of the reason for %s', async (_name, handler) => {
    const error = await errorOf(readWith(handler).result);

    expect(textOf(error)).not.toContain(HOSTILE);
  });

  it('names the PR number and the state in the reason for an open PR', async () => {
    const error = await errorOf(readWith(answering({ ...goodPr(), state: 'OPEN' })).result);

    expect(error.message).toBe('PR 12: the PR is not merged');
    expect(error.hint).toBe(`Check the PR number and the state of the PR, then run "${RECORD_COMMAND}" again.`);
  });
});

describe('readMergedPr: the input check before the gh call', () => {
  it.each([0, -3, 1.5, 1_000_000_000, Number.NaN])('refuses the PR number %s as a usage error (exit 2) and calls no gh', async (number) => {
    const { deps, result } = readWith(answering(goodPr()), { ...inputOf, number });

    const error = await errorOf(result);

    expect(exitCodeOf[error.kind]).toBe(2);
    expect(deps.calls).toEqual([]);
  });
});
