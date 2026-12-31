import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure, type CliResult } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import type { HookOutcome } from '../../src/hooks/hook.js';
import { blockNames, files, hookNames, roleText, schemaIds, setupFileOf, type HookEvent } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { workerFileTemplatesFor } from '../../src/templates/index.js';
import {
  promptStateOf,
  readOwnCoordinatorSession,
  readWorkerLastSeen,
  writeLastSeen,
  type LastSeen,
} from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { composeRoleText } from '../../src/workers/role-text.js';
import { createFakeDeps, registerRoot, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { runHook } from '../helpers/package-registry.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const HOME = '/h/factory';
const NODE_ID = sampleConfig().core.node.id;
const SESSION = '00000000-0000-4000-8000-000000000001';
const FOLDER = layoutOf(HOME).heartbeatDir;
const FILE = `${FOLDER}/${SESSION}`;
const NOW = '2030-01-02T03:04:05.678Z';

/** The environment that Claude Code gives a hook of a session that factory started. The names are written out: they are the contract. */
const IN_FACTORY = { XDG_STATE_HOME: '/state', FACTORY_HOME: HOME, FACTORY_SESSION: NODE_ID };

const FIXTURE = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'claude', 'payloads.json'), 'utf8')) as {
  readonly hooks: Readonly<Record<HookEvent, Readonly<Record<string, unknown>>>>;
};

interface MakeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly os?: string;
  readonly links?: Readonly<Record<string, string>>;
  /** Default: /w, a folder outside every factory folder. */
  readonly cwd?: string;
}

/** A registered factory folder on a fake file system, with the environment of a hook of its coordinator. */
const make = (options: MakeOptions = {}): FakeDeps => {
  const deps = createFakeDeps({
    cwd: options.cwd ?? '/w',
    env: { ...IN_FACTORY, ...options.env },
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    ...(options.os === undefined ? {} : { os: options.os }),
    ...(options.links === undefined ? {} : { links: options.links }),
  });
  seedConfig(deps, HOME);
  return deps;
};

/** The input of a hook: the captured payload of the event, with some fields changed. */
const payload = (event: HookEvent, fields: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({ ...FIXTURE.hooks[event], ...fields });

const snapshot = (deps: FakeDeps): string => JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',');

const lineOf = (deps: FakeDeps): unknown => JSON.parse(deps.files.get(FILE) ?? 'null');

/** The outcome of a hook that prints nothing and has nothing to report. */
const SILENT = { ok: true, value: { context: null, problems: [] } } as const;

const errorOf = (result: CliResult<HookOutcome>): string => {
  if (result.ok) throw new Error('the hook should have refused');
  return result.error.message;
};

