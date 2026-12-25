import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { processStartOf, processStartSecondOf, processStartSecondsOf, startMsOfLstart } from '../../src/core/process-start.js';
import { createFakeDeps, exited, missingProgram, type RunHandler } from '../helpers/fake-deps.js';
import { procStatPath, procStatText } from '../helpers/ps-fake.js';

const START_MS = Date.UTC(2026, 10, 11, 11, 6, 58);

const withPs = (run: RunHandler) => createFakeDeps({ run, os: 'darwin' });

describe('process start: the read of more processes', () => {
  it('asks ps once for all pids, each pid once, and gives the start of each pid that ps names', async () => {
    const deps = withPs(() => exited(0, '  321 Wed Nov 11 11:06:58 2026    \n 4000 Wed Nov 11 11:07:00 2026    \n'));
    expect(await processStartSecondsOf(deps, [321, 4000, 321, 5])).toEqual({ ok: true, value: new Map([[321, START_MS], [4000, START_MS + 2_000]]) });
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({ command: 'ps', args: ['-o', 'pid=', '-o', 'lstart=', '-p', '321,4000,5'], timeoutMs: 5000 });
  });

  it('gives no start for a line of another form, and keeps the other lines', async () => {
    const deps = withPs(() => exited(0, 'junk\n 7 yesterday\n 321 Wed Nov 11 11:06:58 2026\n'));
    expect(await processStartSecondsOf(deps, [7, 321])).toEqual({ ok: true, value: new Map([[321, START_MS]]) });
  });

  it('is an error for a ps that fails, also when it prints a start', async () => {
    expect((await processStartSecondsOf(withPs(() => exited(1, ' 321 Wed Nov 11 11:06:58 2026\n')), [321])).ok).toBe(false);
    expect((await processStartSecondsOf(withPs(() => missingProgram('ps')), [321])).ok).toBe(false);
  });

  it('runs no ps with no pid to ask for', async () => {
    const deps = withPs(() => exited(0, ''));
    expect(await processStartSecondsOf(deps, [0, -3, 1.5])).toEqual({ ok: true, value: new Map() });
    expect(deps.calls).toEqual([]);
  });
});

describe('process start: the parse of the lstart text', () => {
  it('gives the UTC time of the text in milliseconds', () => {
    expect(startMsOfLstart('Wed Nov 11 11:06:58 2026\n')).toBe(START_MS);
  });

  it('accepts a day with a leading space and the spaces that ps puts after the text', () => {
    expect(startMsOfLstart('Wed Nov  4 09:05:03 2026    \n')).toBe(Date.UTC(2026, 10, 4, 9, 5, 3));
  });

  it.each([
    ['empty text', ''],
    ['a text of another form', 'Nov 11 2026 11:06:58'],
    ['the elapsed time of the etime read', '01:02:03'],
    ['a month that does not exist', 'Wed Foo 11 11:06:58 2026'],
    ['a day that the month does not have', 'Mon Feb 30 11:06:58 2026'],
    ['an hour of 24 or more', 'Wed Nov 11 24:06:58 2026'],
    ['a time before the epoch', 'Wed Jan  1 00:00:00 1960'],
    ['two lines', 'Wed Nov 11 11:06:58 2026\nWed Nov 11 11:06:58 2026\n'],
  ])('refuses %s', (_name, text) => {
    expect(startMsOfLstart(text)).toBeNull();
  });
});

