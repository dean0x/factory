import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps, RunOutput } from '../../src/core/deps.js';
import { createNodeDeps, GROUP_OUTPUT_TOO_LARGE, GROUP_STOP_SIGNAL } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { reportKeys, schemaIds, usageNames as names, usageOptionHints } from '../../src/names.js';
import { createFakeDeps, withFsWatch, type FakeOptions } from '../helpers/fake-deps.js';
import { seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { currentTokenmeterRun, forecastRow, tokenmeterAnswer, tokenmeterError, tokenmeterRun } from '../helpers/tokenmeter-fake.js';

const home = '/Users/example';
const session = `${home}/work`;
const program = `${home}/Local Tools/tokenmeter`;
const dataDir = `${home}/usage data; test`;
const { data } = tokenmeterAnswer;
const setup = (options: FakeOptions = {}) => createFakeDeps({
  cwd: session, env: { HOME: home }, now: new Date(data.collect.at), run: () => ok(tokenmeterRun()), ...options,
});
const executable = () => {
  const deps = setup();
  deps.seed(program, '');
  deps.modes.set(program, 0o755);
  return deps;
};
const status = async (args: readonly string[], deps: Deps = setup()) => {
  const sink = captureSink();
  const exit = await runCli(['status', ...args], deps, sink);
  return { exit, out: sink.out, text: sink.out.join(''), error: sink.errors.join('') };
};

const patchData = (values: Record<string, unknown>): RunOutput =>
  tokenmeterRun((answer) => ({ ...answer, data: { ...data, ...values } }));

describe('status usage', () => {
  it('status --usage shows tokens and limits for two subscriptions', async () => {
    const deps = setup();
    const fs = vi.fn();
    const run = vi.spyOn(deps, 'run');
    const result = await status(['--usage'], withFsWatch(deps, fs));

    expect(result).toMatchObject({ exit: 0, error: '', text: expect.stringContaining('counted 12:00 UTC') });
    expect(result.text).toContain('Claude 7d [####......] 42% 1h burn ? | 5h 25% 1h');
    expect(result.text).toContain('Codex 7d [########..] 81% 1h burn ? | 5h 25% 1h');
    expect(result.text).toContain('7d in 24k');
    expect(run.mock.calls).toStrictEqual([['tokenmeter', ['status'], { cwd: home, timeoutMs: 10_000, input: '', processGroup: true }]]);
    expect(fs.mock.calls).toEqual([['stat', home]]);
  });

  it('shows the weekly rate and time left, and omits an absent five-hour limit', async () => {
    const run = currentTokenmeterRun((answer) => ({ ...answer, data: {
      ...answer.data, limits: answer.data.limits.map((row) => row.id === 'claude' ? { ...row, five_hour: null } : row),
    } }));
    const result = await status(['--usage'], setup({ run: () => ok(run) }));
    expect(result).toMatchObject({ exit: 0, error: '' });
    expect(result.text).toContain('Claude 7d [####......] 42% 1h burn 2%/h, 30m left\n');
    expect(result.text.match(/5h /g)).toHaveLength(1);
    expect(result.text).toContain('Codex 7d [########..] 81% 1h burn 2%/h, 30m left | 5h 25% 1h\n');
  });

  it('shows zero for both a negative rate and a past run-out time', async () => {
    const run = currentTokenmeterRun((answer) => ({ ...answer, data: {
      ...answer.data, limits: answer.data.limits.map((row) => row.id === 'claude' ? {
        ...row, forecast: { five_hour: null, seven_day: { ...forecastRow, burn_pct_per_h: -2, runs_out_at: data.collect.at - 1 } },
      } : row),
    } }));
    const result = await status(['--usage'], setup({ run: () => ok(run) }));
    expect(result.text).toContain('burn 0%/h, 0m left');
  });

  it('uses the same default program in a factory folder and does not write a report', async () => {
    const deps = setup({ env: { HOME: home, FACTORY_HOME: session, TOKENMETER: program } });
    seedConfig(deps, session);
    const fs = vi.fn();

    expect(await status(['--usage'], withFsWatch(deps, fs))).toMatchObject({ exit: 0, error: '' });
    expect(deps.calls.map(({ command }) => command)).toEqual(['tokenmeter']);
    expect(fs.mock.calls).toEqual([['stat', home]]);
    expect(Object.values(reportKeys)).not.toContain('usage');
  });

  it('passes an absolute executable and the data folder as separate values', async () => {
    const deps = executable();
    const fs = vi.fn();
    const result = await status(['--usage', '--tokenmeter', program, '--usage-data-dir', dataDir], withFsWatch(deps, fs));

    expect(result).toMatchObject({ exit: 0, error: '' });
    expect(deps.calls).toEqual([{
      command: program, args: ['status', '--data-dir', dataDir], cwd: home, timeoutMs: 10_000, input: '', inheritEnv: false, processGroup: true,
    }]);
    expect(fs.mock.calls).toEqual([['statInfo', program], ['stat', home]]);
  });

  it.each([undefined, 'relative/home'])('uses root as the child folder when HOME is %j', async (HOME) => {
    const deps = setup({ env: { HOME } });
    expect((await status(['--usage'], deps)).exit).toBe(0);
    expect(deps.calls.map(({ cwd }) => cwd)).toEqual(['/']);
  });

  it('starts the same executable when the absolute HOME folder does not exist', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'factory-status-usage-'));
    try {
      const executablePath = join(folder, 'tokenmeter');
      await writeFile(executablePath, `#!/bin/sh\n/bin/cat <<'ANSWER'\n${tokenmeterRun().stdout}\nANSWER\n`, { mode: 0o755 });
      const deps = { ...createNodeDeps(), env: { HOME: folder }, now: () => new Date(data.collect.at) };
      const args = ['--usage', '--tokenmeter', executablePath];
      const valid = await status(args, deps);
      expect(valid).toMatchObject({ exit: 0, error: '' });
      expect(await status(args, { ...deps, env: { ...deps.env, HOME: join(folder, 'missing') } })).toEqual(valid);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it.each([
    ['--home with --usage', ['--usage', '--home', session], 'Invalid usage option.', 'Run "factory status --usage" without --home.'],
    ['a program without --usage', ['--tokenmeter', program], 'Invalid usage option.', 'Run "factory status --usage --tokenmeter PROGRAM".'],
    ['a data folder without --usage', ['--usage-data-dir', dataDir], 'Invalid usage option.', 'Run "factory status --usage --usage-data-dir DIR".'],
    ['a different bare program', ['--usage', '--tokenmeter', 'other-tool'], 'Invalid usage option.', usageOptionHints.program],
    ['a relative program', ['--usage', '--tokenmeter', 'tools/tokenmeter'], 'Invalid usage option.', usageOptionHints.program],
    ['a relative data folder', ['--usage', '--usage-data-dir', 'usage/data'], 'Invalid usage option.', usageOptionHints.dataDir],
    ['a flag with no value', ['--usage', '--usage-data-dir'], 'argument missing', 'Run "factory status --help".'],
  ] as const)('refuses %s before any read or call', async (_label, args, message, hint) => {
    const deps = executable();
    const fs = vi.fn();
    const result = await status(args, withFsWatch(deps, fs));

    expect(result).toMatchObject({ exit: 2, out: [] });
    expect(result.error).toContain(message);
    expect(result.error).toContain(hint);
    expect(deps.calls).toEqual([]);
    expect(fs).not.toHaveBeenCalled();
  });

  it.each(['folder', 'no execute bit', 'path with arguments'] as const)('does not start a program with %s', async (problem) => {
    const deps = executable();
    let path = program;
    if (problem === 'folder') {
      deps.files.delete(program);
      deps.seedDir(program);
    } else if (problem === 'no execute bit') {
      deps.modes.set(program, 0o644);
    } else {
      path = `${program} --help`;
    }

    const result = await status(['--usage', '--tokenmeter', path], deps);

    expect(result).toMatchObject({ exit: 1, text: `${names.errorLines.not_installed}\n`, error: '' });
    expect(deps.calls).toEqual([]);
  });

  it('shows both command forms and the option labels in help', async () => {
    const result = await status(['--help']);
    expect(result.exit).toBe(0);
    expect(result.text).toContain('factory status [--home DIR]\n       factory status --usage [--tokenmeter PROGRAM] [--usage-data-dir DIR]');
    expect(result.text).toContain('--tokenmeter PROGRAM');
    expect(result.text).toContain('--usage-data-dir DIR');
  });
});

describe('the usage document', () => {
  it('prints one document with only checked fields', async () => {
    const deps = setup({ run: () => ok(currentTokenmeterRun()) });
    const result = await status(['--usage', '--json'], deps);
    const { d7, d30 } = data.rolling;
    const limit = { pct: 25, at: data.collect.at, resetsAt: data.collect.at + 3_600_000 };
    const forecast = { burnPctPerHour: 2, runsOutAt: data.collect.at + 1_800_000, at: data.collect.at };

    expect(result).toMatchObject({ exit: 0, error: '' });
    expect(result.out).toHaveLength(1);
    expect(JSON.parse(result.text)).toEqual({
      schema: schemaIds.usage, state: 'ok', reason: null,
      collect: { at: data.collect.at, state: 'ok', progressPct: 100 },
      limits: [
        { id: 'claude', fiveHour: limit, sevenDay: { ...limit, pct: 42 }, forecast: { fiveHour: null, sevenDay: forecast } },
        { id: 'codex', fiveHour: limit, sevenDay: { ...limit, pct: 81 }, forecast: { fiveHour: forecast, sevenDay: forecast } },
      ],
      noLimit: ['kimi'], noPercent: [], skippedProviders: 0,
      d7: { complete: true, in: 24_000, out: 6_000, models: d7.models, modelsOther: 3, skippedModels: 0, skippedProviders: 0 },
      d30: { complete: true, in: 48_000, out: 12_000, models: d30.models, modelsOther: 3, skippedModels: 0, skippedProviders: 0 },
      cache: { claude: { hitRate: 0.75 }, codex: { hitRate: 0.5 } },
    });
    expect(result.text).not.toContain('unused');
  });

  it.each(Object.entries(names.errorLines))('shows the factory line and exits 1 for %s', async (code, line) => {
    const answer = { ...tokenmeterError, error: { code, hint: 'decoy collect command' } };
    const deps = setup({ run: () => ok(tokenmeterRun(() => answer, 1)) });

    expect(await status(['--usage'], deps)).toMatchObject({ exit: 1, text: `${line}\n`, error: '' });
    const result = await status(['--usage', '--json'], deps);
    expect(result).toMatchObject({ exit: 1, error: '' });
    expect(JSON.parse(result.text)).toEqual({
      schema: schemaIds.usage, state: code, reason: code, collect: null,
      limits: null, noLimit: null, noPercent: null, skippedProviders: null, d7: null, d30: null, cache: null,
    });
  });

  it.each([
    ['bad_answer', () => ok({ ...tokenmeterRun(), stdout: tokenmeterRun().stdout.slice(0, -1) }), names.faultLines.bad_answer],
    ['too_old', () => ok(patchData({ limits: undefined })), names.faultLines.too_old],
    ['cannot_run', () => failure('cannot run tokenmeter: EACCES'), 'Cannot run tokenmeter (EACCES).'],
    ['not_installed', () => failure('cannot run tokenmeter: ENOENT'), names.errorLines.not_installed],
    ['too_large', () => failure(`cannot run tokenmeter: ${GROUP_OUTPUT_TOO_LARGE}`), names.faultLines.too_large],
    ['timed_out', () => failure(`cannot run tokenmeter: ${GROUP_STOP_SIGNAL}`), names.faultLines.timed_out],
  ] as const)('prints the fixed text and JSON state for %s', async (state, run, line) => {
    const deps = setup({ run });
    expect(await status(['--usage'], deps)).toMatchObject({ exit: 1, text: `${line}\n`, error: '' });
    const result = await status(['--usage', '--json'], deps);
    expect(result).toMatchObject({ exit: 1, error: '' });
    expect(JSON.parse(result.text)).toMatchObject({ schema: schemaIds.usage, state, reason: state, d7: null, d30: null });
  });
});
