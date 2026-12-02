import { describe, expect, it, vi } from 'vitest';
import { exitCodeFor, failure } from '../../src/cli/errors.js';
import { GROUP_OUTPUT_TOO_LARGE, GROUP_STOP_SIGNAL } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { parseUsageAnswer, readUsage, usageCallOf } from '../../src/workers/usage.js';
import { createFakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { tokenmeterAnswer, tokenmeterError, tokenmeterRun } from '../helpers/tokenmeter-fake.js';

const { data } = tokenmeterAnswer;
const { d7 } = data.rolling;
const day = { start: '2025-12-31', full: true, subs: { total: { raw: {}, in: 100, out: 2 } }, models: 'unused models' };
const nextDay = { ...day, start: '2026-01-01' };
const validHistory = { periods: { days: [day, nextDay] }, periods_error: null };
const checkedDay = ({ start, full }: typeof day) => ({ start, full, subs: { total: { in: 100, out: 2 } } });
const patchData = (patch: Record<string, unknown>) => tokenmeterRun((answer) => ({ ...answer, data: { ...data, ...patch } }));
const patchD7 = (patch: Record<string, unknown>) => patchData({ rolling: { ...data.rolling, d7: { ...d7, ...patch } } });
const bad = { state: 'bad_answer', reason: 'bad_answer', line: 'No usable answer from tokenmeter.' };
const old = { state: 'too_old', reason: 'too_old', line: 'Use tokenmeter 0.7.0 or newer.' };
const notInstalled = { state: 'not_installed', reason: 'not_installed', line: 'Tokenmeter is not installed or cannot start. Check the program path.' };
const notCollected = { state: 'not_collected', reason: 'not_collected', line: 'No usage data. Factory never runs tokenmeter collect. Set your own collect schedule.' };

const knownErrors = [
  ['node_too_old', 'Use Node 22 or newer for tokenmeter.'],
  ['usage_error', 'Tokenmeter refused the call. Check the usage options.'],
  ['internal_error', 'Tokenmeter could not read usage. Check tokenmeter status.'],
  ['not_installed', notInstalled.line],
  ['not_collected', notCollected.line],
  ['store_corrupt', 'Tokenmeter could not read its store. Check the usage data.'],
  ['store_newer', 'The usage store needs a newer tokenmeter. Update tokenmeter.'],
  ['store_too_large', 'The tokenmeter store is too large. Check the usage data.'],
  ['data_dir_unsafe', 'Tokenmeter refused the data folder. Check the usage data path.'],
  ['root_missing', 'Tokenmeter could not find its source folder. Check tokenmeter setup.'],
  ['lock_held', 'Tokenmeter is busy. Try again after collect ends.'],
] as const;

const tool = '/Users/example/Local Tools/tokenmeter';
const folder = '/Users/example/usage data; test';

const depsWithTool = (run: RunHandler = () => ok(tokenmeterRun())) => {
  const deps = createFakeDeps({ run });
  deps.seed(tool, '');
  deps.modes.set(tool, 0o755);
  return deps;
};

const read = async (deps: ReturnType<typeof createFakeDeps>, program?: string, dataDir?: string) => {
  const call = usageCallOf(program, dataDir);
  expect(call.ok).toBe(true);
  return call.ok ? readUsage(deps, call.value) : undefined;
};

describe('the tokenmeter answer', () => {
  it('keeps only the checked values from the status answer', () => {
    expect(parseUsageAnswer(tokenmeterRun())).toEqual({
      state: 'ok', collect: data.collect, rollingError: null, periods: null,
      rollingEnds: { d7: { end: d7.end }, d30: { end: data.rolling.d30.end } },
      rolling: {
        d7: {
          complete: true, total: { in: 24_000, out: 6_000 },
          providers: d7.providers, models: d7.models, models_other: { count: 3 },
          skippedModels: 0, skippedProviders: 0,
        },
        d30: {
          complete: true, total: { in: 48_000, out: 12_000 },
          providers: d7.providers, models: data.rolling.d30.models, models_other: { count: 3 },
          skippedModels: 0, skippedProviders: 0,
        },
      },
      limits: {
        rows: data.limits.map((row) => {
          if (!row.has_limit) return { id: row.id, has_limit: false };
          return {
            id: row.id, has_limit: true,
            five_hour: { pct: row.five_hour?.pct, at: row.five_hour?.at, resets_at: row.five_hour?.resets_at },
            seven_day: { pct: row.seven_day?.pct, at: row.seven_day?.at, resets_at: row.seven_day?.resets_at },
          };
        }),
        skippedProviders: 0,
      },
    });
  });

  const datedDays = Array.from({ length: 212 }, (_, i) => ({
    ...day, start: new Date(Date.UTC(2026, 0, i - 208)).toISOString().slice(0, 10),
  }));
  const [oldest, ...recentDays] = datedDays;
  const currentDays = recentDays.slice(0, 210);

  it.each([
    ['valid rows', datedDays.slice(0, 211)],
    ['an invalid oldest row', [{ ...oldest, full: 'true' }, ...currentDays]],
    ['a row after the rolling end', datedDays],
  ])('keeps only the 210 days through the rolling end with %s', (_name, days) => {
    const parsed = parseUsageAnswer(patchData({ periods: { days, weeks: 'unused weeks' } }));
    expect(parsed.state).toBe('ok');
    if (parsed.state === 'ok') expect(parsed.periods).toEqual({ days: currentDays.map(checkedDay) });
  });

  it.each([
    ['valid rows', {}, { days: [day, nextDay].map(checkedDay) }],
    ['a missing key', { periods: undefined }, null],
    ['a null value', { periods: null }, null],
    ['a bad date', { periods: { days: [{ ...day, start: '2025-12-32' }, nextDay] } }, null],
    ['a bad total', { periods: { days: [{ ...day, subs: { total: { ...day.subs.total, out: -1 } } }, nextDay] } }, null],
    ['a bad full flag', { periods: { days: [{ ...day, full: 'true' }, nextDay] } }, null],
    ['days out of order', { periods: { days: [nextDay, day] } }, null],
    ['a repeated day', { periods: { days: [day, { ...nextDay, start: day.start }] } }, null],
    ['a history error', { periods_error: 'store_corrupt' }, null],
  ])('checks history and keeps rolling values with %s', (_name, patch, expected) => {
    const run = patchData({ ...validHistory, ...patch });
    const parsed = parseUsageAnswer(run);
    expect(parsed).toMatchObject({ state: 'ok', rolling: { d7: { total: { in: 24_000, out: 6_000 } } } });
    if (parsed.state === 'ok') expect(parsed.periods).toEqual(expected);
  });

  it.each(knownErrors)('uses fixed text for the %s error', (code, line) => {
    const run = tokenmeterRun(() => ({ ...tokenmeterError, error: { ...tokenmeterError.error, code } }), 1);
    expect(parseUsageAnswer(run)).toEqual({ state: code, reason: code, line });
  });

  it('accepts a known error with exit 2', () => {
    expect(parseUsageAnswer(tokenmeterRun(() => tokenmeterError, 2))).toEqual(notCollected);
  });

  it.each([
    ['a different schema', tokenmeterRun((answer) => ({ ...answer, schema: 'tokenmeter.v2' }))],
    ['a non-boolean ok', tokenmeterRun((answer) => ({ ...answer, ok: 'true' }))],
    ['a success with exit 1', tokenmeterRun(undefined, 1)],
    ['an error with exit 0', tokenmeterRun(() => tokenmeterError)],
    ['an error with exit 127', tokenmeterRun(() => tokenmeterError, 127)],
    ['an unknown code', tokenmeterRun(() => ({ ...tokenmeterError, error: { ...tokenmeterError.error, code: 'toString' } }), 1)],
    ['bad collect data', patchData({ collect: { ...data.collect, state: 'unknown' } })],
    ['an unsafe collect time', patchData({ collect: { ...data.collect, at: Number.MAX_SAFE_INTEGER + 1 } })],
    ['non-JSON output', { ...tokenmeterRun(), stdout: 'not JSON' }],
    ['empty output', { ...tokenmeterRun(), stdout: '' }],
    ['cut output', { ...tokenmeterRun(), stdout: tokenmeterRun().stdout.slice(0, -1) }],
  ])('refuses %s', (_name, run) => {
    expect(parseUsageAnswer(run)).toEqual(bad);
  });

  it('gives the exit code when the program exits 127 without an envelope', () => {
    const run = { ...tokenmeterRun(undefined, 127), stdout: '' };
    expect(parseUsageAnswer(run)).toEqual({ state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter (exit 127).' });
  });

  it.each(['rolling', 'limits'] as const)('asks for an update when %s is absent', (key) => {
    expect(parseUsageAnswer(patchData({ [key]: undefined }))).toEqual(old);
  });

  it.each(['store_corrupt', 'store_newer', 'store_too_large'])('keeps limits with no rolling data and a %s reason', (code) => {
    const run = patchData({ rolling: null, rolling_error: code });
    expect(parseUsageAnswer(run)).toMatchObject({ state: 'ok', rolling: null, rollingError: code, limits: { rows: expect.any(Array) } });
  });

  it('refuses an unknown reason for absent rolling data', () => {
    const valid = patchData({ rolling: null, rolling_error: 'store_corrupt' });
    expect(parseUsageAnswer({ ...valid, stdout: valid.stdout.replace('store_corrupt', 'unknown') })).toEqual(bad);
  });

  it.each(['', 'éclair', 'model\n', 'model\u001b', 'A'.repeat(65)])('substitutes and counts a bad model id %j', (model) => {
    const models = d7.models.map((row, i) => i === 0 ? { ...row, model } : row);
    expect(parseUsageAnswer(patchD7({ models }))).toMatchObject({
      state: 'ok', rolling: { d7: { models: [{ ...d7.models[0], model: '?' }, ...d7.models.slice(1)], skippedModels: 1 } },
    });
  });

  it('skips and counts unknown provider ids without retaining their text', () => {
    const providers = d7.providers.map((row) => row.id === 'cursor' ? { ...row, id: 'unused provider' } : row);
    const limits = data.limits.map((row) => row.id === 'cursor' ? { ...row, id: 'unused provider' } : row);
    const rolling = { ...data.rolling, d7: { ...d7, providers } };
    expect(parseUsageAnswer(patchData({ rolling }))).toMatchObject({
      state: 'ok', rolling: { d7: { providers: providers.filter((row) => row.id !== 'unused provider'), skippedProviders: 1 } },
    });
    expect(parseUsageAnswer(patchData({ limits }))).toMatchObject({
      state: 'ok', limits: { rows: [expect.any(Object), expect.any(Object), { id: 'kimi', has_limit: false }], skippedProviders: 1 },
    });
  });

  const maxInput = patchD7({ total: { ...d7.total, in: 1e15 } });
  it.each([
    ['more than 16 models', patchD7({ models: [...d7.models, { model: 'extra', in: 1, out: 1 }] })],
    ['more than 7 providers', patchD7({ providers: [...d7.providers, ...['gemini', 'together', 'proxy_other', 'extra'].map((id) => ({ ...d7.providers[0], id }))] })],
    ['a duplicate model', patchD7({ models: d7.models.map((row, i) => i === 0 ? { ...row, model: 'model-2' } : row) })],
    ['a duplicate provider', patchD7({ providers: d7.providers.map((row) => row.id === 'cursor' ? { ...row, id: 'kimi' } : row) })],
    ['too many tokens', patchD7({ total: { ...d7.total, in: 1e15 + 1 } })],
    ['negative tokens', patchD7({ total: { ...d7.total, in: -1 } })],
    ['non-finite tokens', { ...maxInput, stdout: maxInput.stdout.replace('1000000000000000', '1e999') }],
    ['a hit rate over one', patchD7({ providers: d7.providers.map((row) => row.id === 'claude' ? { ...row, cache_hit_rate: 1.1 } : row) })],
  ])('keeps limits but no rolling values with %s', (_name, run) => {
    expect(parseUsageAnswer(run)).toMatchObject({ state: 'ok', rolling: null, rollingError: null, limits: { rows: expect.any(Array) } });
  });

  const patchLimit = (patch: Record<string, unknown>) => patchData({ limits: data.limits.map((row) => row.id === 'claude' ? { ...row, ...patch } : row) });
  it.each([
    ['more than 7 limits', patchData({ limits: [...data.limits, ...['gemini', 'together', 'proxy_other', 'extra'].map((id) => ({ id, has_limit: false }))] })],
    ['a duplicate limit', patchLimit({ id: 'codex' })],
    ['percent over the bound', patchLimit({ five_hour: { ...data.limits[0]?.five_hour, pct: 1e6 + 1 } })],
    ['an unsafe reset time', patchLimit({ five_hour: { ...data.limits[0]?.five_hour, resets_at: Number.MAX_SAFE_INTEGER + 1 } })],
  ])('keeps rolling but no limits with %s', (_name, run) => {
    expect(parseUsageAnswer(run)).toMatchObject({ state: 'ok', rolling: { d7: { total: { in: 24_000, out: 6_000 } } }, limits: null });
  });
});

describe('the tokenmeter call', () => {
  it('reads status once with empty input and no environment overrides', async () => {
    const deps = createFakeDeps({ cwd: '/Users/example/work', env: { HOME: '/Users/example', TOKENMETER: tool }, run: () => ok(tokenmeterRun()) });
    const runner = vi.spyOn(deps, 'run');
    expect(await read(deps)).toMatchObject({ state: 'ok' });
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).not.toHaveProperty('utc');
    expect(runner.mock.calls).toStrictEqual([
      ['tokenmeter', ['status'], { cwd: '/Users/example', timeoutMs: 10_000, input: '', processGroup: true }],
    ]);
  });

  it.each([undefined, 'relative/home'])('uses the root folder when HOME is %s', async (HOME) => {
    const deps = createFakeDeps({ cwd: '/Users/example/work', env: HOME === undefined ? {} : { HOME }, run: () => ok(tokenmeterRun()) });
    await read(deps);
    expect(deps.calls[0]?.cwd).toBe('/');
  });

  it('passes an absolute executable and the data folder as separate arguments', async () => {
    const deps = depsWithTool();
    const stat = vi.spyOn(deps.fs, 'statInfo');
    expect(await read(deps, tool, folder)).toMatchObject({ state: 'ok' });
    expect(stat.mock.calls).toEqual([[tool]]);
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({ command: tool, args: ['status', '--data-dir', folder] });
  });

  const programHint = 'For "factory status --usage" or "factory board", set --tokenmeter to tokenmeter or an absolute program path.';
  const dataDirHint = 'For "factory status --usage" or "factory board", set --usage-data-dir to an absolute folder path.';
  it.each([
    ['relative/tool', folder, programHint],
    ['another-tool', folder, programHint],
    ['tokenmeter --help', folder, programHint],
    [tool, 'relative/data', dataDirHint],
    [tool, `${folder}\0`, dataDirHint],
  ])('refuses program %j and data folder %j with invalid syntax', (program, dataDir, hint) => {
    const call = usageCallOf(program, dataDir);
    expect(call).toEqual({ ok: false, error: { kind: 'usage', message: 'Invalid usage option.', hint } });
    if (!call.ok) expect(exitCodeFor(call.error)).toBe(2);
  });

  it.each(['folder', 'not executable', 'path with arguments', 'stat fault'])('does not start a program with %s', async (problem) => {
    const program = problem === 'path with arguments' ? `${tool} --help` : tool;
    const deps = depsWithTool();
    if (problem === 'folder') {
      deps.files.delete(tool);
      deps.seedDir(tool);
    }
    if (problem === 'not executable') deps.modes.set(tool, 0o644);
    if (problem === 'stat fault') vi.spyOn(deps.fs, 'statInfo').mockResolvedValue(failure(`cannot stat ${tool}: ENOTDIR`));
    expect(await read(deps, program, folder)).toEqual(notInstalled);
    expect(deps.calls).toEqual([]);
  });

  it('does not start the program when the file check rejects', async () => {
    const deps = depsWithTool();
    vi.spyOn(deps.fs, 'statInfo').mockRejectedValue(new Error(tool));
    expect(await read(deps, tool)).toEqual(notInstalled);
    expect(deps.calls).toEqual([]);
  });

  it('uses fixed text when the runner rejects the call', async () => {
    const deps = createFakeDeps({ run: () => ok(tokenmeterRun()) });
    vi.spyOn(deps, 'run').mockRejectedValue(new Error('unused child error'));
    expect(await read(deps)).toEqual({ state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter.' });
  });

  it.each([
    ['ENOENT', notInstalled],
    ['SIGTERM', { state: 'timed_out', reason: 'timed_out', line: 'Tokenmeter did not answer in time.' }],
    [GROUP_STOP_SIGNAL, { state: 'timed_out', reason: 'timed_out', line: 'Tokenmeter did not answer in time.' }],
    [GROUP_OUTPUT_TOO_LARGE, { state: 'too_large', reason: 'too_large', line: 'The tokenmeter answer is too large.' }],
    ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', { state: 'too_large', reason: 'too_large', line: 'The tokenmeter answer is too large.' }],
    ['EACCES', { state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter (EACCES).' }],
    ['/Users/example/unused', { state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter.' }],
    ['EACCES\n', { state: 'cannot_run', reason: 'cannot_run', line: 'Cannot run tokenmeter.' }],
  ])('gives fixed text for the %j run result', async (code, expected) => {
    const deps = depsWithTool(() => failure(`cannot run ${tool}: ${code}`));
    expect(await read(deps, tool)).toEqual(expected);
    expect(deps.calls).toHaveLength(1);
  });
});
