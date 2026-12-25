import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import type { Deps } from '../../src/core/deps.js';
import { hookNames, schemaIds } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { writeLastSeen } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { createFakeDeps, exited, registerRoot, withFsWatch, type FakeDeps, type RunHandler } from '../helpers/fake-deps.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const HOME = '/h/factory';
const NODE_ID = sampleConfig().core.node.id;
const SESSION = '00000000-0000-4000-8000-000000000001';
const FOLDER = layoutOf(HOME).heartbeatDir;
const FILE = `${FOLDER}/${SESSION}`;
const NOW = '2030-01-02T03:04:05.678Z';
/** The command of the owner. The fake runs no shell, so the text only has to be the one that the config holds. */
const OWNER_COMMAND = 'owner-status --short';
/** The output of the command of the owner: colors, spaces and a final new line, which must reach the screen as they are. */
const OWNER_OUTPUT = 'owner \u001b[32mgreen\u001b[0m  line\nsecond line\n';
const PREFIX = 'demo layer 1  ';
const PREFIXED_OWNER_OUTPUT = `${PREFIX}${OWNER_OUTPUT}`;
const ONE_STDERR_LINE = /^factory hook: [^\n]+\n$/;
/** The failure of a group run that passes its time limit: the stop of the group is a SIGKILL. */
const TIMED_OUT = 'cannot run /bin/sh: SIGKILL';

/** The environment that Claude Code gives the status line of a session that factory started. The names are written out: they are the contract. */
const IN_FACTORY = { XDG_STATE_HOME: '/state', FACTORY_HOME: HOME, FACTORY_SESSION: NODE_ID };

const FIXTURE = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'claude', 'payloads.json'), 'utf8')) as {
  readonly statusline: { readonly payload: Readonly<Record<string, unknown>> };
};
const PAYLOAD = FIXTURE.statusline.payload;
const WINDOW = PAYLOAD['context_window'] as Readonly<Record<string, unknown>>;

/** The status line input: the built payload, with some fields changed. A field set to undefined is left out of the text. */
const input = (fields: Readonly<Record<string, unknown>> = {}): string => JSON.stringify({ ...PAYLOAD, ...fields });

/** The status line input with another context window. */
const withWindow = (window: unknown): string => input({ context_window: window });

interface MakeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly statusline?: string | null;
  readonly run?: RunHandler;
  readonly os?: string;
  readonly links?: Readonly<Record<string, string>>;
  readonly stdinIsTTY?: boolean;
  /** Default: the folder is in the factory list, so the registration check passes. */
  readonly registered?: boolean;
}

const configWith = (statusline: string | null, layer = 1): FactoryConfig => {
  const base = sampleConfig();
  const { core } = base;
  return { ...base, core: { ...core, node: { ...core.node, layer }, session: { ...core.session, statusline } } };
};

/** A registered factory folder on a fake file system, with the environment of the status line of its coordinator. */
const make = (options: MakeOptions = {}): FakeDeps => {
  const deps = createFakeDeps({
    cwd: '/w',
    env: { ...IN_FACTORY, ...options.env },
    stdin: options.stdin ?? input(),
    ...(options.run === undefined ? {} : { run: options.run }),
    ...(options.os === undefined ? {} : { os: options.os }),
    ...(options.links === undefined ? {} : { links: options.links }),
    ...(options.stdinIsTTY === undefined ? {} : { stdinIsTTY: options.stdinIsTTY }),
  });
  seedConfig(deps, HOME, configWith(options.statusline ?? null));
  if (options.registered !== false) registerRoot(deps, HOME, NODE_ID);
  return deps;
};