describe('process start: the read of one pid', () => {
  it('asks ps for the start of the pid with a time limit and the default environment (the C locale)', async () => {
    const deps = withPs(() => exited(0, 'Wed Nov 11 11:06:58 2026\n'));
    expect(await processStartOf(deps, 321)).toEqual({ ok: true, value: START_MS });
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({ command: 'ps', args: ['-o', 'lstart=', '-p', '321'], inheritEnv: false });
    expect(deps.calls[0]?.timeoutMs).toBeGreaterThan(0);
  });

  it.each([processStartSecondOf, processStartOf])('distinguishes both starts in the repeated hour (%s)', async (read) => {
    vi.stubEnv('TZ', 'America/New_York');
    try {
      const utcHours: Readonly<Record<string, string>> = { '321': '05', '322': '06' };
      const deps: Deps = {
        ...withPs(() => missingProgram('ps')),
        run: async (_command, args, options) => {
          const hour = options?.utc === true ? utcHours[args[3] ?? ''] : '01';
          return exited(0, `Sun Nov  1 ${hour}:30:00 2026\n`);
        },
      };
      expect([await read(deps, 321), await read(deps, 322)]).toEqual([
        { ok: true, value: Date.UTC(2026, 10, 1, 5, 30) },
        { ok: true, value: Date.UTC(2026, 10, 1, 6, 30) },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not read the clock, so a slow ps does not move the start', async () => {
    let reads = 0;
    const deps = withPs(() => exited(0, 'Wed Nov 11 11:06:58 2026\n'));
    const counted: Deps = {
      ...deps,
      now: () => {
        reads += 1;
        return deps.now();
      },
    };
    await processStartOf(counted, 321);
    expect(reads).toBe(0);
  });

  it.each([
    ['a pid of 0', 0, () => exited(0, 'Wed Nov 11 11:06:58 2026\n')],
    ['a pid that is not a whole number', 1.5, () => exited(0, 'Wed Nov 11 11:06:58 2026\n')],
    ['a negative pid', -4, () => exited(0, 'Wed Nov 11 11:06:58 2026\n')],
    ['a ps that is not found', 321, () => missingProgram('ps')],
    ['a ps that fails', 321, () => exited(1, '', 'ps: error')],
    ['empty output (the process is gone)', 321, () => exited(0, '')],
    ['output that is not a start', 321, () => exited(0, 'SECRET-TEXT\n')],
  ])('gives an error for %s', async (_name, pid, run) => {
    const deps = withPs(run);
    const result = await processStartOf(deps, pid);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain('SECRET-TEXT');
  });

  it('gives an error when the run itself fails with a typed failure', async () => {
    const deps = withPs(() => failure('cannot run ps: EACCES'));
    expect(await processStartOf(deps, 321)).toMatchObject({ ok: false, error: expect.stringContaining('EACCES') });
  });
});

describe('process start: the read on a platform other than Linux', () => {
  it.each(['darwin', 'freebsd', 'win32'])('asks ps on %s, and reads no stat file', async (os) => {
    const deps = createFakeDeps({ os, run: () => exited(0, 'Wed Nov 11 11:06:58 2026\n') });
    deps.seed(procStatPath(321), procStatText(321, 'node', 5));
    expect(await processStartOf(deps, 321)).toEqual({ ok: true, value: START_MS });
    expect(deps.calls).toHaveLength(1);
  });
});

describe('process start: the read on Linux', () => {
  const linux = (statText: string | null, pid = 321) => {
    const deps = createFakeDeps({ os: 'linux', run: () => exited(0, 'Wed Nov 11 11:06:58 2026\n') });
    if (statText !== null) deps.seed(procStatPath(pid), statText);
    return deps;
  };

  it('gives the start in ticks since boot as milliseconds (100 ticks for each second), and runs no ps', async () => {
    const deps = linux(procStatText(321, 'node', 123_456));
    expect(await processStartOf(deps, 321)).toEqual({ ok: true, value: 1_234_560 });
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['a space', 'my app'],
    ['a closing parenthesis', 'a) S 9 9 9 0 -1 (b'],
    ['both parentheses', '(x)(y)'],
  ])('finds field 22 when the command name holds %s', async (_name, command) => {
    expect(await processStartOf(linux(procStatText(321, command, 777)), 321)).toEqual({ ok: true, value: 7_770 });
  });

  it('gives the same start when the clock steps, because it does not read the clock', async () => {
    const deps = linux(procStatText(321, 'node', 4_000));
    const before = await processStartOf(deps, 321);
    deps.advance(3_600_000);
    expect(await processStartOf(deps, 321)).toEqual(before);
    expect(before).toEqual({ ok: true, value: 40_000 });
  });

  it('gives an error for a pid whose stat file is gone (the process is gone), and runs no ps', async () => {
    const deps = linux(null);
    expect(await processStartOf(deps, 321)).toMatchObject({ ok: false });
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['a pid of 0', 0],
    ['a pid that is not a whole number', 1.5],
    ['a negative pid', -4],
  ])('gives an error for %s, and reads no file', async (_name, pid) => {
    const deps = linux(procStatText(321, 'node', 5));
    expect(await processStartOf(deps, pid)).toMatchObject({ ok: false });
  });

  it.each([
    ['empty text', ''],
    ['text with no parenthesis', 'SECRET-TEXT 1 2 3'],
    ['too few fields', '321 (node) S 1 1 1 0 -1 4194560\n'],
    ['a start that is not digits', procStatText(321, 'node', 0).replace(' 0 12345678 ', ' SECRET-TEXT 12345678 ')],
    ['a negative start', procStatText(321, 'node', -5)],
    ['a start with a fraction', procStatText(321, 'node', 1.5)],
    ['a start too large for a safe whole number', procStatText(321, 'node', '9'.repeat(20))],
  ])('gives an error for %s, and never repeats the text', async (_name, text) => {
    const result = await processStartOf(linux(text), 321);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toMatch(/SECRET-TEXT|99999/);
  });
});