const runLine = async (argv: readonly string[], deps: Deps) => {
  const sink = captureSink();
  const code = await runCli(argv, deps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

describe('factory hook: the last-seen line of each captured payload', () => {
  it.each(hookNames.events)('writes one last-seen line for %s', async (event) => {
    const deps = make({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
    expect(await runHook(deps, [event])).toEqual(SILENT);
    expect(lineOf(deps)).toEqual({
      schema: schemaIds.lastSeen,
      session_id: SESSION,
      event,
      event_at: NOW,
      ...(event === 'SessionStart' ? { start_source: 'startup' } : {}),
      ...(event === 'Stop' ? { finished_at: NOW } : {}),
      context_pct: null,
      pct_at: null,
      session_marker: NODE_ID,
    });
    expect([...deps.files.keys()].filter((path) => path.startsWith(`${FOLDER}/`))).toEqual([FILE]);
  });

  it('writes the line in the factory folder of FACTORY_HOME when the current folder is inside another factory folder', async () => {
    const deps = make({ stdin: payload('Stop'), cwd: '/w/child/deep' });
    deps.seed('/w/child/factory.yaml', 'schema: 2\n');
    deps.seedDir('/w/child/deep');
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(lineOf(deps)).toMatchObject({ event: 'Stop', session_marker: NODE_ID });
  });

  it('keeps the stored percent and its time', async () => {
    const deps = make({ stdin: payload('Stop') });
    const stored = { schema: schemaIds.lastSeen, session_id: SESSION, event: null, event_at: null, context_pct: 42, pct_at: '2030-01-02T03:00:00.000Z' };
    deps.seed(FILE, `${JSON.stringify(stored)}\n`);
    expect((await runHook(deps, ['Stop'])).ok).toBe(true);
    expect(lineOf(deps)).toEqual({ ...stored, event: 'Stop', event_at: NOW, finished_at: NOW });
  });

  it('uses the writer clock instead of the finish time in the Stop input', async () => {
    const deps = make({ stdin: payload('Stop', { finished_at: '2099-01-02T03:04:05.678Z' }) });
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(lineOf(deps)).toHaveProperty('finished_at', NOW);
  });

  it('reads the input with the byte cap of the hook', async () => {
    const deps = make({ stdin: payload('Stop') });
    const caps: number[] = [];
    const spy: Deps = {
      ...deps,
      readStdin: (maxBytes) => {
        caps.push(maxBytes);
        return deps.readStdin(maxBytes);
      },
    };
    await runHook(spy, ['Stop']);
    expect(caps).toEqual([hookNames.maxStdinBytes]);
  });

  it('writes the line of a SessionStart after a compact, with its extra fields', async () => {
    const deps = make({ stdin: payload('SessionStart', { source: 'compact', prompt_id: 'x', model: 'm' }) });
    expect((await runHook(deps, ['SessionStart'])).ok).toBe(true);
    expect(lineOf(deps)).toMatchObject({ session_id: SESSION, event: 'SessionStart', start_source: 'compact' });
  });

  it.each(['future-source', 42])('records an ambiguous session start for an unrecognized source (%s)', async (source) => {
    const deps = make({ stdin: payload('SessionStart', { source }) });
    expect(await runHook(deps, ['SessionStart'])).toEqual(SILENT);
    expect(lineOf(deps)).toMatchObject({ session_id: SESSION, event: 'SessionStart' });
    expect(lineOf(deps)).not.toHaveProperty('start_source');
  });
});

describe('factory hook: the dialog states of the Notification and PreToolUse events', () => {
  const stateOfLine = (deps: FakeDeps): unknown => {
    const line = lineOf(deps) as LastSeen | null;
    return line === null ? null : promptStateOf(line);
  };

  it.each(hookNames.notificationTypes)('writes the state waits for the Notification type %s', async (type) => {
    const deps = make({ stdin: payload('Notification', { [hookNames.inputKeys.notificationType]: type }) });
    expect(await runHook(deps, ['Notification'])).toEqual(SILENT);
    expect(lineOf(deps)).toMatchObject({ event: 'Notification', session_id: SESSION });
    expect(stateOfLine(deps)).toBe('waits');
  });

  it('writes the state busy for PreToolUse', async () => {
    const deps = make({ stdin: payload('PreToolUse') });
    expect(await runHook(deps, ['PreToolUse'])).toEqual(SILENT);
    expect(stateOfLine(deps)).toBe('busy');
  });

  it.each([
    ['the type idle_prompt', { [hookNames.inputKeys.notificationType]: 'idle_prompt' }],
    ['a type that is not on the list', { [hookNames.inputKeys.notificationType]: 'auth_success' }],
    ['an empty type', { [hookNames.inputKeys.notificationType]: '' }],
    ['a type with other letter case', { [hookNames.inputKeys.notificationType]: 'Permission_Prompt' }],
    ['a type that holds a listed type as a part', { [hookNames.inputKeys.notificationType]: 'permission_prompt_x' }],
  ])('writes no line for a Notification with %s, and reports no fault', async (_name, fields) => {
    const deps = make({ stdin: payload('Notification', fields) });
    const before = snapshot(deps);
    expect(await runHook(deps, ['Notification'])).toEqual(SILENT);
    expect(snapshot(deps)).toBe(before);
  });

  it('writes no line for a Notification with no type', async () => {
    const { [hookNames.inputKeys.notificationType]: _type, ...withoutType } = FIXTURE.hooks.Notification;
    const deps = make({ stdin: JSON.stringify(withoutType) });
    const before = snapshot(deps);
    expect(await runHook(deps, ['Notification'])).toEqual(SILENT);
    expect(snapshot(deps)).toBe(before);
  });

  it('keeps the line of an earlier event when an idle_prompt notice arrives', async () => {
    const deps = make({ stdin: payload('Notification', { [hookNames.inputKeys.notificationType]: 'idle_prompt' }) });
    const stored = { schema: schemaIds.lastSeen, session_id: SESSION, event: 'Stop', event_at: NOW, context_pct: null, pct_at: null, session_marker: NODE_ID };
    deps.seed(FILE, `${JSON.stringify(stored)}\n`);
    expect((await runHook(deps, ['Notification'])).ok).toBe(true);
    expect(lineOf(deps)).toEqual(stored);
  });

  it('refuses a type that is not text, and writes nothing', async () => {
    const deps = make({ stdin: payload('Notification', { [hookNames.inputKeys.notificationType]: 7 }) });
    const before = snapshot(deps);
    expect(errorOf(await runHook(deps, ['Notification'])).length).toBeGreaterThan(0);
    expect(snapshot(deps)).toBe(before);
  });

  it.each(hookNames.events)('exits 0 with an empty stdout and empty stderr for %s with a listed input', async (event) => {
    const deps = make({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
    expect(await runLine(['hook', event], deps)).toEqual({ code: 0, out: '', err: '' });
  });

  it.each([
    ['idle_prompt', 'idle_prompt'],
    ['a missing type', undefined],
  ])('exits 0 with an empty stdout and empty stderr for a Notification with %s', async (_name, type) => {
    const fields = type === undefined ? {} : { [hookNames.inputKeys.notificationType]: type };
    const { [hookNames.inputKeys.notificationType]: _type, ...withoutType } = FIXTURE.hooks.Notification;
    const deps = make({ stdin: JSON.stringify({ ...withoutType, ...fields }) });
    const before = snapshot(deps);
    expect(await runLine(['hook', 'Notification'], deps)).toEqual({ code: 0, out: '', err: '' });
    expect(snapshot(deps)).toBe(before);
  });
});

describe('factory hook: refusals of the input', () => {
  it.each([
    ['a session id that is not a UUID', payload('Stop', { session_id: 'not-a-uuid' })],
    ['a session id with upper case letters', payload('Stop', { session_id: SESSION.replace('4000', '4ABC').toUpperCase() })],
    ['a session id that climbs out of the folder', payload('Stop', { session_id: '../../../escape' })],
    ['a session id that is not text', payload('Stop', { session_id: 7 })],
    ['a missing session id', JSON.stringify({ hook_event_name: 'Stop' })],
    ['a missing event name', JSON.stringify({ session_id: SESSION })],
    ['an event name that differs from the argument', payload('Stop', { hook_event_name: 'SessionStart' })],
    ['an event name off the list', payload('Stop', { hook_event_name: 'SubagentStop' })],
    ['an input that is not JSON', 'this is not json'],
    ['an input that is a list', '[]'],
    ['an input that is null', 'null'],
    ['an empty input', ''],
  ])('writes nothing for %s', async (_name, stdin) => {
    const deps = make({ stdin });
    const before = snapshot(deps);
    expect(errorOf(await runHook(deps, ['Stop'])).length).toBeGreaterThan(0);
    expect(snapshot(deps)).toBe(before);
  });

  it.each([
    ['an event that is not on the list', ['SubagentStop']],
    ['an event with other letter case', ['stop']],
    ['the status line word, which is not an event', [hookNames.statusline]],
    ['no event', []],
    ['an extra word after the event', ['Stop', 'extra']],
  ])('writes nothing for %s', async (_name, args) => {
    const deps = make({ stdin: payload('Stop') });
    const before = snapshot(deps);
    expect(errorOf(await runHook(deps, args)).length).toBeGreaterThan(0);
    expect(snapshot(deps)).toBe(before);
  });

  it('writes nothing for an input over the byte cap', async () => {
    const deps = make({ stdin: payload('UserPromptSubmit', { prompt: 'x'.repeat(hookNames.maxStdinBytes) }) });
    const before = snapshot(deps);
    expect(errorOf(await runHook(deps, ['UserPromptSubmit']))).toContain('larger than');
    expect(snapshot(deps)).toBe(before);
  });

  it('does not repeat the rejected input in the reason', async () => {
    const deps = make({ stdin: payload('Stop', { session_id: 'leaky-value-123' }) });
    expect(errorOf(await runHook(deps, ['Stop']))).not.toContain('leaky-value-123');
  });
});

describe('factory hook: the factory folder and the session', () => {
  const refuses = async (deps: FakeDeps): Promise<string> => {
    const before = snapshot(deps);
    const message = errorOf(await runHook(deps, ['Stop']));
    expect(snapshot(deps)).toBe(before);
    return message;
  };

  it('writes nothing for a FACTORY_SESSION that is not an id', async () => {
    expect(await refuses(make({ stdin: payload('Stop'), env: { FACTORY_SESSION: 'Someone Else' } }))).toContain('FACTORY_SESSION');
  });

  it('writes nothing when FACTORY_SESSION is not set', async () => {
    await refuses(make({ stdin: payload('Stop'), env: { FACTORY_SESSION: undefined } }));
  });

  it('writes nothing when FACTORY_SESSION is empty', async () => {
    await refuses(make({ stdin: payload('Stop'), env: { FACTORY_SESSION: '' } }));
  });

  it('writes nothing when FACTORY_HOME is not a folder', async () => {
    await refuses(make({ stdin: payload('Stop'), env: { FACTORY_HOME: '/h/missing' } }));
  });

  it('writes nothing for a folder that holds no config', async () => {
    const deps = make({ stdin: payload('Stop'), env: { FACTORY_HOME: '/h/empty' } });
    deps.seedDir('/h/empty');
    await refuses(deps);
  });

  it('writes nothing for a config that does not parse', async () => {
    const deps = make({ stdin: payload('Stop') });
    deps.seed(`${HOME}/factory.yaml`, 'core: [not closed');
    await refuses(deps);
  });

  it('goes on to write the line for the id of the node', async () => {
    const deps = make({ stdin: payload('Stop') });
    expect((await runHook(deps, ['Stop'])).ok).toBe(true);
    expect(lineOf(deps)).toMatchObject({ event: 'Stop' });
  });
});

describe('factory hook: the id of a worker as the session', () => {
  const WORKER_ID = 'fix-login';
  const paths = workerPathsOf(HOME, WORKER_ID);

  /** A node with the record of a worker in its registry, and the environment of a hook of that worker. */
  const makeWorker = async (options: MakeOptions = {}): Promise<FakeDeps> => {
    const deps = make({ stdin: payload('Stop'), ...options, env: { FACTORY_SESSION: WORKER_ID, ...options.env } });
    const written = await writeWorkerRecord(deps, HOME, {
      id: WORKER_ID,
      project: 'web',
      workCopy: '/h/factory/work-copies/web/fix-login',
      branch: 'worker/fix-login',
    });
    expect(written.ok).toBe(true);
    return deps;
  };

  const refuses = async (deps: FakeDeps): Promise<string> => {
    const before = snapshot(deps);
    const message = errorOf(await runHook(deps, ['Stop']));
    expect(snapshot(deps)).toBe(before);
    return message;
  };

  it('writes the last-seen line of the session for the id of a worker that has a record', async () => {
    const deps = await makeWorker();
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(lineOf(deps)).toEqual({
      schema: schemaIds.lastSeen,
      session_id: SESSION,
      event: 'Stop',
      event_at: NOW,
      finished_at: NOW,
      context_pct: null,
      pct_at: null,
      session_marker: WORKER_ID,
    });
    expect([...deps.files.keys()].filter((path) => path.startsWith(`${FOLDER}/`))).toEqual([FILE]);
  });

  it.each(hookNames.events)('writes the line for %s from a worker', async (event) => {
    const deps = await makeWorker({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
    expect((await runHook(deps, [event])).ok).toBe(true);
    expect(lineOf(deps)).toMatchObject({ session_id: SESSION, event });
  });

  it('writes the line and no pointer for a worker that has no folder, and ends with exit 0', async () => {
    const deps = make({ stdin: payload('Stop'), env: { FACTORY_SESSION: WORKER_ID } });
    expect(await runLine(['hook', 'Stop'], deps)).toEqual({ code: 0, out: '', err: '' });
    expect(lineOf(deps)).toMatchObject({ event: 'Stop', session_marker: WORKER_ID });
    expect([...deps.files.keys(), ...deps.dirs].filter((path) => path.startsWith(paths.dir))).toEqual([]);
  });

  it('writes the line and the pointer for the id of a worker that has a folder and no record', async () => {
    const deps = make({ stdin: payload('Stop'), env: { FACTORY_SESSION: WORKER_ID } });
    deps.seedDir(paths.dir);
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(lineOf(deps)).toMatchObject({ event: 'Stop', session_marker: WORKER_ID });
    expect(deps.files.get(paths.lastSessionFile)).toBe(`${SESSION}\n`);
  });

  it.each([
    ['an id that is not a slug', 'Fix_Login'],
    ['an id that climbs out of the folder', '../../escape'],
    ['an id with a path separator', 'a/b'],
    ['an empty id', ''],
  ])('writes nothing for %s, and touches no path of the registry', async (_name, id) => {
    const deps = await makeWorker({ env: { FACTORY_SESSION: id } });
    const before = snapshot(deps);
    const touched: string[] = [];
    const watched = withFsWatch(deps, (method, path) => touched.push(`${method} ${path}`));
    expect(errorOf(await runHook(watched, ['Stop'])).length).toBeGreaterThan(0);
    expect(touched.filter((call) => call.includes(layoutOf(HOME).workersDir))).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('does not read the record of the worker', async () => {
    const deps = await makeWorker();
    deps.files.set(paths.recordFile, 'not json');
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(lineOf(deps)).toMatchObject({ event: 'Stop', session_marker: WORKER_ID });
  });

  it('writes nothing for a worker record in a folder that holds no config', async () => {
    const deps = await makeWorker({ env: { FACTORY_HOME: '/h/empty' } });
    deps.seedDir('/h/empty');
    await refuses(deps);
  });

  it('does not read the registry for the id of the node', async () => {
    const deps = await makeWorker({ env: { FACTORY_SESSION: NODE_ID } });
    const touched: string[] = [];
    const watched = withFsWatch(deps, (method, path) => touched.push(`${method} ${path}`));
    expect((await runHook(watched, ['Stop'])).ok).toBe(true);
    expect(touched.filter((call) => call.includes(layoutOf(HOME).workersDir))).toEqual([]);
    expect(lineOf(deps)).toMatchObject({ event: 'Stop' });
  });

  it('exits 0 with an empty stdout and writes the line, through runCli', async () => {
    const deps = await makeWorker();
    expect(await runLine(['hook', 'Stop'], deps)).toEqual({ code: 0, out: '', err: '' });
    expect(lineOf(deps)).toMatchObject({ event: 'Stop', session_id: SESSION });
  });

  describe('the session pointer of the worker', () => {
    const NEXT_SESSION = '00000000-0000-4000-8000-000000000002';

    it('records the session of the event in the folder of the worker, so a reader finds the line from the worker id', async () => {
      const deps = await makeWorker();
      expect((await runHook(deps, ['Stop'])).ok).toBe(true);
      expect(deps.files.get(paths.lastSessionFile)).toBe(`${SESSION}\n`);
      const read = await readWorkerLastSeen(deps, HOME, WORKER_ID);
      expect(read).toMatchObject({ ok: true, value: { state: 'valid', line: { session_id: SESSION, event: 'Stop' } } });
    });

    it.each(hookNames.events)('records the pointer for %s', async (event) => {
      const deps = await makeWorker({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
      expect((await runHook(deps, [event])).ok).toBe(true);
      expect(deps.files.get(paths.lastSessionFile)).toBe(`${SESSION}\n`);
    });

    it('moves the pointer to the new session when the worker gets a new session id', async () => {
      const deps = await makeWorker();
      await runHook(deps, ['Stop']);
      const restarted: FakeDeps = { ...deps, readStdin: async () => ok(payload('SessionStart', { session_id: NEXT_SESSION })) };
      expect((await runHook(restarted, ['SessionStart'])).ok).toBe(true);
      expect(deps.files.get(paths.lastSessionFile)).toBe(`${NEXT_SESSION}\n`);
      expect(await readWorkerLastSeen(deps, HOME, WORKER_ID)).toMatchObject({
        ok: true,
        value: { state: 'valid', line: { session_id: NEXT_SESSION, event: 'SessionStart' } },
      });
    });

    it('writes the pointer one time for two events of one session, and again with a flush for a new session id', async () => {
      const deps = await makeWorker();
      deps.syncedWrites.length = 0;
      const writes = () => deps.atomicWrites.filter((path) => path === paths.lastSessionFile).length;
      await runHook(deps, ['Stop']);
      await runHook(deps, ['Stop']);
      expect(writes()).toBe(1);
      const restarted: FakeDeps = { ...deps, readStdin: async () => ok(payload('SessionStart', { session_id: NEXT_SESSION })) };
      await runHook(restarted, ['SessionStart']);
      expect(writes()).toBe(2);
      // The background counts are above 0, so each Stop writes and flushes them.
      const counts = `${layoutOf(HOME).backgroundDir}/${WORKER_ID}.json`;
      expect(deps.syncedWrites).toEqual([paths.lastSessionFile, counts, counts, paths.lastSessionFile]);
    });

    it('writes no worker pointer for the session of the node', async () => {
      const deps = await makeWorker({ env: { FACTORY_SESSION: NODE_ID } });
      expect((await runHook(deps, ['Stop'])).ok).toBe(true);
      expect(deps.files.has(paths.lastSessionFile)).toBe(false);
      expect([...deps.files.keys()].filter((path) => path.startsWith(layoutOf(HOME).workersDir))).toEqual([paths.recordFile]);
    });

    it('writes no pointer when the line is not written', async () => {
      const deps = await makeWorker();
      deps.seedDir(FILE);
      expect(errorOf(await runHook(deps, ['Stop']))).toContain(FILE);
      expect(deps.files.has(paths.lastSessionFile)).toBe(false);
    });

    it.each([
      ['the node', NODE_ID],
      ['another worker', 'fix-search'],
    ])('does not rewrite the line of a session of %s, and writes no pointer for it', async (_name, other) => {
      const deps = await makeWorker();
      await writeLastSeen(deps, HOME, SESSION, { kind: 'event', event: 'SessionStart' }, other);
      const before = deps.files.get(FILE);
      expect(errorOf(await runHook(deps, ['Stop']))).toContain(other);
      expect(deps.files.get(FILE)).toBe(before);
      expect(deps.files.has(paths.lastSessionFile)).toBe(false);
    });

    it('exits 0 and records the pointer through runCli', async () => {
      const deps = await makeWorker();
      expect(await runLine(['hook', 'Stop'], deps)).toEqual({ code: 0, out: '', err: '' });
      expect(deps.files.get(paths.lastSessionFile)).toBe(`${SESSION}\n`);
    });
  });

  describe('the session pointer of the coordinator', () => {
    const NEXT_SESSION = '00000000-0000-4000-8000-000000000002';
    const POINTER = layoutOf(HOME).coordinatorLastSessionFile;
    const asNode = (options: MakeOptions = {}): Promise<FakeDeps> =>
      makeWorker({ ...options, env: { FACTORY_SESSION: NODE_ID, ...options.env } });
    const ownRead = async (deps: Deps) => {
      const read = await readOwnCoordinatorSession(deps, HOME);
      if (!read.ok) throw new Error(read.error.message);
      return read.value;
    };

    it('records the session of the event with the marker of the node, so a reader finds the owned id', async () => {
      const deps = await asNode();
      expect((await runHook(deps, ['Stop'])).ok).toBe(true);
      expect(deps.files.get(POINTER)).toBe(`${SESSION}\n`);
      expect(lineOf(deps)).toMatchObject({ session_id: SESSION, session_marker: NODE_ID });
      expect(await ownRead(deps)).toMatchObject({ state: 'valid', sessionId: SESSION });
    });

    it.each(hookNames.events)('records the pointer for %s', async (event) => {
      const deps = await asNode({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
      expect((await runHook(deps, [event])).ok).toBe(true);
      expect(deps.files.get(POINTER)).toBe(`${SESSION}\n`);
    });

    it('moves the pointer to the new session when the coordinator gets a new session id', async () => {
      const deps = await asNode();
      await runHook(deps, ['Stop']);
      const restarted: FakeDeps = { ...deps, readStdin: async () => ok(payload('SessionStart', { session_id: NEXT_SESSION })) };
      expect((await runHook(restarted, ['SessionStart'])).ok).toBe(true);
      expect(deps.files.get(POINTER)).toBe(`${NEXT_SESSION}\n`);
      expect(await ownRead(deps)).toMatchObject({ state: 'valid', sessionId: NEXT_SESSION });
    });

    it('writes the pointer one time for two events of one session, and again with a flush for a new session id', async () => {
      const deps = await asNode();
      deps.syncedWrites.length = 0;
      const writes = () => deps.atomicWrites.filter((path) => path === POINTER).length;
      await runHook(deps, ['Stop']);
      await runHook(deps, ['Stop']);
      expect(writes()).toBe(1);
      const restarted: FakeDeps = { ...deps, readStdin: async () => ok(payload('SessionStart', { session_id: NEXT_SESSION })) };
      await runHook(restarted, ['SessionStart']);
      expect(writes()).toBe(2);
      const counts = `${layoutOf(HOME).backgroundDir}/${NODE_ID}.json`;
      expect(deps.syncedWrites).toEqual([POINTER, counts, counts, POINTER]);
    });

    it('writes no coordinator pointer for the session of a worker', async () => {
      const deps = await makeWorker();
      expect((await runHook(deps, ['Stop'])).ok).toBe(true);
      expect(deps.files.has(paths.lastSessionFile)).toBe(true);
      expect(deps.files.has(POINTER)).toBe(false);
    });

    it('writes no pointer when the line is not written', async () => {
      const deps = await asNode();
      deps.seedDir(FILE);
      expect(errorOf(await runHook(deps, ['Stop']))).toContain(FILE);
      expect(deps.files.has(POINTER)).toBe(false);
    });

    it.each([
      ['a worker', WORKER_ID],
      ['another node', 'other-node'],
    ])('does not rewrite the line of a session of %s, and writes no pointer for it', async (_name, other) => {
      const deps = await asNode();
      await writeLastSeen(deps, HOME, SESSION, { kind: 'event', event: 'SessionStart' }, other);
      const before = deps.files.get(FILE);
      expect(errorOf(await runHook(deps, ['Stop']))).toContain(other);
      expect(deps.files.get(FILE)).toBe(before);
      expect(deps.files.has(POINTER)).toBe(false);
    });

    it('exits 0 and records the pointer through runCli', async () => {
      const deps = await asNode();
      expect(await runLine(['hook', 'Stop'], deps)).toEqual({ code: 0, out: '', err: '' });
      expect(deps.files.get(POINTER)).toBe(`${SESSION}\n`);
    });
  });

});

describe('factory hook: outside a factory session', () => {
  it.each([[undefined], ['']])('does nothing and exits 0 when FACTORY_HOME is %j', async (value) => {
    const deps = make({ stdin: payload('Stop'), env: { FACTORY_HOME: value } });
    const before = snapshot(deps);
    const calls: string[] = [];
    const watched = withFsWatch(deps, (method) => calls.push(method));
    expect(await runLine(['hook', 'Stop'], {
      ...watched,
      readStdin: async (...args) => {
        calls.push('readStdin');
        return watched.readStdin(...args);
      },
    })).toEqual({ code: 0, out: '', err: '' });
    expect(calls).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });
});

describe('factory hook: the role text of a worker session', () => {
  const WORKER_ID = 'fix-login';
  const SETUP = 'Write tests first.\n';
  const REL = setupFileOf(blockNames.setupWorker);
  const SETUP_FILE = layoutOf(HOME).setupWorkerFile;
  const DECOY_FILE = layoutOf(HOME).workerMd;
  const paths = workerPathsOf(HOME, WORKER_ID);

  const textOf = (setup: string | null): string => composeRoleText(workerFileTemplatesFor(sampleConfig(), setup));
  const outputOf = (text: string): string =>
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } });
  const reasonLine = (reason: string): string => `factory hook: ${reason}\n`;

  /** What a worker gets for a setup file with a fault: the package rules, and one last line that names the fault. */
  const faultOutput = (reason: string): string => outputOf(`${textOf(null)}\n\nThe setup text is missing here: ${reason}.`);
  const MARKER = '<!-- factory:begin safety v1 sha256=abc -->\n';
  const MARKER_REASON = 'setup/roles/worker.md holds a line that starts a managed block';

  interface World extends MakeOptions {
    /** The text of the setup file, or null for no file. */
    readonly text?: string | null;
  }

  /** A node with a worker that has a record, a setup file, and the environment of a SessionStart of that worker. */
  const makeStart = async (world: World = {}): Promise<FakeDeps> => {
    const { text = SETUP, ...options } = world;
    const deps = make({ stdin: payload('SessionStart'), ...options, env: { FACTORY_SESSION: WORKER_ID, ...options.env } });
    const written = await writeWorkerRecord(deps, HOME, {
      id: WORKER_ID,
      project: 'web',
      workCopy: '/h/factory/work-copies/web/fix-login',
      branch: 'worker/fix-login',
    });
    expect(written.ok).toBe(true);
    if (text !== null) deps.seed(SETUP_FILE, text);
    return deps;
  };

  /** Run the hook of an event through the router, and keep each write to stdout and to stderr apart. */
  const ranFor = async (deps: Deps, event: HookEvent = 'SessionStart') => {
    const sink = captureSink();
    const code = await runCli(['hook', event], deps, sink);
    return { code, out: sink.out, err: sink.errors };
  };

  const touchedBy = (deps: FakeDeps): { readonly watched: FakeDeps; readonly setupCalls: () => string[] } => {
    const calls: string[] = [];
    return {
      watched: withFsWatch(deps, (method, path) => calls.push(`${method} ${path}`)),
      setupCalls: () => calls.filter((call) => call.includes('setup')),
    };
  };

  it('prints one JSON object that starts with the source line and holds the package worker rules and the setup text', async () => {
    const ran = await ranFor(await makeStart());
    expect(ran).toEqual({ code: 0, out: [outputOf(textOf(SETUP))], err: [] });
    const printed = JSON.parse(ran.out[0] ?? '') as { hookSpecificOutput: { additionalContext: string } };
    const text = printed.hookSpecificOutput.additionalContext;
    expect(text.split('\n')[0]).toBe(roleText.sourceLine);
    expect(text.endsWith(SETUP)).toBe(true);
  });

  it('prints the setup text in a folder of the factory list', async () => {
    const deps = await makeStart();
    registerRoot(deps, HOME, NODE_ID);
    seedConfig(deps, HOME, sampleConfig());
    expect(await ranFor(deps)).toEqual({ code: 0, out: [outputOf(textOf(SETUP))], err: [] });
  });

  it('reads no factory file for a plain notification', async () => {
    const deps = await makeStart({ stdin: payload('Notification', { notification_type: 'idle_prompt_other' }) });
    const calls: string[] = [];
    const ran = await ranFor(withFsWatch(deps, (method, path) => calls.push(`${method} ${path}`)), 'Notification');
    expect(ran).toEqual({ code: 0, out: [], err: [] });
    expect(calls).toEqual([]);
  });

  it.each(['startup', 'resume', 'clear', 'compact'])('prints the same text at a session start with the source %s', async (source) => {
    const deps = await makeStart({ stdin: payload('SessionStart', { source }) });
    expect(await ranFor(deps)).toEqual({ code: 0, out: [outputOf(textOf(SETUP))], err: [] });
    expect(lineOf(deps)).toMatchObject({ start_source: source });
  });

  it('prints the package worker rules alone when the setup file is absent', async () => {
    const ran = await ranFor(await makeStart({ text: null }));
    expect(ran).toEqual({ code: 0, out: [outputOf(textOf(null))], err: [] });
  });

  it('never reads the rendered worker file, and prints no text of it', async () => {
    const deps = await makeStart();
    deps.seed(DECOY_FILE, 'DECOY TEXT');
    const calls: string[] = [];
    const ran = await ranFor(withFsWatch(deps, (method, path) => calls.push(`${method} ${path}`)));
    expect(ran.out).toEqual([outputOf(textOf(SETUP))]);
    expect(ran.out.join('')).not.toContain('DECOY');
    expect(calls.filter((call) => call.includes(DECOY_FILE))).toEqual([]);
  });

  it('prints no text of a decoy file that the inbox variable, the project folder variable or a field of the input names', async () => {
    const DECOYS = '/decoy';
    const deps = await makeStart({
      cwd: `${DECOYS}/cwd`,
      env: { FACTORY_INBOX: `${DECOYS}/inbox`, CLAUDE_PROJECT_DIR: `${DECOYS}/project` },
      stdin: payload('SessionStart', { cwd: `${DECOYS}/cwd`, transcript_path: `${DECOYS}/transcript.jsonl`, source: `${DECOYS}/source.md` }),
    });
    const decoyFiles = [
      `${DECOYS}/inbox/assignment.md`,
      `${DECOYS}/project/${REL}`,
      `${DECOYS}/cwd/${REL}`,
      `${DECOYS}/transcript.jsonl`,
      `${DECOYS}/source.md`,
    ];
    for (const file of decoyFiles) deps.seed(file, 'DECOY TEXT');
    const calls: string[] = [];
    const ran = await ranFor(withFsWatch(deps, (method, path) => calls.push(`${method} ${path}`)));
    expect(ran).toEqual({ code: 0, out: [outputOf(textOf(SETUP))], err: [] });
    expect(calls.filter((call) => call.includes(DECOYS))).toEqual([]);
  });

  it('prints nothing to stdout for the SessionStart of the coordinator, and reads no setup file', async () => {
    const deps = make({ stdin: payload('SessionStart') });
    deps.seed(SETUP_FILE, SETUP);
    const { watched, setupCalls } = touchedBy(deps);
    expect(await ranFor(watched)).toEqual({ code: 0, out: [], err: [] });
    expect(setupCalls()).toEqual([]);
  });

  it.each(hookNames.events.filter((event) => event !== 'SessionStart'))(
    'prints nothing to stdout for %s of a worker, and reads no setup file',
    async (event) => {
      const deps = await makeStart({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
      const { watched, setupCalls } = touchedBy(deps);
      expect(await ranFor(watched, event)).toEqual({ code: 0, out: [], err: [] });
      expect(setupCalls()).toEqual([]);
    },
  );

  it.each([
    ['no home variable', { FACTORY_HOME: undefined }],
    ['an empty session marker', { FACTORY_SESSION: '' }],
    ['an id that is not a slug', { FACTORY_SESSION: '../fix-login' }],
  ])('prints nothing to stdout for %s, with a decoy file in place', async (_name, env) => {
    const deps = await makeStart({ env });
    deps.seed(DECOY_FILE, 'DECOY TEXT');
    const { watched, setupCalls } = touchedBy(deps);
    const ran = await ranFor(watched);
    expect(ran.code).toBe(0);
    expect(ran.out).toEqual([]);
    expect(setupCalls()).toEqual([]);
  });

  describe('an input that the hook cannot use', () => {
    const BAD_INPUTS = [
      ['a session id that is not a UUID', payload('SessionStart', { session_id: 'leaky-value-123' })],
      ['an event name that differs from the argument', payload('SessionStart', { hook_event_name: 'Stop' })],
      ['an input that is not JSON', 'this is not json'],
      ['an empty input', ''],
      ['an input over the byte cap', payload('SessionStart', { source: 'x'.repeat(hookNames.maxStdinBytes) })],
    ] as const;

    it.each(BAD_INPUTS)(
      'prints no context and one reason for the SessionStart of a worker with %s, and records no session',
      async (_name, stdin) => {
        const deps = await makeStart({ stdin });
        const before = snapshot(deps);
        const ran = await ranFor(deps);
        expect(ran).toMatchObject({ code: 0, out: [] });
        expect(ran.err).toHaveLength(1);
        expect(ran.err.join('')).not.toContain('leaky-value-123');
        expect(snapshot(deps)).toBe(before);
      },
    );

    it.each(BAD_INPUTS)('prints nothing to stdout for the SessionStart of the coordinator with %s', async (_name, stdin) => {
      const deps = make({ stdin });
      const before = snapshot(deps);
      const ran = await ranFor(deps);
      expect(ran.code).toBe(0);
      expect(ran.out).toEqual([]);
      expect(ran.err).toHaveLength(1);
      expect(snapshot(deps)).toBe(before);
    });

    it.each([
      ['an id that is not a slug', { FACTORY_SESSION: '../fix-login' }],
      ['an empty session marker', { FACTORY_SESSION: '' }],
    ])('prints nothing to stdout for %s: a fault of the identity cannot prove a worker', async (_name, env) => {
      const deps = await makeStart({ env, stdin: 'this is not json' });
      const ran = await ranFor(deps);
      expect(ran.code).toBe(0);
      expect(ran.out).toEqual([]);
      expect(ran.err).toHaveLength(1);
    });

    it.each(hookNames.events.filter((event) => event !== 'SessionStart'))(
      'prints nothing to stdout for %s of a worker with an input that is not JSON',
      async (event) => {
        const ran = await ranFor(await makeStart({ stdin: 'this is not json' }), event);
        expect(ran.code).toBe(0);
        expect(ran.out).toEqual([]);
        expect(ran.err).toHaveLength(1);
      },
    );
  });

  describe('a check that fails', () => {
    const changed = async (change: (deps: FakeDeps) => void, world: World = {}): Promise<FakeDeps> => {
      const deps = await makeStart(world);
      change(deps);
      return deps;
    };

    it.each([
      ['text above the cap', `the role text has ${textOf('x'.repeat(9_000)).length} characters, and the cap is 9000 characters`, () => makeStart({ text: 'x'.repeat(9_000) })],
      ['bytes that are not UTF-8', 'setup/roles/worker.md is not UTF-8 text', () => changed((deps) => deps.invalidUtf8.add(SETUP_FILE))],
      ['a folder in place of the file', 'setup/roles/worker.md cannot be read', () => changed((deps) => {
        deps.files.delete(SETUP_FILE);
        deps.seedDir(SETUP_FILE);
      })],
      ['a block marker', MARKER_REASON, () => makeStart({ text: MARKER })],
    ])('prints the package worker rules and one reason for %s, and records the session', async (_name, reason, build) => {
      const deps = await build();
      expect(await ranFor(deps)).toEqual({ code: 0, out: [faultOutput(reason)], err: [reasonLine(reason)] });
      expect(lineOf(deps)).toMatchObject({ event: 'SessionStart', session_marker: WORKER_ID });
    });

    it('prints no context for a config that is not usable, gives the reason, and records the session', async () => {
      const deps = await changed((made) => made.seed(`${HOME}/${files.localConfig}`, 'core: [not closed'));
      expect(await ranFor(deps)).toEqual({ code: 0, out: [], err: [reasonLine('no role text: the config is not usable')] });
      expect(lineOf(deps)).toMatchObject({ event: 'SessionStart', session_marker: WORKER_ID });
    });

    it('prints no text of a setup file with a fault, and no path of the folder', async () => {
      const ran = await ranFor(await makeStart({ text: `Secret words.\n${MARKER}` }));
      expect(`${ran.out.join('')}${ran.err.join('')}`).not.toMatch(/Secret|\/h\/factory/);
    });

    it('prints no context and one fixed reason when the read throws, and drops the text of the throw', async () => {
      const deps = await makeStart();
      const throwing: Deps = {
        ...deps,
        fs: {
          ...deps.fs,
          statInfo: async (path) => {
            if (path === SETUP_FILE) throw new Error('boom /private/path');
            return deps.fs.statInfo(path);
          },
        },
      };
      expect(await ranFor(throwing)).toEqual({ code: 0, out: [], err: [reasonLine('no role text: it cannot be read')] });
      expect(lineOf(deps)).toMatchObject({ event: 'SessionStart', session_marker: WORKER_ID });
    });

    it('prints the role text and one fixed reason when the write of the last-seen line throws', async () => {
      const deps = await makeStart();
      const throwing: Deps = {
        ...deps,
        now: () => {
          throw new Error('boom /private/path');
        },
      };
      expect(await ranFor(throwing)).toEqual({ code: 0, out: [outputOf(textOf(SETUP))], err: [reasonLine('the session was not recorded')] });
    });
  });

  describe('the read and the write of the last-seen line do not depend on each other', () => {
    it('writes the last-seen line and the pointer of the worker when the setup file has a fault', async () => {
      const deps = await makeStart({ text: MARKER });
      expect((await ranFor(deps)).out).toEqual([faultOutput(MARKER_REASON)]);
      expect(lineOf(deps)).toMatchObject({ event: 'SessionStart', session_id: SESSION, session_marker: WORKER_ID });
      expect(deps.files.get(paths.lastSessionFile)).toBe(`${SESSION}\n`);
    });

    it('prints the role text and one line for the problem when the write of the last-seen line fails', async () => {
      const deps = await makeStart();
      deps.seed(FOLDER, 'text\n');
      const ran = await ranFor(deps);
      expect(ran.code).toBe(0);
      expect(ran.out).toEqual([outputOf(textOf(SETUP))]);
      expect(ran.err).toHaveLength(1);
      expect(ran.err[0]).toMatch(/^factory hook: [^\n]+\n$/);
      expect(ran.err[0]).toContain(FOLDER);
      expect(deps.files.has(FILE)).toBe(false);
    });

    it('prints the package worker rules and one line for each of two problems when the setup file and the write both fail', async () => {
      const deps = await makeStart({ text: MARKER });
      deps.seed(FOLDER, 'text\n');
      const ran = await ranFor(deps);
      expect(ran.out).toEqual([faultOutput(MARKER_REASON)]);
      expect(ran.err).toHaveLength(2);
      expect(ran.err).toContain(reasonLine(MARKER_REASON));
    });

    it('stops at a failed write of the last-seen line for another event of a worker', async () => {
      const deps = await makeStart({ stdin: payload('Stop') });
      deps.seed(FOLDER, 'text\n');
      expect(errorOf(await runHook(deps, ['Stop']))).toContain(FOLDER);
      expect((await ranFor(deps, 'Stop')).out).toEqual([]);
    });

    it('stops at a failed write of the last-seen line for the SessionStart of the coordinator', async () => {
      const deps = make({ stdin: payload('SessionStart') });
      deps.seed(FOLDER, 'text\n');
      expect(errorOf(await runHook(deps, ['SessionStart']))).toContain(FOLDER);
      expect((await ranFor(deps)).out).toEqual([]);
    });
  });
});

describe('factory hook: the background counts of a Stop event', () => {
  const COUNTS = `${layoutOf(HOME).backgroundDir}/${NODE_ID}.json`;
  const POINTER = layoutOf(HOME).coordinatorLastSessionFile;
  const countsOf = (deps: FakeDeps): unknown => (JSON.parse(deps.files.get(COUNTS) ?? 'null') as { readonly counts: unknown }).counts;

  it('writes the counts of the captured payload', async () => {
    const deps = make({ stdin: payload('Stop') });
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(countsOf(deps)).toEqual({ command: 1, monitor: 1, agent: 1, wakeup: 1, other: 0 });
  });

  it.each(hookNames.events.filter((event) => event !== 'Stop'))('writes no counts at %s', async (event) => {
    const lists = { background_tasks: [], session_crons: [] };
    const deps = make({ stdin: payload(event, lists) });
    expect(await runHook(deps, [event])).toEqual(SILENT);
    expect(deps.files.has(COUNTS)).toBe(false);
  });

  it('keeps the event and the good entries when an entry has a wrong field', async () => {
    const deps = make({
      stdin: payload('Stop', {
        background_tasks: [{ type: 5, status: 'running' }, { type: 'shell', status: 'running' }],
        session_crons: 'none',
      }),
    });
    expect(await runHook(deps, ['Stop'])).toEqual(SILENT);
    expect(lineOf(deps)).toMatchObject({ event: 'Stop' });
    expect(countsOf(deps)).toEqual({ command: 1, monitor: 0, agent: 0, wakeup: null, other: 1 });
  });

  it.each([
    ['a count above 0', [{ type: 'shell', status: 'running' }], 2],
    ['no count above 0', [], 1],
  ])('writes the counts again at the next Stop only with %s', async (_name, tasks, writes) => {
    const deps = make({ stdin: payload('Stop', { background_tasks: tasks, session_crons: [] }) });
    await runHook(deps, ['Stop']);
    await runHook(deps, ['Stop']);
    expect(deps.atomicWrites.filter((path) => path === COUNTS)).toHaveLength(writes);
  });

  it('writes the line and the pointer before the counts', async () => {
    const deps = make({ stdin: payload('Stop') });
    const paths: string[] = [];
    const watched = withFsWatch(deps, (method, path) => {
      if (method === 'writeTextAtomic') paths.push(path);
    });
    expect(await runHook(watched, ['Stop'])).toEqual(SILENT);
    expect(paths).toEqual([FILE, POINTER, COUNTS]);
  });

  it('prints one line, keeps the record and exits 0 when the counts can not be written', async () => {
    const deps = make({ stdin: payload('Stop') });
    const faulty = withFailingWrites(deps, (path) => path === COUNTS);
    expect(await runLine(['hook', 'Stop'], faulty)).toEqual({ code: 0, out: '', err: `factory hook: cannot write ${COUNTS}: disk full\n` });
    expect(lineOf(deps)).toMatchObject({ event: 'Stop' });
    expect(deps.files.get(POINTER)).toBe(`${SESSION}\n`);
  });

  it('keeps the record and gives one problem with no text of the input when the file system throws', async () => {
    const deps = make({ stdin: payload('Stop') });
    const throwing = withFsWatch(deps, (_method, path) => {
      if (path === COUNTS) throw new Error('placeholder command');
    });
    expect(await runHook(throwing, ['Stop'])).toEqual({
      ok: true, value: { context: null, problems: ['the background counts were not recorded'] },
    });
    expect(lineOf(deps)).toMatchObject({ event: 'Stop' });
  });

  it.each([
    ['the write of the pointer fails', false],
    ['the pointer is written and its flush fails', true],
  ])('replaces the older counts of the session when %s', async (_name, written) => {
    const deps = make({ stdin: payload('Stop') });
    await runHook(deps, ['Stop']);
    deps.seed(POINTER, 'not a session id\n');
    const next: FakeDeps = { ...deps, readStdin: async () => ok(payload('Stop', { background_tasks: [], session_crons: [] })) };
    const faulty: FakeDeps = {
      ...next,
      fs: {
        ...next.fs,
        writeTextAtomic: async (path, ...rest) => {
          if (path !== POINTER) return next.fs.writeTextAtomic(path, ...rest);
          if (written) await next.fs.writeTextAtomic(path, ...rest);
          return failure(`cannot write ${path}: disk fault`);
        },
      },
    };
    expect(await runLine(['hook', 'Stop'], faulty)).toEqual({ code: 0, out: '', err: `factory hook: cannot write ${POINTER}: disk fault\n` });
    expect(countsOf(deps)).toEqual({ command: 0, monitor: 0, agent: 0, wakeup: 0, other: 0 });
  });

  it('names both faults when the pointer and the counts can not be written', async () => {
    const deps = make({ stdin: payload('Stop') });
    const faulty = withFailingWrites(deps, (path) => path === POINTER || path === COUNTS);
    expect(await runHook(faulty, ['Stop'])).toEqual({
      ok: true, value: { context: null, problems: [`cannot write ${POINTER}: disk full`, `cannot write ${COUNTS}: disk full`] },
    });
  });

  it('writes no counts for a session of another owner', async () => {
    const deps = make({ stdin: payload('Stop') });
    await writeLastSeen(deps, HOME, SESSION, { kind: 'event', event: 'SessionStart' }, 'other-node');
    expect(errorOf(await runHook(deps, ['Stop']))).toContain('other-node');
    expect(deps.files.has(COUNTS)).toBe(false);
  });
});

describe('factory hook: the transcript is never opened', () => {
  const transcript = String(FIXTURE.hooks.Stop['transcript_path']);

  it.each(hookNames.events)('records no call on the transcript path of %s, and the line holds no path', async (event) => {
    const deps = make({ stdin: JSON.stringify(FIXTURE.hooks[event]) });
    deps.seed(transcript, 'the words of a private conversation');
    const seen: string[] = [];
    const watched = withFsWatch(deps, (method, path) => seen.push(`${method} ${path}`));
    expect((await runHook(watched, [event])).ok).toBe(true);
    expect(seen.filter((call) => call.includes('transcripts'))).toEqual([]);
    expect(deps.files.get(transcript)).toBe('the words of a private conversation');
    const text = deps.files.get(FILE) ?? '';
    expect(text).not.toContain('transcript');
    expect(text).not.toContain('placeholder');
  });

  it('holds no other field of the input in the line, such as the working folder or the prompt', async () => {
    const deps = make({ stdin: payload('UserPromptSubmit') });
    await runHook(deps, ['UserPromptSubmit']);
    expect(Object.keys(lineOf(deps) as Record<string, unknown>).sort()).toEqual(
      ['context_pct', 'event', 'event_at', 'pct_at', 'schema', 'session_id', 'session_marker'],
    );
  });
});

describe('factory hook through runCli: exit 0 and an empty stdout on every path', () => {
  const stopInput = payload('Stop');
  const brokenConfig = (): FakeDeps => {
    const deps = make({ stdin: stopInput });
    deps.seed(`${HOME}/factory.yaml`, 'core: [not closed');
    return deps;
  };

  it.each([
    ['a bad payload', ['hook', 'Stop'], () => make({ stdin: 'oops' })],
    ['an unknown event', ['hook', 'SubagentStop'], () => make({ stdin: stopInput })],
    ['a broken config', ['hook', 'Stop'], brokenConfig],
    ['no FACTORY_HOME', ['hook', 'Stop'], () => make({ stdin: stopInput, env: { FACTORY_HOME: undefined } })],
    ['no event', ['hook'], () => make({ stdin: stopInput })],
    ['an unknown flag', ['hook', '--bogus', 'Stop'], () => make({ stdin: stopInput })],
    ['the help flag', ['hook', '--help'], () => make({ stdin: stopInput })],
    ['the json flag', ['hook', 'Stop', '--json'], () => make({ stdin: stopInput })],
    ['a session marker that is not an id', ['hook', 'Stop'], () => make({ stdin: stopInput, env: { FACTORY_SESSION: 'Not An Id' } })],
    ['a heartbeat folder that is a link', ['hook', 'Stop'], () => make({ stdin: stopInput, links: { [FOLDER]: '/elsewhere' } })],
  ])('exits 0 and prints nothing to stdout for %s', async (_name, argv, build) => {
    const result = await runLine(argv, build());
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
  });

  it('exits 0 on Windows too, before the check of the platform', async () => {
    const result = await runLine(['hook', 'Stop'], make({ stdin: stopInput, os: 'win32' }));
    expect(result).toEqual({ code: 0, out: '', err: '' });
  });

  it('prints nothing at all when it writes the line', async () => {
    const deps = make({ stdin: stopInput });
    expect(await runLine(['hook', 'Stop'], deps)).toEqual({ code: 0, out: '', err: '' });
    expect(lineOf(deps)).toMatchObject({ event: 'Stop', session_id: SESSION });
  });

  it('prints one line on stderr when it writes nothing, and names the reason', async () => {
    const result = await runLine(['hook', 'Stop'], make({ stdin: 'oops' }));
    expect(result.err).toMatch(/^factory hook: [^\n]+\n$/);
    expect(result.err).toContain('not valid JSON');
  });

  it('catches a throw inside the hook: one stderr line, empty stdout, exit 0', async () => {
    const deps = make({ stdin: stopInput });
    const failing: Deps = {
      ...deps,
      readStdin: async () => {
        throw new Error('boom');
      },
    };
    const result = await runLine(['hook', 'Stop'], failing);
    expect(result.code).toBe(0);
    expect(result.out).toBe('');
    expect(result.err).toMatch(/^factory hook: internal error: boom\n$/);
  });

  it('shows no control character of a failure on stderr', async () => {
    const deps = make({ stdin: stopInput });
    const failing: Deps = {
      ...deps,
      readStdin: async () => {
        throw new Error('bad\u001b[31m text');
      },
    };
    expect((await runLine(['hook', 'Stop'], failing)).err).not.toContain('\u001b');
  });
});

describe('factory hook in the help', () => {
  it('is in the list of commands, and says that Claude Code runs it', async () => {
    const result = await runLine(['help'], make());
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^ {2}hook {6}.*Claude Code/m);
  });

  it('shows its usage with the events of the list', async () => {
    const result = await runLine(['help', 'hook'], make());
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Usage: factory hook ${hookNames.events.join('|')}`);
  });
});