const runLine = async (argv: readonly string[], deps: Deps) => {
  const sink = captureSink();
  const code = await runCli(argv, deps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

const statusline = (deps: Deps) => runLine(['hook', hookNames.statusline], deps);

const snapshot = (deps: FakeDeps): string => JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',');

const lineOf = (deps: FakeDeps): unknown => JSON.parse(deps.files.get(FILE) ?? 'null');

const heartbeatFiles = (deps: FakeDeps): string[] => [...deps.files.keys()].filter((path) => path.startsWith(`${FOLDER}/`));

describe('factory hook statusline: the command of the owner', () => {
  it('adds the prefix to the first line of the owner output and reads the local config once', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    const reads: string[] = [];
    const result = await statusline(withFsWatch(deps, (method, path) => {
      if (method.startsWith('read') && path === layoutOf(HOME).localConfigFile) reads.push(path);
    }));
    expect(result).toEqual({ code: 0, out: PREFIXED_OWNER_OUTPUT, err: '' });
    expect(reads).toHaveLength(1);
  });

  it('writes the last-seen line when the owner names a command', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    await statusline(deps);
    expect(lineOf(deps)).toEqual({
      schema: schemaIds.lastSeen,
      session_id: SESSION,
      event: null,
      event_at: null,
      context_pct: 8,
      pct_at: NOW,
      session_marker: NODE_ID,
    });
    expect(heartbeatFiles(deps)).toEqual([FILE]);
  });

  it('adds no new line and shows only the prefix for empty command output', async () => {
    expect((await statusline(make({ statusline: OWNER_COMMAND, run: () => exited(0, 'no new line') }))).out).toBe(`${PREFIX}no new line`);
    expect((await statusline(make({ statusline: OWNER_COMMAND, run: () => exited(0, '') }))).out).toBe(PREFIX);
  });

  it('runs the command with /bin/sh -c, the same input text, the time limit of the wrapper, the environment of the process and its own process group', async () => {
    const stdin = ` ${input()}\n\n`;
    const deps = make({ statusline: OWNER_COMMAND, stdin, run: () => exited(0, OWNER_OUTPUT) });
    await statusline(deps);
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({
      command: '/bin/sh',
      args: ['-c', OWNER_COMMAND],
      input: stdin,
      timeoutMs: hookNames.statuslineTimeoutMs,
      inheritEnv: true,
      processGroup: true,
    });
  });

  it('reads the input with the byte cap of the hook', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    const caps: number[] = [];
    const spy: Deps = {
      ...deps,
      readStdin: (maxBytes) => {
        caps.push(maxBytes);
        return deps.readStdin(maxBytes);
      },
    };
    await statusline(spy);
    expect(caps).toEqual([hookNames.maxStdinBytes]);
  });

  it('keeps the stored event and its time when it writes the percent', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    const stored = { schema: schemaIds.lastSeen, session_id: SESSION, event: 'Stop', event_at: '2030-01-02T03:00:00.000Z', context_pct: 3, pct_at: '2030-01-02T03:00:00.000Z' };
    deps.seed(FILE, `${JSON.stringify(stored)}\n`);
    await statusline(deps);
    expect(lineOf(deps)).toEqual({ ...stored, context_pct: 8, pct_at: NOW });
  });

  it('still prints the output of the command when the input gives no percent, and writes nothing', async () => {
    const deps = make({ statusline: OWNER_COMMAND, stdin: withWindow(null), run: () => exited(0, OWNER_OUTPUT) });
    expect(await statusline(deps)).toEqual({ code: 0, out: PREFIXED_OWNER_OUTPUT, err: '' });
    expect(heartbeatFiles(deps)).toEqual([]);
  });

  it('gives the command an input that is not JSON as it is, prints its output and says why it recorded nothing', async () => {
    const deps = make({ statusline: OWNER_COMMAND, stdin: 'this is not json', run: () => exited(0, OWNER_OUTPUT) });
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(PREFIXED_OWNER_OUTPUT);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('not valid JSON');
    expect(deps.calls[0]?.input).toBe('this is not json');
    expect(heartbeatFiles(deps)).toEqual([]);
  });
});

describe('factory hook statusline: a local file that is not the own file of the user', () => {
  const lineWith = async (git: RunHandler) => {
    const deps = make({ statusline: OWNER_COMMAND, run: (call) => (call.command === 'git' ? git(call) : exited(0, OWNER_OUTPUT)) });
    deps.seedDir(`${HOME}/.git`);
    return { deps, result: await statusline(deps) };
  };
  const shells = (deps: FakeDeps) => deps.calls.filter(({ command }) => command !== 'git');

  it('runs no command from a file that git tracks, shows the normal line and gives the way back in one line', async () => {
    const { deps, result } = await lineWith(() => exited(0, 'factory.local.yaml\0'));
    expect(result.code).toBe(0);
    expect(result.out).toContain(`${PREFIX}context 8%`);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain(`git -C ${HOME} rm --cached -- factory.local.yaml`);
    expect(result.err).toContain('First check the values in factory.local.yaml');
    expect(shells(deps)).toEqual([]);
    expect(deps.calls).toHaveLength(1);
    expect(lineOf(deps)).toMatchObject({ context_pct: 8 });
  });

  it('runs no command when git is missing, and says why', async () => {
    const { deps, result } = await lineWith(() => failure('cannot run git: ENOENT'));
    expect(result.out).toContain(`${PREFIX}context 8%`);
    expect(result.err).toContain('cannot run git: ENOENT');
    expect(shells(deps)).toEqual([]);
  });

  it('runs the command from a file that git does not track', async () => {
    const { result } = await lineWith(() => exited(0, ''));
    expect(result).toEqual({ code: 0, out: PREFIXED_OWNER_OUTPUT, err: '' });
  });

  it('asks git nothing when the config names no command', async () => {
    const deps = make();
    deps.seedDir(`${HOME}/.git`);
    await statusline(deps);
    expect(deps.calls).toEqual([]);
  });
});

describe('factory hook statusline: the fallback line', () => {
  const failing: ReadonlyArray<readonly [string, MakeOptions]> = [
    ['no command of the owner in the config', { statusline: null }],
    ['a command of the owner that exits with a code other than 0', { statusline: OWNER_COMMAND, run: () => exited(3, 'half an output', 'bad') }],
    ['a command of the owner that does not end in time', { statusline: OWNER_COMMAND, run: () => failure(TIMED_OUT) }],
    ['a shell that cannot start', { statusline: OWNER_COMMAND, run: () => failure('cannot run /bin/sh: ENOENT') }],
  ];

  it.each(failing)('prints the prefix and fallback text and exits 0 for %s', async (_name, options) => {
    const deps = make(options);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${PREFIX}context 8%`);
  });

  it('adds the node id and layer to the fallback line of the coordinator', async () => {
    const deps = make();
    seedConfig(deps, HOME, configWith(null, 2));
    expect(await statusline(deps)).toEqual({ code: 0, out: 'demo layer 2  context 8%', err: '' });
    expect(deps.calls).toEqual([]);
  });

  it.each(failing.slice(1))('still writes the last-seen line for %s', async (_name, options) => {
    const deps = make(options);
    await statusline(deps);
    expect(lineOf(deps)).toMatchObject({ context_pct: 8, pct_at: NOW });
  });

  it('says why the command of the owner failed in one line on stderr, and drops its output', async () => {
    const exit = await statusline(make({ statusline: OWNER_COMMAND, run: () => exited(3, 'half an output', 'bad') }));
    expect(exit.err).toMatch(ONE_STDERR_LINE);
    expect(exit.err).toContain('code 3');
    expect(exit.err).not.toContain('half an output');
    const late = await statusline(make({ statusline: OWNER_COMMAND, run: () => failure(TIMED_OUT) }));
    expect(late.err).toMatch(ONE_STDERR_LINE);
    expect(late.err).toContain('SIGKILL');
  });

  it('does not repeat the command of the owner on stderr', async () => {
    const result = await statusline(make({ statusline: OWNER_COMMAND, run: () => exited(1) }));
    expect(result.err).not.toContain(OWNER_COMMAND);
  });
});

describe('factory hook statusline: the context percent', () => {
  const usage = WINDOW['current_usage'] as Readonly<Record<string, unknown>>;

  it.each([
    ['a model with the 1M mark', { id: 'model[1m]' }, 150_000, 15],
    ['a half percent on the 1M window', { id: 'model[1m]' }, 145_000, 15],
    ['the default trigger on the 1M window', { id: 'model[1m]' }, 250_000, 25],
    ['the default trigger on the 200k window', { id: 'model' }, 50_000, 25],
    ['a model with no 1M mark', { id: 'model' }, 150_000, 75],
    ['a token sum above 200k with no model id', undefined, 220_000, 22],
    ['a token sum of exactly 200k with no mark', { id: 'model' }, 200_000, 100],
    ['a malformed model id', { id: 1 }, 150_000, 75],
    ['a malformed model object', 'model[1m]', 150_000, 75],
  ])('uses the model window for %s', async (_name, model, tokens, shown) => {
    const context_window = {
      ...WINDOW,
      context_window_size: 250_000,
      used_percentage: 12,
      current_usage: { input_tokens: tokens - 30_000, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 20_000, output_tokens: 99_000 },
    };
    const deps = make({ stdin: input({ model, context_window }) });
    expect(await statusline(deps)).toEqual({ code: 0, out: `${PREFIX}context ${shown}%`, err: '' });
    expect(lineOf(deps)).toMatchObject({ context_pct: shown, pct_at: NOW });
  });

  it('uses used_percentage when the token counts are absent', async () => {
    const deps = make({ stdin: withWindow({ used_percentage: 12 }) });
    expect((await statusline(deps)).out).toBe(`${PREFIX}context 12%`);
    expect(lineOf(deps)).toMatchObject({ context_pct: 12 });
  });

  it('uses zero token counts in place of used_percentage', async () => {
    const deps = make({ stdin: withWindow({
      ...WINDOW,
      used_percentage: 12,
      current_usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    }) });
    expect((await statusline(deps)).out).toBe(`${PREFIX}context 0%`);
    expect(lineOf(deps)).toMatchObject({ context_pct: 0, pct_at: NOW });
  });

  it.each([
    [42.4, 42],
    [42.5, 43],
    [7.75, 8],
    [99.6, 100],
    [100, 100],
  ])('rounds %s to the whole percent %s', async (given, shown) => {
    const deps = make({ stdin: withWindow({ used_percentage: given }) });
    expect((await statusline(deps)).out).toBe(`${PREFIX}context ${shown}%`);
    expect(lineOf(deps)).toMatchObject({ context_pct: shown });
  });

  it.each([
    ['null', null],
    ['absent', undefined],
    ['text', 'high'],
    ['a list', [8]],
  ])('falls back to the sum of the usage when used_percentage is %s', async (_name, value) => {
    // 8500 + 5000 + 2000 tokens of a 200000 window are 7.75 percent.
    const deps = make({ stdin: withWindow({ ...WINDOW, used_percentage: value }) });
    expect((await statusline(deps)).out).toBe(`${PREFIX}context 8%`);
    expect(lineOf(deps)).toMatchObject({ context_pct: 8, pct_at: NOW });
  });

  it('uses token counts even when no window size is present', async () => {
    const deps = make({ stdin: withWindow({ current_usage: usage }) });
    expect((await statusline(deps)).out).toBe(`${PREFIX}context 8%`);
  });

  it.each<readonly [string, unknown]>([
    ['no context_window', undefined],
    ['a context_window that is null', null],
    ['a context_window that is a list', []],
    ['a context_window that is text', 'full'],
    ['an empty context_window', {}],
    ['a null used_percentage and a null current_usage', { context_window_size: 200000, used_percentage: null, current_usage: null }],
    ['a null used_percentage and no current_usage', { context_window_size: 200000, used_percentage: null }],
    ['a used_percentage that is text and no usage', { context_window_size: 200000, used_percentage: '12' }],
    ['a usage with a missing field', { ...WINDOW, current_usage: { input_tokens: 1, cache_creation_input_tokens: 2 } }],
    ['a usage with a null field', { ...WINDOW, used_percentage: null, current_usage: { ...usage, cache_read_input_tokens: null } }],
    ['a usage with a field that is text', { ...WINDOW, used_percentage: null, current_usage: { ...usage, input_tokens: 'many' } }],
    ['a usage that is a number', { ...WINDOW, used_percentage: null, current_usage: 15500 }],
  ])('gives no percent, no write and no error for %s', async (_name, window) => {
    const deps = make({ stdin: withWindow(window) });
    const before = snapshot(deps);
    expect(await statusline(deps)).toEqual({ code: 0, out: `${PREFIX}context ?%`, err: '' });
    expect(snapshot(deps)).toBe(before);
  });

  it('clears no stored percent when the input gives none', async () => {
    const deps = make({ stdin: withWindow(null) });
    const stored = { schema: schemaIds.lastSeen, session_id: SESSION, event: 'Stop', event_at: '2030-01-02T03:00:00.000Z', context_pct: 42, pct_at: '2030-01-02T03:00:00.000Z' };
    deps.seed(FILE, `${JSON.stringify(stored)}\n`);
    await statusline(deps);
    expect(lineOf(deps)).toEqual(stored);
  });

  it.each([[101], [100.6], [-1], [1e9]])('writes nothing for the percent %s, which is outside 0-100, and prints one line on stderr', async (given) => {
    const deps = make({ stdin: withWindow({ used_percentage: given }) });
    const before = snapshot(deps);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${PREFIX}context ?%`);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('0-100');
    expect(snapshot(deps)).toBe(before);
  });

  it('writes nothing for a sum that is above 100 percent', async () => {
    const window = { used_percentage: 12, current_usage: { input_tokens: 1_010_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
    const deps = make({ stdin: withWindow(window) });
    const result = await statusline(deps);
    expect(result.out).toBe(`${PREFIX}context ?%`);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(heartbeatFiles(deps)).toEqual([]);
  });
});

describe('factory hook statusline: the checks of the write', () => {
  it('writes nothing for a FACTORY_SESSION that is not the id of the node, and still prints a line (one stderr line)', async () => {
    const deps = make({ statusline: OWNER_COMMAND, env: { FACTORY_SESSION: 'someone-else' }, run: () => exited(0, OWNER_OUTPUT) });
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe('context 8%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('FACTORY_SESSION');
    expect(heartbeatFiles(deps)).toEqual([]);
    expect(deps.calls).toEqual([]);
  });

  it('shows the node id and layer for a worker and records the percent for the worker', async () => {
    const deps = make({ env: { FACTORY_SESSION: 'fix-login' } });
    const record = { id: 'fix-login', project: 'web', workCopy: '/h/factory/work-copies/web/fix-login', branch: 'worker/fix-login' };
    expect((await writeWorkerRecord(deps, HOME, record)).ok).toBe(true);
    const result = await statusline(deps);
    expect(result).toEqual({ code: 0, out: `${PREFIX}context 8%`, err: '' });
    expect(lineOf(deps)).toMatchObject({ session_id: SESSION, context_pct: 8, pct_at: NOW, session_marker: 'fix-login' });
  });

  it('does not rewrite the line of a session of the node when a worker names that session', async () => {
    const deps = make({ env: { FACTORY_SESSION: 'fix-login' } });
    const record = { id: 'fix-login', project: 'web', workCopy: '/h/factory/work-copies/web/fix-login', branch: 'worker/fix-login' };
    expect((await writeWorkerRecord(deps, HOME, record)).ok).toBe(true);
    expect((await writeLastSeen(deps, HOME, SESSION, { kind: 'percent', percent: 3 }, NODE_ID)).ok).toBe(true);
    const before = deps.files.get(FILE);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.err).toContain(NODE_ID);
    expect(deps.files.get(FILE)).toBe(before);
  });

  it('writes nothing for the id of a worker that has no record, and still prints a line', async () => {
    const deps = make({ env: { FACTORY_SESSION: 'fix-login' } });
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe('context 8%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(heartbeatFiles(deps)).toEqual([]);
  });

  it.each([
    ['FACTORY_SESSION is not set', { FACTORY_SESSION: undefined }],
    ['FACTORY_SESSION is empty', { FACTORY_SESSION: '' }],
    ['FACTORY_HOME is not a folder', { FACTORY_HOME: '/h/missing' }],
  ])('writes nothing when %s, and still prints a line', async (_name, env) => {
    const deps = make({ env });
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe('context 8%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(heartbeatFiles(deps)).toEqual([]);
  });

  it('writes nothing for a factory folder that the factory list does not hold, and runs no command', async () => {
    const deps = make({ statusline: OWNER_COMMAND, registered: false, run: () => exited(0, OWNER_OUTPUT) });
    const result = await statusline(deps);
    expect(result.out).toBe('context 8%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(heartbeatFiles(deps)).toEqual([]);
    expect(deps.calls).toEqual([]);
  });

  it('writes nothing for a config that does not parse', async () => {
    const deps = make({ statusline: OWNER_COMMAND });
    deps.seed(`${HOME}/factory.yaml`, 'core: [not closed');
    const result = await statusline(deps);
    expect(result.out).toBe('context 8%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(heartbeatFiles(deps)).toEqual([]);
  });

  it.each([
    ['not a UUID', 'not-a-uuid'],
    ['a path that climbs out of the folder', '../../../escape'],
    ['not text', 7],
    ['absent', undefined],
  ])('writes nothing for a session id that is %s, and still prints the line of the owner', async (_name, sessionId) => {
    const deps = make({ statusline: OWNER_COMMAND, stdin: input({ session_id: sessionId }), run: () => exited(0, OWNER_OUTPUT) });
    const before = snapshot(deps);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(PREFIXED_OWNER_OUTPUT);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(snapshot(deps)).toBe(before);
  });

  it('does not repeat the rejected session id in the reason', async () => {
    const result = await statusline(make({ stdin: input({ session_id: 'leaky-value-123' }) }));
    expect(result.err).not.toContain('leaky-value-123');
  });

  it('writes nothing for a heartbeat folder that is a link, prints the line of the owner and exits 0', async () => {
    const deps = make({ statusline: OWNER_COMMAND, links: { [FOLDER]: '/elsewhere' }, run: () => exited(0, OWNER_OUTPUT) });
    deps.seedDir('/elsewhere');
    deps.seedDir(FOLDER);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(PREFIXED_OWNER_OUTPUT);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('is a link');
    expect([...deps.files.keys()].filter((path) => path.startsWith('/elsewhere'))).toEqual([]);
  });

  it('keeps the output and the exit code when the write fails, and says so in one line', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    const failingWrite: Deps = {
      ...deps,
      fs: { ...deps.fs, writeTextExclusive: async (path) => failure(`cannot write ${path}: disk full`) },
    };
    const result = await statusline(failingWrite);
    expect(result.code).toBe(0);
    expect(result.out).toBe(PREFIXED_OWNER_OUTPUT);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('disk full');
  });

  it('keeps the fallback line and the exit code when the write fails', async () => {
    const deps = make();
    const failingWrite: Deps = {
      ...deps,
      fs: { ...deps.fs, writeTextExclusive: async (path) => failure(`cannot write ${path}: disk full`) },
    };
    const result = await statusline(failingWrite);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${PREFIX}context 8%`);
  });

  it('keeps the note and leaves the fallback line without a prefix when the local config cannot load', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    deps.seed(layoutOf(HOME).localConfigFile, 'session: [not closed');
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe('context 8%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('factory.local.yaml');
    expect(result.err).toContain('line 1:');
    expect(deps.calls).toEqual([]);
    expect(lineOf(deps)).toMatchObject({ context_pct: 8 });
  });
});

describe('factory hook statusline: outside a factory session', () => {
  it.each([[undefined], ['']])('prints the fallback line, touches no file and runs no command for FACTORY_HOME %j', async (value) => {
    const deps = make({ statusline: OWNER_COMMAND, env: { FACTORY_HOME: value }, run: () => exited(0, OWNER_OUTPUT) });
    const before = snapshot(deps);
    const touched: string[] = [];
    const result = await statusline(withFsWatch(deps, (method, path) => touched.push(`${method} ${path}`)));
    expect(result).toEqual({ code: 0, out: 'context 8%', err: '' });
    expect(touched).toEqual([]);
    expect(deps.calls).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });
});

describe('factory hook statusline: the input', () => {
  it('never opens the transcript path, and the line holds no field of the input but the percent', async () => {
    const transcript = String(PAYLOAD['transcript_path']);
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    deps.seed(transcript, 'the words of a private conversation');
    const seen: string[] = [];
    const result = await statusline(withFsWatch(deps, (method, path) => seen.push(`${method} ${path}`)));
    expect(result.code).toBe(0);
    expect(seen.filter((call) => call.includes('transcripts'))).toEqual([]);
    expect(deps.files.get(transcript)).toBe('the words of a private conversation');
    const text = deps.files.get(FILE) ?? '';
    expect(text).not.toContain('transcript');
    expect(text).not.toContain('placeholder');
    expect(Object.keys(lineOf(deps) as Record<string, unknown>).sort()).toEqual(['context_pct', 'event', 'event_at', 'pct_at', 'schema', 'session_id', 'session_marker']);
  });

  it.each([
    ['an input that is not JSON', 'oops'],
    ['an input that is a list', '[]'],
    ['an input that is null', 'null'],
    ['an empty input', ''],
  ])('prints the fallback line and one line on stderr for %s, and writes nothing', async (_name, stdin) => {
    const deps = make({ stdin });
    const before = snapshot(deps);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${PREFIX}context ?%`);
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(snapshot(deps)).toBe(before);
  });

  it('gives no read of a terminal: an input from a terminal is empty text, and the wrapper ends at once', async () => {
    const deps = make({ stdinIsTTY: true, statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe(PREFIXED_OWNER_OUTPUT);
  });

  it('prints the fallback line, runs no command and writes nothing for an input over the byte cap', async () => {
    const deps = make({ statusline: OWNER_COMMAND, stdin: input({ filler: 'x'.repeat(hookNames.maxStdinBytes) }), run: () => exited(0, OWNER_OUTPUT) });
    const before = snapshot(deps);
    const result = await statusline(deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe('context ?%');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(result.err).toContain('larger than');
    expect(deps.calls).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });
});

describe('factory hook statusline: the stop signals', () => {
  /** The number of handlers on each stop signal. */
  const handlersOf = (deps: FakeDeps): number[] => hookNames.stopSignals.map((name) => deps.signals.listenerCount(name));
  const NONE = hookNames.stopSignals.map(() => 0);
  const ONE_EACH = hookNames.stopSignals.map(() => 1);

  it('stops on the signals SIGTERM, SIGHUP and SIGINT', () => {
    expect([...hookNames.stopSignals]).toEqual(['SIGTERM', 'SIGHUP', 'SIGINT']);
  });

  it('has a handler for each stop signal while the command of the owner runs, and none before or after', async () => {
    let during: number[] = [];
    const deps = make({
      statusline: OWNER_COMMAND,
      run: () => {
        during = handlersOf(deps);
        return exited(0, OWNER_OUTPUT);
      },
    });
    expect(handlersOf(deps)).toEqual(NONE);
    expect(await statusline(deps)).toEqual({ code: 0, out: PREFIXED_OWNER_OUTPUT, err: '' });
    expect(during).toEqual(ONE_EACH);
    expect(handlersOf(deps)).toEqual(NONE);
  });

  it('removes the handlers when the command does not end in time', async () => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => failure(TIMED_OUT) });
    expect((await statusline(deps)).out).toBe(`${PREFIX}context 8%`);
    expect(handlersOf(deps)).toEqual(NONE);
  });

  it('removes the handlers when the route throws', async () => {
    const deps = make();
    const throwing: Deps = {
      ...deps,
      readStdin: async () => {
        throw new Error('boom');
      },
    };
    expect((await statusline(throwing)).err).toMatch(/internal error: boom/);
    expect(handlersOf(deps)).toEqual(NONE);
  });

  it.each(hookNames.stopSignals)('aborts the signal of the command of the owner on %s, and still exits 0', async (name) => {
    let aborted: boolean | undefined;
    const deps = make({
      statusline: OWNER_COMMAND,
      run: (call) => {
        expect(call.signal?.aborted).toBe(false);
        deps.signals.emit(name);
        aborted = call.signal?.aborted;
        return failure(TIMED_OUT);
      },
    });
    const result = await statusline(deps);
    expect(aborted).toBe(true);
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${PREFIX}context 8%`);
    expect(handlersOf(deps)).toEqual(NONE);
  });

  it('installs no handler for an event of the hook', async () => {
    const deps = make();
    let during: number[] = [];
    const spy: Deps = {
      ...deps,
      readStdin: (maxBytes) => {
        during = handlersOf(deps);
        return deps.readStdin(maxBytes);
      },
    };
    await runLine(['hook', hookNames.events[0]], spy);
    expect(during).toEqual(NONE);
  });
});

describe('factory hook statusline through runCli', () => {
  it('runs before the check of the platform, so it prints on Windows too', async () => {
    const result = await statusline(make({ os: 'win32' }));
    expect(result).toEqual({ code: 0, out: `${PREFIX}context 8%`, err: '' });
  });

  it.each([
    ['an extra word', ['hook', 'statusline', 'extra']],
    ['a flag', ['hook', 'statusline', '--json']],
    ['a flag before the word', ['hook', '--json', 'statusline']],
    ['the word with other letter case', ['hook', 'StatusLine']],
  ])('prints nothing to stdout, one line on stderr and exits 0 for %s', async (_name, argv) => {
    const deps = make({ statusline: OWNER_COMMAND, run: () => exited(0, OWNER_OUTPUT) });
    const before = snapshot(deps);
    const result = await runLine(argv, deps);
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toMatch(ONE_STDERR_LINE);
    expect(deps.calls).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('catches a throw: one line on stderr, an empty stdout and exit 0', async () => {
    const deps = make();
    const throwing: Deps = {
      ...deps,
      readStdin: async () => {
        throw new Error('boom');
      },
    };
    const result = await statusline(throwing);
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toMatch(/^factory hook: internal error: boom\n$/);
  });

  it('does not take the status line word as an event of the hook', () => {
    expect(hookNames.events).not.toContain(hookNames.statusline);
  });

  it('names the status line in the usage of the hook', async () => {
    const result = await runLine(['help', 'hook'], make());
    expect(result.out).toContain(`Usage: factory hook ${hookNames.events.join('|')}|${hookNames.statusline}`);
  });
});
