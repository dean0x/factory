import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, hasCode, stopMarkHolds, type CliResult } from '../../src/cli/errors.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import { sha256Hex } from '../../src/blocks/managed.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import type { RunOutput } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { stripScript } from '../../src/launch/argv.js';
import { splitWorkerPaneArgs } from '../../src/launch/tmux.js';
import { launchConfirm, refreshText, roleText, type HookEvent } from '../../src/names.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { readWorkerRecord, writeWorkerRecord } from '../../src/workers/registry.js';
import { writeLastSeen, writeWorkerSession } from '../../src/workers/last-seen.js';
import { lookAtLaunch } from '../../src/workers/confirm.js';
import { writeStopMark } from '../../src/workers/stop-mark.js';
import {
  launchWorker,
  type LaunchedPane,
  newProxyAnswers,
  resumeWorker,
  type WorkerLaunch,
  type WorkerLaunchRequest,
  type WorkerResumeRequest,
} from '../../src/workers/launch.js';
import { launchWordsOf } from '../helpers/worker-launch-words.js';
import { createFakeDeps, exited, type FakeDeps, type FetchHandler, type RunCall } from '../helpers/fake-deps.js';
import { FAULTY_SETUP_MESSAGE, seedFaultySetup, seedOwnHooks, seedSetupText, STATE_ENV } from '../helpers/role-delivery.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { recordedScreen } from '../helpers/screens.js';
import { tmuxHandler, type TmuxFixture, type TmuxLog, type PaneFixture } from '../helpers/tmux-fake.js';
import { atWait, endsPane, startsSession, withProgram, type Program } from '../helpers/worker-program.js';

const HOME = '/h/node';
const COPY = '/h/node/work-copies/web/alpha';
const COPY_BETA = '/h/node/work-copies/web/beta';
const SETTINGS_FILE = `${COPY}/.claude/settings.local.json`;
const INBOX = '/h/node/.factory/workers/alpha/inbox';
const LOCAL_URL = 'http://127.0.0.1:8080/secret-path';
const OTHER_URL = 'http://127.0.0.1:9090';
const UUID = '0b9f3c1e-5d2a-4e7b-9c10-a1b2c3d4e5f6';
const FIRST_NEW_PANE = '%3';
const POINTER = '/h/node/.factory/workers/alpha/last-session';
/** The proxy of the environment of the process. No launch may use it. */
const ENV_PROXY = 'http://evil.example:1';
const AGENT = 'claude';

interface Setup {
  readonly tmux?: TmuxFixture;
  readonly fetch?: FetchHandler;
  readonly env?: Record<string, string | undefined>;
  readonly links?: Record<string, string>;
  /** An answer for a tmux call, or undefined to let the fake answer. */
  readonly answer?: (call: RunCall) => CliResult<RunOutput> | undefined;
  readonly work?: readonly string[];
  /** What the program of a new pane does while the launch waits. Default: a launch with a resume id starts its session. */
  readonly program?: Program;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
  /** What happened, in order: `fetch`, `warn` and `tmux <command>`. */
  readonly events: string[];
}

const answers: FetchHandler = () => ok({ status: 200 });
const silent: FetchHandler = () => failure('no answer');

/** The config with two proxies. The session uses no proxy unless the change says so. */
const configWith = (
  change: { session?: string; workers?: Record<string, { proxy: string }>; onFail?: 'stop' | 'direct' } = {},
): FactoryConfig => {
  const config = sampleConfig();
  return {
    ...config,
    core: {
      ...config.core,
      proxies: [
        { id: 'local', base_url: LOCAL_URL, health: '/health', on_fail: change.onFail ?? 'stop' },
        { id: 'other', base_url: OTHER_URL, health: '/up', on_fail: 'stop' },
      ],
      session: { ...config.core.session, proxy: change.session ?? 'none' },
      workers: change.workers ?? {},
    },
  };
};

/** The factory has the session `demo`. The environment of the process names a proxy, which no launch may use. */
const make = (setup: Setup = {}): Made => {
  const { handler, log } = tmuxHandler({ sessions: { demo: HOME }, ...setup.tmux });
  const events: string[] = [];
  const base = createFakeDeps({
    env: { PATH: '/bin', ANTHROPIC_BASE_URL: ENV_PROXY, ...STATE_ENV, ...setup.env },
    run: (call) => {
      events.push(`tmux ${call.args[0]}`);
      return setup.answer?.(call) ?? handler(call);
    },
    fetch: (url) => {
      events.push('fetch');
      return (setup.fetch ?? answers)(url);
    },
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  base.seedDir(workerPathsOf(HOME, 'alpha').dir);
  for (const folder of setup.work ?? [COPY]) {
    base.seedDir(folder);
    seedOwnHooks(base, folder);
  }
  const deps: FakeDeps = {
    ...base,
    warn: (message) => {
      events.push('warn');
      base.warn(message);
    },
  };
  return { deps: withProgram(deps, log, setup.program ?? startsSession(HOME, 'alpha')), tmux: log, events };
};

const request =(change: Partial<WorkerLaunchRequest> = {}): WorkerLaunchRequest => ({
  home: HOME,
  config: configWith(),
  worker: { id: 'alpha', project: 'web', workCopy: COPY },
  retry: 'worker new',
  ...change,
});

const failed = async (made: Made, change: Partial<WorkerLaunchRequest> = {}) => {
  const result = await launchWorker(made.deps, request(change));
  if (result.ok) throw new Error('the launch should have failed');
  return result.error;
};

/** The program and the words of the last pane that the launch made: everything after `--` in the call of `split-window`. */
const wordsOf = (tmux: TmuxLog): readonly string[] => {
  const split = [...tmux.calls].reverse().find((call) => call.args[0] === 'split-window');
  if (split === undefined) return [];
  return split.args.slice(split.args.indexOf('--') + 1);
};

/**
 * The launch rule for the last pane that the launch made. Every launch and resume test that makes a pane asserts
 * it: a launch that works goes through `launchedBy`, and a launch that fails after the pane starts calls this function itself.
 * It asserts four facts: the program starts in auto mode with no flag that skips the checks; the proxy variable is removed
 * before the program word; the proxy of the argument list is the proxy of the config and never the proxy of the environment;
 * and the health check of a proxy happens before the pane. A test that made no pane fails here, because the words are absent.
 */
const expectLaunchRule = (made: Made, expected: { readonly proxy: string | null }): void => {
  const words = wordsOf(made.tmux);
  expect(words.filter((word) => word === '--permission-mode' || word.startsWith('--permission-mode='))).toHaveLength(1);
  const mode = words.indexOf('--permission-mode');
  expect(words[mode + 1]).toBe('auto');
  expect(words.filter((word) => /dangerously|bypass|skip/i.test(word))).toEqual([]);
  const unset = words.indexOf('-u');
  expect(words.slice(unset, unset + 2)).toEqual(['-u', 'ANTHROPIC_BASE_URL']);
  expect(unset).toBeLessThan(words.indexOf(AGENT));
  expect(words.filter((word) => word.startsWith('ANTHROPIC_BASE_URL='))).toEqual(
    expected.proxy === null ? [] : [`ANTHROPIC_BASE_URL=${expected.proxy}`],
  );
  expect(words.join(' ')).not.toContain(ENV_PROXY);
  if (expected.proxy !== null) {
    expect(made.events.indexOf('fetch')).toBeGreaterThanOrEqual(0);
    expect(made.events.indexOf('fetch')).toBeLessThan(made.events.indexOf('tmux split-window'));
  }
};

/** One launch that must work: `start` makes it, and the launch rule holds for its pane. */
const launchedBy = async (
  made: Made,
  expected: { readonly proxy: string | null },
  start: () => Promise<CliResult<WorkerLaunch>>,
): Promise<WorkerLaunch> => {
  const result = await start();
  if (!result.ok) throw new Error(result.error.message);
  expectLaunchRule(made, expected);
  return result.value;
};

const launched = (
  made: Made,
  expected: { readonly proxy: string | null },
  change: Partial<WorkerLaunchRequest> = {},
): Promise<WorkerLaunch> => launchedBy(made, expected, () => launchWorker(made.deps, request(change)));

/** Ends the newest pane of a launch, as a stop does: a worker with a live pane is not launched again. */
const endPaneOfLaunch = async (made: Made): Promise<void> => {
  await made.deps.run('tmux', ['kill-pane', '-t', made.tmux.panes().at(-1)?.id ?? '']);
};

const panesOf = (made: Made): number => made.tmux.panes().length;
const START_PANES = 3;

describe('the settings backup of a folder worker', () => {
  const folder = '/owner/work';
  const settings = `${folder}/.claude/settings.local.json`;
  const recordFile = workerPathsOf(HOME, 'alpha').recordFile;
  const backup = `${layoutOf(HOME).backupsDir}/2030-01-02T03-04-05-678Z-claude-settings-worker-alpha.json`;
  const permissions = { deny: ['Edit(//h/node/factory.yaml)', 'Edit(/my-notes)'] };
  const withFolder = async (idle: boolean) => {
    const made = make({ env: { HOME: '/owner' }, work: [COPY_BETA] });
    const { deps } = made;
    deps.seedDir('/owner/.claude');
    const old = ` { "statusLine": { "type": "command", "command": "my-line" }, "idleCompaction": ${idle}, "permissions": ${JSON.stringify(permissions)} }\n`;
    deps.seed(settings, old);
    const copy = await writeWorkerRecord(deps, HOME, { id: 'beta', project: 'web', workCopy: COPY_BETA, branch: 'worker/beta' });
    const saved = await writeWorkerRecord(deps, HOME, { id: 'alpha', folder });
    if (!saved.ok || !copy.ok || saved.value.folder === undefined) throw new Error('expected both records');
    const config = configWith();
    return { made, old, change: { worker: saved.value, config: {
      ...config, core: { ...config.core, session: { ...config.core.session, idle_compaction: !idle } },
    } } };
  };

  it.each([true, false])('keeps the whole old file and records its name when idle compaction was %s', async (idle) => {
    const { made, old, change } = await withFolder(idle);
    const { deps } = made;
    const before = JSON.parse(deps.files.get(recordFile) ?? 'null');
    const copyFile = workerPathsOf(HOME, 'beta').recordFile;
    const copyBefore = deps.files.get(copyFile);
    await deps.fs.chmod(recordFile, 0o640);
    expect(await launched(made, { proxy: null }, change)).toMatchObject({ settingsBackup: backup });
    expect(deps.files.get(backup)).toBe(old);
    expect(JSON.parse(deps.files.get(recordFile) ?? 'null')).toEqual({
      ...before, settings_backup: backup.split('/').at(-1), settings_sha256: sha256Hex(deps.files.get(settings) ?? ''), settings_idle: !idle,
    });
    expect(await deps.fs.statInfo(recordFile)).toMatchObject({ value: { mode: 0o640 } });
    expect(deps.files.get(copyFile)).toBe(copyBefore);
    expect(JSON.parse(deps.files.get(settings) ?? 'null')).toMatchObject({ idleCompaction: !idle, permissions });
    expect(deps.warned.join('\n')).toContain('statusLine and idleCompaction');

    const saved = await readWorkerRecord(deps, HOME, 'alpha');
    if (!saved.ok || saved.value.state !== 'valid') throw new Error('expected the record');
    await endPaneOfLaunch(made);
    await launched(made, { proxy: null }, { ...change, worker: saved.value.record });
    expect([...deps.files.keys()].filter((path) => path.startsWith(`${layoutOf(HOME).backupsDir}/`))).toEqual([backup]);
  });

  it('keeps the settings and names the backup when the record write fails', async () => {
    const { made, old, change } = await withFolder(false);
    const { deps } = made;
    const before = deps.files.get(recordFile);
    const fs = { ...deps.fs, writeTextAtomic: (path: string, text: string, mode: number) =>
      path === recordFile ? Promise.resolve(failure('disk full')) : deps.fs.writeTextAtomic(path, text, mode) };
    const error = await failed({ ...made, deps: { ...deps, fs } }, change);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('disk full');
    expect(error.message).toContain(backup);
    expect(deps.files.get(backup)).toBe(old);
    expect(deps.files.get(settings)).toBe(old);
    expect(deps.files.get(recordFile)).toBe(before);
    expect(wordsOf(made.tmux)).toEqual([]);
  });

  it('names the backup when the pane can not start after the settings write', async () => {
    const { made, old, change } = await withFolder(false);
    const deps = { ...made.deps, run: (...args: Parameters<typeof made.deps.run>) => args[1][0] === 'split-window'
      ? Promise.resolve(failure('no room')) : made.deps.run(...args) };
    const error = await failed({ ...made, deps }, change);
    expect(error.message).toContain('no room');
    expect(error.message).toContain(backup);
    expect(deps.files.get(backup)).toBe(old);
    expect(deps.files.get(settings)).not.toBe(old);
  });

  it.each(['changed', 'gone'])('leaves the settings as they were when the record is %s', async (state) => {
    const { made, old, change } = await withFolder(false);
    const { deps } = made;
    const replacement = (deps.files.get(recordFile) ?? '').replace('2030-01-02T03:04:05.678Z', '2031-01-01T00:00:00.000Z');
    if (state === 'changed') deps.seed(recordFile, replacement);
    else if (state === 'gone') deps.files.delete(recordFile);
    const error = await failed(made, change);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(recordFile);
    expect(error.message).not.toContain(backup);
    expect(deps.files.get(backup)).toBeUndefined();
    expect(deps.files.get(settings)).toBe(old);
    expect(deps.files.get(recordFile)).toBe(state === 'gone' ? undefined : replacement);
    expect(wordsOf(made.tmux)).toEqual([]);
  });
});

describe('the launch of a worker: the pane and the argument list', () => {
  it('makes one pane in the workers window, in the work copy, marks it, and gives the argument list of a worker with its session name', async () => {
    const made = make();
    const outcome = await launched(made, { proxy: null });
    expect(outcome).toEqual({ paneId: FIRST_NEW_PANE, proxy: null, warnings: [] });
    expect(wordsOf(made.tmux)).toEqual([
      '/bin/sh',
      '-c',
      stripScript,
      'factory-launch',
      'env',
      '-u',
      'ANTHROPIC_BASE_URL',
      'PATH=/bin',
      'FACTORY_HOME=/h/node',
      'FACTORY_SESSION=alpha',
      `FACTORY_INBOX=${INBOX}`,
      'claude',
      '--permission-mode',
      'auto',
      '--effort',
      'high',
      '--name',
      'demo_alpha',
      '--add-dir',
      INBOX,
    ]);
    expect(made.tmux.commands()).toEqual([
      expect.stringMatching(/^list-panes -s -t =demo/),
      expect.stringMatching(/^list-panes -s -t =demo/),
      `split-window -d -P -F #{pane_id} -t =demo:workers -c ${COPY} -- ${wordsOf(made.tmux).join(' ')}`,
      `set-option -p -t ${FIRST_NEW_PANE} @worker alpha`,
      'select-layout -t =demo:workers tiled',
      expect.stringMatching(`^display-message -p -t ${FIRST_NEW_PANE} #\\{pane_id\\}\\|`),
    ]);
    expect(made.tmux.panes().at(-1)).toMatchObject({
      id: FIRST_NEW_PANE,
      window: 'workers',
      cwd: COPY,
      options: { '@worker': 'alpha' },
    });
  });

  it('strips the variables of a parent session and removes the proxy variable before the program', async () => {
    const made = make();
    await launched(made, { proxy: null });
    const words = wordsOf(made.tmux);
    const unset = words.flatMap((word, index) => (words[index - 1] === '-u' ? [word] : []));
    expect(unset).toEqual(['ANTHROPIC_BASE_URL']);
    expect(words.slice(0, 4)).toEqual(['/bin/sh', '-c', stripScript, 'factory-launch']);
    expect(words.indexOf('claude')).toBeGreaterThan(words.lastIndexOf('-u'));
  });

  it('takes the effort and the model from the session settings of the config', async () => {
    const config = configWith();
    const made = make();
    await launched(made, { proxy: null }, {
      config: { ...config, core: { ...config.core, session: { ...config.core.session, effort: 'max', model: 'opus' } } },
    });
    const words = wordsOf(made.tmux);
    expect(words.slice(words.indexOf('claude'))).toEqual([
      'claude',
      '--permission-mode',
      'auto',
      '--effort',
      'max',
      '--model',
      'opus',
      '--name',
      'demo_alpha',
      '--add-dir',
      INBOX,
    ]);
  });

  it.each([
    ['a folder that does not exist', [] as string[], undefined],
    ['a file', [] as string[], 'file'],
  ])('refuses a work copy that is %s, and starts nothing', async (_name, work, kind) => {
    const made = make({ work });
    if (kind === 'file') made.deps.seed(COPY, 'text');
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain(COPY);
    expect(error.hint).toBe('Restore the folder. Then run "factory worker resume alpha" to try again.');
    expect(made.events).toEqual([]);
    expect(panesOf(made)).toBe(START_PANES);
  });

  it('starts the worker in a work copy that is a link', async () => {
    const made = make({ links: { [COPY]: '/elsewhere/copy' } });
    made.deps.seedDir('/elsewhere/copy');
    await launched(made, { proxy: null });
    expect(made.tmux.panes().at(-1)).toMatchObject({ cwd: COPY });
  });

  it('fails when the session of tmux does not exist, and leaves no pane', async () => {
    const made = make({ tmux: { sessions: {} } });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('list-panes');
    expect(made.events).toEqual(['tmux list-panes']);
    expect(panesOf(made)).toBe(0);
  });

  it('fails when tmux prints something that is not a pane id, and sets no mark', async () => {
    const made = make({ answer: (call) => (call.args[0] === 'split-window' ? exited(0, 'zzz-odd-output\n') : undefined) });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).not.toContain('zzz-odd-output');
    expect(made.events).toEqual(['tmux list-panes', 'tmux list-panes', 'tmux split-window']);
  });
});

describe('the launch of a worker: the window workers stays tiled', () => {
  const IDS = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8'];
  const copyOf = (id: string): string => `/h/node/work-copies/web/${id}`;

  it('tiles the window after the pane and its mark, so that eight launches in a row find room', async () => {
    // Three splits fit in a window that is never tiled. Each launch tiles the window again.
    const made = make({ tmux: { splitsBeforeTile: 3 }, work: IDS.map(copyOf) });
    for (const id of IDS) {
      await launched(made, { proxy: null }, { worker: { id, project: 'web', workCopy: copyOf(id) } });
    }
    expect(made.tmux.panes().filter((pane) => pane.window === 'workers')).toHaveLength(1 + IDS.length);
    expect(made.tmux.layouts()).toEqual({ 'demo:workers': 'tiled' });
  });

  it('runs the tile call after the mark of each launch and before the next split', async () => {
    const made = make({ work: [COPY, COPY_BETA] });
    await launched(made, { proxy: null });
    await launched(made, { proxy: null }, { worker: { id: 'beta', project: 'web', workCopy: COPY_BETA } });
    expect(made.events).toEqual([
      'tmux list-panes',
      'tmux list-panes',
      'tmux split-window',
      'tmux set-option',
      'tmux select-layout',
      'tmux display-message',
      'tmux list-panes',
      'tmux list-panes',
      'tmux split-window',
      'tmux set-option',
      'tmux select-layout',
      'tmux display-message',
    ]);
  });

  it('makes a failed tile a warning, not a failure: the pane stays with its mark, and the warning names layout', async () => {
    const made = make({ tmux: { failing: 'select-layout' } });
    const outcome = await launched(made, { proxy: null });
    expect(outcome.paneId).toBe(FIRST_NEW_PANE);
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]).toContain('select-layout');
    expect(outcome.warnings[0]).toContain('"factory layout"');
    expect(made.tmux.panes().at(-1)).toMatchObject({ id: FIRST_NEW_PANE, options: { '@worker': 'alpha' } });
  });

  it('keeps the warning of the proxy beside the warning of the tile', async () => {
    const made = make({ tmux: { failing: 'select-layout' }, fetch: silent });
    const outcome = await launched(made, { proxy: null }, { config: configWith({ session: 'local', onFail: 'direct' }) });
    expect(outcome.warnings).toHaveLength(2);
  });

  it('names layout and then worker resume when the split fails, because the window has no room', async () => {
    const made = make({ tmux: { splitsBeforeTile: 0 } });
    const error = await failed(made);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('no space for new pane');
    const hint = error.hint ?? '';
    expect(hint).toContain('"factory layout"');
    expect(hint).toContain('"factory worker resume alpha"');
    expect(hint.indexOf('"factory layout"')).toBeLessThan(hint.indexOf('"factory worker resume alpha"'));
    expect(panesOf(made)).toBe(START_PANES);
  });
});

describe('the launch of a worker: the proxy', () => {
  it('uses no proxy when the config names none, whatever the environment says', async () => {
    const made = make();
    const outcome = await launched(made, { proxy: null });
    expect(outcome.proxy).toBeNull();
    expect(made.deps.fetched).toEqual([]);
    expect(made.events).toEqual(['tmux list-panes', 'tmux list-panes', 'tmux split-window', 'tmux set-option', 'tmux select-layout', 'tmux display-message']);
  });

  it('checks the proxy of the session once before the pane, and passes its URL', async () => {
    const made = make();
    const outcome = await launched(made, { proxy: LOCAL_URL }, { config: configWith({ session: 'local' }) });
    expect(outcome.proxy).toBe('local (127.0.0.1:8080)');
    expect(made.deps.fetched).toEqual([`${LOCAL_URL}/health`]);
    expect(made.events).toEqual(['fetch', 'tmux list-panes', 'tmux list-panes', 'tmux split-window', 'tmux set-option', 'tmux select-layout', 'tmux display-message']);
  });

  it('prefers the proxy of the worker over the proxy of the session', async () => {
    const made = make();
    await launched(made, { proxy: OTHER_URL }, { config: configWith({ session: 'local', workers: { alpha: { proxy: 'other' } } }) });
    expect(made.deps.fetched).toEqual([`${OTHER_URL}/up`]);
  });

  it('lets one worker use no proxy while the session uses one, with no request', async () => {
    const made = make();
    await launched(made, { proxy: null }, { config: configWith({ session: 'local', workers: { alpha: { proxy: 'none' } } }) });
    expect(made.deps.fetched).toEqual([]);
  });

  it('uses the proxy of the session for a worker that has no entry of its own', async () => {
    const made = make();
    await launched(made, { proxy: LOCAL_URL }, { config: configWith({ session: 'local', workers: { beta: { proxy: 'other' } } }) });
    expect(made.deps.fetched).toEqual([`${LOCAL_URL}/health`]);
  });

  it('stops before the pane when the proxy does not answer, names the setting and the command, and never the URL', async () => {
    const made = make({ fetch: silent });
    const error = await failed(made, { config: configWith({ session: 'local' }) });
    expect(error.kind).toBe('failure');
    expect(error.message).toBe('local (127.0.0.1:8080) does not answer');
    expect(error.hint).toBe(
      'Start the proxy, or set session.proxy to none for the session. Then run "factory worker new" again.',
    );
    expect(`${error.message} ${error.hint}`).not.toContain('secret-path');
    expect(made.events).toEqual(['fetch']);
    expect(panesOf(made)).toBe(START_PANES);
  });

  it('names the setting of the worker when the proxy of the worker does not answer', async () => {
    const made = make({ fetch: silent });
    const error = await failed(made, {
      config: configWith({ workers: { alpha: { proxy: 'other' } } }),
      retry: 'worker resume alpha',
    });
    expect(error.hint).toBe(
      'Start the proxy, or set workers.alpha.proxy to none for the session. Then run "factory worker resume alpha" again.',
    );
    expect(made.events).toEqual(['fetch']);
  });

  it('starts with no proxy and returns a warning when the proxy does not answer and the config does not say stop', async () => {
    const made = make({ fetch: silent });
    const outcome = await launched(made, { proxy: null }, { config: configWith({ session: 'local', onFail: 'direct' }) });
    expect(outcome.proxy).toBeNull();
    expect(outcome.warnings).toEqual([
      'local (127.0.0.1:8080) does not answer, so the session starts without a proxy.',
    ]);
  });

  describe('one request for each proxy in a run', () => {
    const second = (): Partial<WorkerLaunchRequest> => ({ worker: { id: 'beta', project: 'web', workCopy: COPY_BETA } });

    it('checks a proxy that two workers share once, when the launches share the answers of the run', async () => {
      const made = make({ work: [COPY, COPY_BETA] });
      const answersOfRun = newProxyAnswers();
      const config = configWith({ session: 'local' });
      await launched(made, { proxy: LOCAL_URL }, { config, proxyAnswers: answersOfRun });
      await launched(made, { proxy: LOCAL_URL }, { config, proxyAnswers: answersOfRun, ...second() });
      expect(made.deps.fetched).toEqual([`${LOCAL_URL}/health`]);
      expect(made.tmux.panes().filter((pane) => pane.options['@worker'] !== undefined)).toHaveLength(2);
    });

    it('checks each distinct proxy once', async () => {
      const made = make({ work: [COPY, COPY_BETA] });
      const answersOfRun = newProxyAnswers();
      const config = configWith({ session: 'local', workers: { beta: { proxy: 'other' } } });
      await launched(made, { proxy: LOCAL_URL }, { config, proxyAnswers: answersOfRun });
      await launched(made, { proxy: OTHER_URL }, { config, proxyAnswers: answersOfRun, ...second() });
      await endPaneOfLaunch(made);
      await launched(made, { proxy: OTHER_URL }, { config, proxyAnswers: answersOfRun, ...second() });
      expect(made.deps.fetched).toEqual([`${LOCAL_URL}/health`, `${OTHER_URL}/up`]);
    });

    it('keeps the answer of a proxy that did not answer, so a later launch of the run does not ask again', async () => {
      const made = make({ work: [COPY, COPY_BETA], fetch: silent });
      const answersOfRun = newProxyAnswers();
      const config = configWith({ session: 'local' });
      const first = await failed(made, { config, proxyAnswers: answersOfRun });
      const next = await failed(made, { config, proxyAnswers: answersOfRun, ...second() });
      expect(next).toEqual(first);
      expect(made.deps.fetched).toHaveLength(1);
    });

    it('checks the proxy again for a launch that shares no answers', async () => {
      const made = make({ work: [COPY, COPY_BETA] });
      const config = configWith({ session: 'local' });
      await launched(made, { proxy: LOCAL_URL }, { config });
      await launched(made, { proxy: LOCAL_URL }, { config, ...second() });
      expect(made.deps.fetched).toHaveLength(2);
    });
  });
});

describe('the launch of a worker: the settings of the work copy', () => {
  const stored = (made: Made): unknown => JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? 'null');
  const nothingStarted = (made: Made): void => {
    expect(made.events.filter((event) => event.startsWith('tmux'))).toEqual([]);
    expect(panesOf(made)).toBe(START_PANES);
  };

  it('writes the hooks into a work copy with no settings file before the pane starts, and shows the change', async () => {
    const made = make();
    made.deps.files.delete(SETTINGS_FILE);
    let atSplit: string | undefined;
    const deps: FakeDeps = {
      ...made.deps,
      run: async (command, args, options) => {
        if (args[0] === 'split-window') atSplit = made.deps.files.get(SETTINGS_FILE);
        return made.deps.run(command, args, options);
      },
    };
    await launched({ ...made, deps }, { proxy: null });
    expect(JSON.parse(atSplit ?? 'null')).toEqual(ownSettingsEntries);
    expect(made.deps.warned).toEqual([expect.stringContaining(`This changes the settings of Claude Code in ${SETTINGS_FILE}`)]);
  });

  it('writes the hooks for the resume of a worker with no settings file', async () => {
    const made = make();
    made.deps.files.delete(SETTINGS_FILE);
    const result = await resumeWorker(made.deps, { ...request(), resumeId: UUID });
    expect(result.ok).toBe(true);
    expect(stored(made)).toEqual(ownSettingsEntries);
  });

  it('adds the one hook that lacks, and keeps the other keys of the user', async () => {
    const made = make();
    const { SessionStart: _start, ...others } = ownSettingsEntries.hooks;
    const mine = { model: 'sonnet', permissions: { allow: ['Bash'], deny: ['Read(//u/private)'] } };
    made.deps.seed(SETTINGS_FILE, JSON.stringify({ ...mine, ...ownSettingsEntries, hooks: others }));
    await launched(made, { proxy: null });
    expect(stored(made)).toEqual({ ...mine, ...ownSettingsEntries });
  });

  it('keeps the bytes of a file with another status line in the backups folder, and one line names the backup', async () => {
    const made = make();
    const old = '{ "statusLine": { "type": "command", "command": "echo kept" } }\n';
    made.deps.seed(SETTINGS_FILE, old);
    await launched(made, { proxy: null });
    const { backupsDir } = layoutOf(HOME);
    const backups = [...made.deps.files.keys()].filter((path) => path.startsWith(`${backupsDir}/`));
    expect(backups).toHaveLength(1);
    expect(made.deps.files.get(backups[0] ?? '')).toBe(old);
    expect(made.deps.warned.filter((line) => line.includes((backups[0] ?? '').slice(HOME.length + 1)))).toHaveLength(1);
    expect(stored(made)).toEqual(ownSettingsEntries);
  });

  it('writes nothing and shows nothing when the entries are in place', async () => {
    const made = make();
    const before = made.deps.files.get(SETTINGS_FILE);
    await launched(made, { proxy: null });
    expect(made.deps.warned).toEqual([]);
    expect(made.deps.files.get(SETTINGS_FILE)).toBe(before);
  });

  it('stops with exit 1 for a file that is not a JSON object, keeps its bytes and starts nothing', async () => {
    const made = make();
    made.deps.seed(SETTINGS_FILE, '[]');
    const error = await failed(made);
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(SETTINGS_FILE);
    expect(error.hint).toContain('"factory worker resume alpha"');
    expect(made.deps.files.get(SETTINGS_FILE)).toBe('[]');
    nothingStarted(made);
  });

  it.each([
    ['settings file', SETTINGS_FILE, '/elsewhere/claude'],
    ['settings folder', `${COPY}/.claude`, '/elsewhere/claude/settings.local.json'],
  ])('starts the worker without a write through an outside %s link', async (_name, path, file) => {
    const made = make({ links: { [path]: '/elsewhere/claude' } });
    made.deps.files.delete(SETTINGS_FILE);
    made.deps.dirs.delete(`${COPY}/.claude`);
    if (path === SETTINGS_FILE) made.deps.seedDir(`${COPY}/.claude`);
    made.deps.seed(file, '{"model":"opus"}');
    await launched(made, { proxy: null });
    expect(made.deps.files.get(file)).toBe('{"model":"opus"}');
    expect(made.deps.warned).toEqual([expect.stringContaining('No factory hooks for worker alpha.')]);
    expect(await made.deps.fs.lstat(path)).toEqual({ ok: true, value: 'link' });
  });

  it('writes nothing when the proxy of the worker does not answer', async () => {
    const made = make({ fetch: silent });
    made.deps.files.delete(SETTINGS_FILE);
    await failed(made, { config: configWith({ session: 'local' }) });
    expect(made.deps.files.has(SETTINGS_FILE)).toBe(false);
    nothingStarted(made);
  });
});

describe('the launch of a worker: the role text of the session', () => {
  const nothingStarted = (made: Made): void => {
    expect(made.events).toEqual([]);
    expect(made.deps.fetched).toEqual([]);
    expect(panesOf(made)).toBe(START_PANES);
  };

  it('starts the worker for a node with no setup text for the worker, and for a node with a setup text', async () => {
    await launched(make(), { proxy: null });
    const withText = make();
    seedSetupText(withText.deps, HOME, 'Write tests first.\n');
    await launched(withText, { proxy: null });
  });

  describe('a setup file with a fault', () => {
    it('stops with exit 1 for a line that starts a block, names the file, and starts nothing', async () => {
      const made = make();
      seedFaultySetup(made.deps, HOME);
      const error = await failed(made);
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toBe(FAULTY_SETUP_MESSAGE);
      expect(error.hint).toContain('"factory worker resume alpha"');
      nothingStarted(made);
    });

    it('stops with exit 1 for a text above the cap, names its size and the cap, and starts nothing', async () => {
      const made = make();
      seedSetupText(made.deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
      const error = await failed(made);
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toMatch(/^the role text has \d+ characters, and the cap is 9000 characters$/);
      nothingStarted(made);
    });

    it('stops a resume of a worker with the same error, and starts nothing', async () => {
      const made = make();
      seedFaultySetup(made.deps, HOME);
      const result = await resumeWorker(made.deps, { ...request(), resumeId: UUID });
      expect(result).toMatchObject({ ok: false, error: { kind: 'failure', message: FAULTY_SETUP_MESSAGE } });
      nothingStarted(made);
    });

    it('makes the check before the proxy request: a proxy that does not answer is not asked', async () => {
      const made = make({ fetch: silent });
      seedFaultySetup(made.deps, HOME);
      const error = await failed(made, { config: configWith({ session: 'local' }) });
      expect(error.message).toBe(FAULTY_SETUP_MESSAGE);
      nothingStarted(made);
    });

    it('prints no text of the setup file', async () => {
      const made = make();
      seedFaultySetup(made.deps, HOME, 'SECRET-LINE');
      expect(JSON.stringify(await failed(made))).not.toContain('SECRET-LINE');
    });
  });
});

describe('the launch of a worker: a launch with a resume id', () => {
  /** The panes that the launch read after the start, in order. */
  const readPanes = (made: Made): readonly string[] =>
    made.tmux.calls.filter((call) => call.args[0] === 'display-message').map((call) => call.args[3] ?? '');

  it('passes the id once after --resume, before the folder, and reads the new pane by its id after the mark', async () => {
    const made = make();
    const outcome = await launched(made, { proxy: null }, { resumeId: UUID });
    expect(outcome.paneId).toBe(FIRST_NEW_PANE);
    const words = wordsOf(made.tmux);
    expect(words.filter((word) => word === '--resume')).toHaveLength(1);
    expect(words[words.indexOf('--resume') + 1]).toBe(UUID);
    expect(words.indexOf('--resume')).toBeLessThan(words.indexOf('--add-dir'));
    expect(made.events).toEqual(['tmux list-panes', 'tmux list-panes', 'tmux split-window', 'tmux set-option', 'tmux select-layout', 'tmux display-message']);
    expect(readPanes(made)).toEqual([FIRST_NEW_PANE]);
  });

  it('names the session of a launch with a resume id once, after the id and before the folder', async () => {
    const made = make();
    await launched(made, { proxy: null }, { resumeId: UUID });
    const words = wordsOf(made.tmux);
    expect(words.filter((word) => word === '--name')).toHaveLength(1);
    expect(words[words.indexOf('--name') + 1]).toBe('demo_alpha');
    expect(words.indexOf('--name')).toBeGreaterThan(words.indexOf('--resume') + 1);
    expect(words.indexOf('--name')).toBeLessThan(words.indexOf('--add-dir'));
  });

  it('checks the proxy before the pane for a resume, too', async () => {
    const made = make();
    await launched(made, { proxy: LOCAL_URL }, { resumeId: UUID, config: configWith({ session: 'local' }) });
    expect(made.events).toEqual(['fetch', 'tmux list-panes', 'tmux list-panes', 'tmux split-window', 'tmux set-option', 'tmux select-layout', 'tmux display-message']);
  });

  it('waits before each check, and confirms at the check where the SessionStart line of the new session shows', async () => {
    const made = make({ program: atWait(4, startsSession(HOME, 'alpha')) });
    await launched(made, { proxy: null }, { resumeId: UUID });
    expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs, launchConfirm.intervalMs, launchConfirm.intervalMs, launchConfirm.intervalMs]);
    expect(readPanes(made)).toEqual([FIRST_NEW_PANE, FIRST_NEW_PANE, FIRST_NEW_PANE, FIRST_NEW_PANE]);
  });

  it('is not confirmed (exit 3) when no line shows within the bound, and it keeps the pane', async () => {
    const made = make({ program: () => undefined });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(error.kind).toBe('not-ready');
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(`resume not confirmed: the pane ${FIRST_NEW_PANE} of the worker alpha runs`);
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
    expect(readPanes(made)).toHaveLength(launchConfirm.attempts);
    expect(made.events).not.toContain('tmux kill-pane');
    expect(panesOf(made)).toBe(START_PANES + 1);
  });

  it('reads the line of the worker again at each check, so that a line that appears late still confirms', async () => {
    const made = make({ program: atWait(launchConfirm.attempts, startsSession(HOME, 'alpha')) });
    await launched(made, { proxy: null }, { resumeId: UUID });
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
  });

  it('reports a pane that is dead at once as a failed resume (exit 1), names the pane, and names the pointer file to delete', async () => {
    const made = make({ tmux: { newPanesEndAtOnce: true } });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(error.kind).toBe('failure');
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`resume failed: the pane ${FIRST_NEW_PANE} of the worker alpha ended after the start`);
    expect(error.hint).toContain(`delete the file ${POINTER}. Then run "factory worker resume alpha".`);
    expect(error.hint).not.toContain('dismiss');
    expect(readPanes(made)).toEqual([FIRST_NEW_PANE]);
    expect(made.deps.sleeps).toHaveLength(1);
  });

  it('keeps the pane and its mark after a failed launch: nothing is undone', async () => {
    const made = make({ tmux: { newPanesEndAtOnce: true } });
    await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(made.tmux.panes().at(-1)).toMatchObject({ id: FIRST_NEW_PANE, dead: true, options: { '@worker': 'alpha' } });
    expect(made.events).not.toContain('tmux kill-pane');
  });

  it('reports a pane that tmux removed during the wait as gone, and stops the wait there', async () => {
    const made = make({ program: atWait(3, endsPane) });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`resume failed: the pane ${FIRST_NEW_PANE} of the worker alpha is gone after the start`);
    expect(made.deps.sleeps).toHaveLength(3);
  });

  it('counts a pane that tmux can not read as gone', async () => {
    const made = make({ answer: (call) => (call.args[0] === 'display-message' ? exited(1, '', 'no pane\n') : undefined) });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('is gone');
  });

  it('reports a pane whose start command is not the launch of the worker as failed, and keeps the pane', async () => {
    const made = make({
      answer: (call) => (call.args[0] === 'display-message' ? exited(0, `${FIRST_NEW_PANE}|4000|0|1|0|0|0|sleep 300\n`) : undefined),
    });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`resume failed: the pane ${FIRST_NEW_PANE} of the worker alpha no longer runs the launch of the worker`);
    expect(made.events).not.toContain('tmux kill-pane');
  });

  it('reports a call of tmux that does not run as a failure, and keeps the pane', async () => {
    const made = make({ answer: (call) => (call.args[0] === 'display-message' ? failure('tmux did not answer in time') : undefined) });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`cannot read the pane ${FIRST_NEW_PANE}: tmux did not answer in time`);
    expect(error.hint).toBe('Run "factory worker list" to see if the worker alpha has a live pane.');
    expect(panesOf(made)).toBe(START_PANES + 1);
  });

  it('reports an answer that is not the line of one pane as a failure', async () => {
    const made = make({ answer: (call) => (call.args[0] === 'display-message' ? exited(0, 'zzz-odd-output\n') : undefined) });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`cannot read the pane ${FIRST_NEW_PANE}`);
    expect(error.message).not.toContain('zzz-odd-output');
  });

  it('is not blocked by a pane whose worker mark is not a worker id', async () => {
    const made = make({ tmux: { panes: [{ session: 'demo', options: { '@worker': 'not a worker id' } }] } });
    const outcome = await launched(made, { proxy: null }, { resumeId: UUID });
    expect(outcome.paneId).toBe('%4');
  });

  it('judges the new pane by its pane id: an older dead pane of the same worker does not matter', async () => {
    const made = make({
      tmux: {
        panes: [
          { session: 'demo', options: { '@worker': 'beta' } },
          { session: 'demo', dead: true, options: { '@worker': 'alpha' } },
        ],
      },
    });
    const outcome = await launched(made, { proxy: null }, { resumeId: UUID });
    expect(outcome.paneId).toBe('%5');
  });
});

describe('the launch of a worker: a resume with a prompt', () => {
  const resume = { resumeId: UUID, prompt: refreshText.continue };
  const recordEvent = async (deps: FakeDeps, event: HookEvent): Promise<void> => {
    const pointer = await writeWorkerSession(deps, HOME, 'alpha', UUID);
    if (!pointer.ok) throw new Error(pointer.error.message);
    const line = await writeLastSeen(deps, HOME, UUID, { kind: 'event', event }, 'alpha');
    if (!line.ok) throw new Error(line.error.message);
  };

  it('passes the prompt as one word and waits for the event after SessionStart without any typed key', async () => {
    const starts = atWait(1, startsSession(HOME, 'alpha'));
    const submits = atWait(launchConfirm.attempts, ({ deps }) => recordEvent(deps, 'UserPromptSubmit'));
    const made = make({
      program: async (wait) => {
        await starts(wait);
        await submits(wait);
      },
    });
    const result = await launchWorker(made.deps, request(resume));
    const words = wordsOf(made.tmux);
    expect(words.slice(words.indexOf('--name'))).toEqual(['--name', 'demo_alpha', refreshText.continue, '--add-dir', INBOX]);
    expect(made.tmux.typed()).toEqual([]);
    expect(made.deps.sleeps).toEqual(Array(launchConfirm.attempts).fill(launchConfirm.intervalMs));
    expect(result).toMatchObject({ ok: true, value: { lineConfirmed: true } });
  });

  it.each(['UserPromptSubmit', 'PreToolUse', 'Stop', 'Notification'] as const)(
    'confirms the line when %s is the first event the poll sees',
    async (event) => {
      const made = make({ program: atWait(1, ({ deps }) => recordEvent(deps, event)) });
      const result = await launchWorker(made.deps, request(resume));
      expect(result).toMatchObject({ ok: true, value: { lineConfirmed: true } });
      expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs]);
    },
  );

  it('confirms the resume but not the line when only SessionStart shows within the bound', async () => {
    const made = make({ program: atWait(1, startsSession(HOME, 'alpha')) });
    const result = await launchWorker(made.deps, request(resume));
    expect(result).toMatchObject({ ok: true, value: { lineConfirmed: false } });
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
    expect(made.events.at(-1)).toBe('tmux capture-pane');
  });

  it('does not confirm a line from an event at the time of launch', async () => {
    const made = make({ program: () => undefined });
    await recordEvent(made.deps, 'UserPromptSubmit');
    const result = await launchWorker(made.deps, request(resume));
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'not-ready',
        message: expect.stringContaining('the last UserPromptSubmit came before the start of the pane'),
        hint: expect.stringContaining('"factory worker summon alpha"'),
      },
    });
  });

  it('does not confirm a line from PreCompact alone', async () => {
    const made = make({ program: atWait(1, ({ deps }) => recordEvent(deps, 'PreCompact')) });
    const result = await launchWorker(made.deps, request(resume));
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'not-ready',
        message: expect.stringContaining('the last event is PreCompact, not SessionStart'),
        hint: expect.stringContaining('"factory worker summon alpha"'),
      },
    });
  });
});

describe('the launch of a worker: a resume whose pane shows a folder trust question', () => {
  /** A screen like the question of Claude Code about a folder that the user did not trust. The session holds back every hook until the answer. */
  const TRUST_SCREEN = [
    'Accessing workspace:',
    INBOX,
    'Quick safety check: Is this a project you created or one you trust?',
    '> 1. Yes, I trust this folder',
    '  2. No, exit',
  ].join('\n');
  const OTHER_SCREEN = 'Welcome back. The earlier conversation is loading.\n> ';
  const TRUST_REMEDY = `The owner answers each folder trust question in the pane ${FIRST_NEW_PANE}. Then run "factory watch ${FIRST_NEW_PANE}".`;
  const FALLBACK = `If the owner sees no question in the pane and the earlier conversation did not load, run "factory worker stop alpha", ` +
    `delete the file ${POINTER}, and run "factory worker resume alpha" to start a new conversation.`;
  const NOT_CONFIRMED = `resume not confirmed: the pane ${FIRST_NEW_PANE} of the worker alpha runs, but its session wrote no SessionStart line`;
  /** The program of the pane runs and writes no line. */
  const noLine: Program = () => undefined;
  const captures = (made: Made): number => made.tmux.calls.filter((call) => call.args[0] === 'capture-pane').length;

  it('ends with exit 3 and a remedy that names the pane and watch command, and keeps the pane', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(error.kind).toBe('not-ready');
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha waits on a folder trust question`);
    expect(error.hint?.startsWith(TRUST_REMEDY)).toBe(true);
    expect(made.events).not.toContain('tmux kill-pane');
    expect(panesOf(made)).toBe(START_PANES + 1);
  });

  it('does not confirm a resume with a prompt that waits on folder trust', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const result = await launchWorker(made.deps, request({ resumeId: UUID, prompt: refreshText.continue }));
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'not-ready',
        code: 'trust-question-wait',
        message: expect.stringContaining('waits on a folder trust question'),
        hint: expect.stringContaining(TRUST_REMEDY),
      },
    });
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
    expect(made.tmux.typed()).toEqual([]);
  });

  it('keeps the last check reason without printing the pane text', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(error.message).toContain('(the worker has no last-seen line)');
    expect(error.message).not.toContain('Yes, I trust this folder');
  });

  it('gives the ordinary recovery steps if the owner sees no question', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(error.hint).toContain(FALLBACK);
  });

  it('types nothing into the pane, and reads its screen once, after the last check', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    await failed(made, { resumeId: UUID });
    expect(made.tmux.typed()).toEqual([]);
    expect(made.events).not.toContain('tmux send-keys');
    expect(captures(made)).toBe(1);
    expect(made.events.at(-1)).toBe('tmux capture-pane');
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
  });

  it('keeps the "resume not confirmed" result (exit 3) when the screen shows no trust question', async () => {
    const made = make({ tmux: { newPaneScreen: OTHER_SCREEN }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(NOT_CONFIRMED);
    expect(error.hint).toContain('"factory worker summon alpha"');
    expect(error.hint).not.toContain('trust');
  });

  it.each([
    ['earlier conversation text with "trusted" and "trust", and no "folder" on those lines', 'The work copy is trusted now.\nTrust comes from the git root.\n> '],
    ['the question in the talk above an input box', `${recordedScreen('trust')}\n────────\n❯\u00a0\n────────\n`],
  ])('keeps the "resume not confirmed" result (exit 3) when the screen shows %s', async (_words, screen) => {
    const made = make({ tmux: { newPaneScreen: screen }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.code).toBeUndefined();
    expect(error.message).toContain(NOT_CONFIRMED);
    expect(error.hint).toContain('"factory worker summon alpha"');
    expect(error.hint).not.toContain('trust');
  });

  it.each([
    ['"trust" and "folder" on two different lines', 'Do you trust it?\nThe folder is the work copy.\n> 1. Yes\n  2. No\n'],
    ['an earlier question above the rule of another dialog', `${recordedScreen('add-folder')}────────\n Proceed?\n ❯ 1. Yes\n   2. No\n`],
    ['an earlier quote above unrelated choices', 'Earlier answer: "Yes, I trust this folder".\nProceed?\n> 1. Yes\n  2. No\n'],
    ['"trusted" and "folder" above choices', 'The trusted folder list is empty.\n> 1. Yes\n  2. No\n'],
    ['"trust" and "folders" above choices', 'Do you trust these folders?\n> 1. Yes\n  2. No\n'],
    ['"untrusted" and "subfolder" above choices', 'An untrusted subfolder stays closed.\n> 1. Yes\n  2. No\n'],
  ])('reports another dialog, not a folder question, when the screen shows %s', async (_words, screen) => {
    const made = make({ tmux: { newPaneScreen: screen }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.code).toBe('dialog-wait');
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} of the worker alpha waits at a dialog`);
    expect(error.hint).not.toContain('trust');
  });

  it.each([
    ['the question about the session folder', recordedScreen('trust')],
    ['the question about the repository of the session folder', recordedScreen('trust-repository')],
    ['the question about an added folder', recordedScreen('add-folder')],
    ['a question that wraps in a narrow pane', 'Is this a directory\nyou created or one\nyou trust?\n❯ No, start without it\n  Yes, add it\nenter to confirm · esc to exit\n'],
    ['the words of an older question', 'Do you trust the files in this folder?\n❯ 1. Yes\n  2. No\n'],
  ])('names %s', async (_name, screen) => {
    const made = make({ tmux: { newPaneScreen: screen }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.hint).toBe(
      `${TRUST_REMEDY} Run "claude" once in the project clone /h/node/web and once in the factory folder /h/node. ` +
        `If you trust a folder, answer yes there. ${FALLBACK}`,
    );
  });

  it('quotes a clone path with a space as one word', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const config = configWith();
    const projects = config.recipe.projects.map((project) => ({ ...project, path: 'web app' }));
    const error = await failed(made, { resumeId: UUID, config: { ...config, recipe: { ...config.recipe, projects } } });
    expect(error.hint).toContain(`Run "claude" once in the project clone '/h/node/web app' and once in the factory folder /h/node. `);
  });

  it('names the factory folder alone for a work copy of a project that the config does not list', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const error = await failed(made, { resumeId: UUID, worker: { id: 'alpha', project: 'gone', workCopy: COPY } });
    expect(error.hint).toBe(`${TRUST_REMEDY} Run "claude" once in ${HOME} and answer yes there if you trust the folder. ${FALLBACK}`);
  });

  it('names the folder of the user alone for a worker in that folder, not a project clone or the factory folder', async () => {
    const made = make({ env: { HOME: '/owner' }, work: ['/owner/work'], tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    made.deps.seedDir('/owner/.claude');
    const saved = await writeWorkerRecord(made.deps, HOME, { id: 'alpha', folder: '/owner/work' });
    if (!saved.ok || saved.value.folder === undefined) throw new Error('expected a record of a folder worker');
    const error = await failed(made, { resumeId: UUID, worker: saved.value });
    expect(error.hint).toBe(`${TRUST_REMEDY} Run "claude" once in /owner/work and answer yes there if you trust the folder. ${FALLBACK}`);
  });

  it('keeps the "resume not confirmed" result (exit 3) when the capture of the screen fails', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN, failing: 'capture-pane' }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expect(captures(made)).toBe(1);
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(NOT_CONFIRMED);
    expect(error.hint).toContain('"factory worker summon alpha"');
    expect(error.hint).not.toContain('trust');
  });

  it.each<[string, Partial<Setup>, string]>([
    ['ended', { tmux: { newPanesEndAtOnce: true, newPaneScreen: TRUST_SCREEN } }, 'ended after the start'],
    ['gone', { tmux: { newPaneScreen: TRUST_SCREEN }, program: atWait(3, endsPane) }, 'is gone after the start'],
    [
      'another program',
      {
        tmux: { newPaneScreen: TRUST_SCREEN },
        answer: (call) => (call.args[0] === 'display-message' ? exited(0, `${FIRST_NEW_PANE}|4000|0|1|0|0|0|sleep 300\n`) : undefined),
      },
      'no longer runs the launch of the worker',
    ],
  ])('still fails (exit 1) for a pane that is %s, also when its screen shows a trust question', async (_kind, setup, ending) => {
    const made = make({ program: noLine, ...setup });
    const error = await failed(made, { resumeId: UUID });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`resume failed: the pane ${FIRST_NEW_PANE} of the worker alpha ${ending}`);
    expect(captures(made)).toBe(0);
  });

  it('confirms a resume whose session writes its SessionStart line, and reads no screen', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN } });
    const outcome = await launched(made, { proxy: null }, { resumeId: UUID });
    expect(outcome.paneId).toBe(FIRST_NEW_PANE);
    expect(captures(made)).toBe(0);
  });

  it('checks a launch with no resume id once, and reads no screen', async () => {
    const made = make({ tmux: { newPaneScreen: TRUST_SCREEN }, program: noLine });
    const outcome = await launched(made, { proxy: null });
    expect(outcome.paneId).toBe(FIRST_NEW_PANE);
    expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs]);
    expect(captures(made)).toBe(0);
  });
});

describe('the launch of a worker: a launch whose pane shows a dialog that is not the folder question', () => {
  const RESUME_SUMMARY = 'This session is 2 days old.\n❯ 1. Resume from summary\n  2. Resume the full session\n\nenter to confirm · esc to cancel\n';
  const DIALOG_REMEDY = `Run "factory worker summon alpha" to look at the pane ${FIRST_NEW_PANE}. The owner answers the dialog there. ` +
    'Factory does not answer it. If the pane shows no dialog and the earlier conversation did not load, run "factory worker stop alpha", ' +
    `delete the file ${POINTER}, and run "factory worker resume alpha" to start a new conversation.`;
  const noLine: Program = () => undefined;

  it.each([
    ['a permission question', recordedScreen('permission')],
    ['a question of the session', recordedScreen('question')],
    ['the question about the summary of a long conversation', RESUME_SUMMARY],
  ])('names the pane at %s, types nothing and keeps the pane', async (_name, screen) => {
    const made = make({ tmux: { newPaneScreen: screen }, program: noLine });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(error).toEqual({
      kind: 'not-ready',
      code: 'dialog-wait',
      message: `resume not confirmed: the pane ${FIRST_NEW_PANE} of the worker alpha waits at a dialog, ` +
        'so its session wrote no SessionStart line within 10 seconds (the worker has no last-seen line)',
      hint: DIALOG_REMEDY,
    });
    expect(made.tmux.typed()).toEqual([]);
    expect(made.events).not.toContain('tmux send-keys');
    expect(made.events).not.toContain('tmux kill-pane');
    expect(panesOf(made)).toBe(START_PANES + 1);
  });

  it('does not confirm a continue line that a dialog holds after the session started', async () => {
    const made = make({ tmux: { newPaneScreen: RESUME_SUMMARY } });
    const error = await failed(made, { resumeId: UUID, prompt: refreshText.continue });
    expect(error.code).toBe('dialog-wait');
    expect(error.message).toBe(
      `resume not confirmed: the pane ${FIRST_NEW_PANE} of the worker alpha waits at a dialog, so factory cannot confirm its continue line`,
    );
    expect(made.deps.sleeps).toHaveLength(launchConfirm.attempts);
    expect(made.tmux.typed()).toEqual([]);
  });
});

describe('the launch of a worker: one look at the pane of a launch, with no wait', () => {
  const noLine: Program = () => undefined;

  /** A resume that no check confirmed, so its pane stays. The look reads the same launch again. */
  const unconfirmed = async (setup: Setup = {}) => {
    const made = make({ program: noLine, ...setup });
    const launchedAt = made.deps.now();
    await launchWorker(made.deps, request({ resumeId: UUID }));
    const waits = made.deps.sleeps.length;
    const look = () => lookAtLaunch(made.deps, {
      home: HOME, paneId: FIRST_NEW_PANE, workerId: 'alpha', resuming: true, agent: AGENT, launchedAt,
    });
    return { made, look, waits };
  };

  it('confirms a session that wrote its line', async () => {
    const { made, look, waits } = await unconfirmed();
    await startsSession(HOME, 'alpha')({ count: 0, deps: made.deps, pane: FIRST_NEW_PANE, resumeId: UUID });
    expect(await look()).toEqual({ ok: true, value: { kind: 'confirmed' } });
    expect(made.deps.sleeps).toHaveLength(waits);
  });

  it.each([
    ['folder-question', 'the folder question', recordedScreen('trust')],
    ['dialog', 'another dialog', recordedScreen('permission')],
  ])('gives %s for %s, and types nothing', async (kind, _name, screen) => {
    const { made, look, waits } = await unconfirmed({ tmux: { newPaneScreen: screen } });
    expect(await look()).toEqual({ ok: true, value: { kind } });
    expect(made.deps.sleeps).toHaveLength(waits);
    expect(made.tmux.typed()).toEqual([]);
  });

  it('gives not-yet with the reason for a session that wrote no line', async () => {
    const { look } = await unconfirmed();
    expect(await look()).toEqual({ ok: true, value: { kind: 'not-yet', reason: 'the worker has no last-seen line', started: false } });
  });

  it('gives ended for a pane that is gone', async () => {
    const { made, look } = await unconfirmed();
    await endsPane({ count: 0, deps: made.deps, pane: FIRST_NEW_PANE, resumeId: UUID });
    expect(await look()).toEqual({ ok: true, value: { kind: 'ended', life: 'gone' } });
  });
});

describe('the launch of a worker: a launch with no resume id checks the pane once', () => {
  const readPanes = (made: Made): number => made.tmux.calls.filter((call) => call.args[0] === 'display-message').length;

  it('waits one interval, reads the pane once, and needs no line of the worker', async () => {
    const made = make({ program: () => undefined });
    const outcome = await launched(made, { proxy: null });
    expect(outcome.paneId).toBe(FIRST_NEW_PANE);
    expect(made.deps.sleeps).toEqual([launchConfirm.intervalMs]);
    expect(readPanes(made)).toBe(1);
  });

  it('fails when the pane is dead at once, and offers the resume command only', async () => {
    const made = make({ tmux: { newPanesEndAtOnce: true } });
    const error = await failed(made);
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`the pane ${FIRST_NEW_PANE} of the worker alpha ended after the start`);
    expect(error.hint).toBe('Run "factory worker resume alpha" to try again.');
    expect(made.tmux.panes().at(-1)).toMatchObject({ id: FIRST_NEW_PANE, dead: true, options: { '@worker': 'alpha' } });
  });

  it('fails when tmux removed the pane during the wait', async () => {
    const made = make({ program: atWait(1, endsPane) });
    const error = await failed(made);
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`the pane ${FIRST_NEW_PANE} of the worker alpha is gone after the start`);
    expect(error.hint).not.toContain(POINTER);
  });
});

describe('the resume of a worker: the shared launch of a stopped worker', () => {
  const DEAD_PANE = '%20';
  const deadPane = { paneId: DEAD_PANE, pid: 4000, dead: true, inView: false } as const;
  const withDeadPane = (): Made => make({ tmux: { panes: [{ id: DEAD_PANE, session: 'demo', options: { '@worker': 'alpha' }, dead: true }] } });

  const resumed = async (made: Made, change: Partial<WorkerResumeRequest> = {}) => resumeWorker(made.deps, { ...request(), ...change });
  const resumedWell = (made: Made, expected: { readonly proxy: string | null }, change: Partial<WorkerResumeRequest> = {}) =>
    launchedBy(made, expected, () => resumed(made, change));

  it('launches with the checked id after --resume', async () => {
    const made = make();
    expect(await resumedWell(made, { proxy: null }, { resumeId: UUID })).toMatchObject({ paneId: FIRST_NEW_PANE });
    const words = wordsOf(made.tmux);
    expect(words[words.indexOf('--resume') + 1]).toBe(UUID);
  });

  it('starts a new conversation, with no --resume, when the caller gives no id', async () => {
    const made = make({ program: () => undefined });
    expect(await resumedWell(made, { proxy: null })).toMatchObject({ paneId: FIRST_NEW_PANE });
    expect(wordsOf(made.tmux)).not.toContain('--resume');
  });

  it('puts the proxy of the config in the argument list of a resume, after the health check and before the pane', async () => {
    const made = make();
    const config = configWith({ session: 'local' });
    expect(await resumedWell(made, { proxy: LOCAL_URL }, { resumeId: UUID, config })).toMatchObject({ paneId: FIRST_NEW_PANE });
    expect(made.deps.fetched).toEqual([`${LOCAL_URL}/health`]);
    expect(wordsOf(made.tmux)).toContain(`ANTHROPIC_BASE_URL=${LOCAL_URL}`);
  });

  it('closes each dead pane of the worker by its id before the launch', async () => {
    const made = withDeadPane();
    await resumedWell(made, { proxy: null }, { resumeId: UUID, deadPanes: [deadPane] });
    expect(made.tmux.panes().map((pane) => pane.id)).not.toContain(DEAD_PANE);
    expect(made.events.indexOf('tmux kill-pane')).toBeGreaterThanOrEqual(0);
    expect(made.events.indexOf('tmux kill-pane')).toBeLessThan(made.events.indexOf('tmux split-window'));
  });
});

describe('the launch of a worker: the last check of the panes and the stop mark', () => {
  const { stoppedFile } = workerPathsOf(HOME, 'alpha');
  const OTHER_PANE = '%20';
  const withPane = (change: Partial<PaneFixture>): Made =>
    make({ tmux: { panes: [{ id: OTHER_PANE, session: 'demo', ...change }] } });
  const splits = (made: Made): number => made.tmux.commands().filter((command) => command.startsWith('split-window')).length;

  it.each<[string, Partial<PaneFixture>]>([
    ['a live pane with the mark of the worker', { options: { '@worker': 'alpha' } }],
    ['a live pane with no mark that runs the launch of the worker', { command: launchWordsOf(HOME, 'alpha') }],
  ])('starts no pane beside %s, and keeps the stop mark', async (_name, change) => {
    const made = withPane(change);
    made.deps.seed(stoppedFile, 'a mark\n');
    const error = await failed(made);
    expect(error.message).toContain(`the worker alpha has a live pane already: ${OTHER_PANE}`);
    expect(splits(made)).toBe(0);
    expect(made.deps.files.has(stoppedFile)).toBe(true);
  });

  it.each<[string, Partial<PaneFixture>]>([
    ['a pane of the worker whose program ended', { options: { '@worker': 'alpha' }, command: launchWordsOf(HOME, 'alpha'), dead: true }],
    ['a live pane of another worker', { options: { '@worker': 'beta' }, command: launchWordsOf(HOME, 'beta') }],
  ])('launches beside %s', async (_name, change) => {
    await launched(withPane(change), { proxy: null });
  });

  it('starts no pane when the panes can not be read', async () => {
    const made = make({ tmux: { failing: 'list-panes' } });
    const error = await failed(made);
    expect(error.message).toContain('list-panes');
    expect(splits(made)).toBe(0);
  });

  it('removes the stop mark before the pane', async () => {
    const made = make();
    made.deps.seed(stoppedFile, 'a mark\n');
    const seen: boolean[] = [];
    const deps: FakeDeps = { ...made.deps, run: async (command, args, options) => {
      if (args[0] === 'split-window') seen.push(made.deps.files.has(stoppedFile));
      return made.deps.run(command, args, options);
    } };
    await launchedBy(made, { proxy: null }, () => launchWorker(deps, request()));
    expect(seen).toEqual([false]);
  });

  it('starts no pane when the stop mark can not be removed, and names the file', async () => {
    const made = make();
    made.deps.seedDir(stoppedFile);
    const error = await failed(made);
    expect(error.message).toContain(`cannot remove the stop mark ${stoppedFile}`);
    expect(splits(made)).toBe(0);
  });

  it('keeps the stop mark when a check before the pane fails', async () => {
    const made = make({ work: [] });
    made.deps.seed(stoppedFile, 'a mark\n');
    await failed(made);
    expect(made.deps.files.has(stoppedFile)).toBe(true);
  });

  it('starts no pane when a stop comes during the call before the pane, and keeps the mark', async () => {
    const made = make();
    const error = await failed(made, {
      keepStopped: true,
      beforePane: async () => {
        made.deps.seed(stoppedFile, 'a mark\n');
        return 'with-prompt';
      },
    });
    expect(error.message).toBe('a stop mark holds the worker alpha. No pane starts');
    expect(hasCode(error, stopMarkHolds)).toBe(true);
    expect(splits(made)).toBe(0);
    expect(made.deps.files.has(stoppedFile)).toBe(true);
  });

  it('starts no second pane when a live pane of the worker comes during the call before the pane', async () => {
    const made = make();
    const error = await failed(made, {
      keepStopped: true,
      beforePane: async () => {
        const args = splitWorkerPaneArgs({ id: 'demo', cwd: COPY, command: launchWordsOf(HOME, 'alpha') });
        if (!args.ok) throw new Error(args.error);
        await made.deps.run('tmux', args.value);
        return 'with-prompt';
      },
    });
    expect(error.message).toBe('the worker alpha has a live pane already: %3. No pane starts');
    expect(error.hint).toBe('Look at the pane in tmux. End it, then run "factory worker resume alpha" to try again.');
    // The one split is the split of the other launch.
    expect(splits(made)).toBe(1);
  });

  it.each<[string, Partial<WorkerLaunchRequest>, boolean]>([
    ['keeps a cancelled stop mark with keepStopped', { keepStopped: true }, true],
    ['removes a cancelled stop mark without keepStopped', {}, false],
  ])('%s', async (_name, change, stays) => {
    const made = make();
    expect((await writeStopMark(made.deps, HOME, 'alpha')).ok).toBe(true);
    // A session that the mark does not name cancels it.
    expect((await writeWorkerSession(made.deps, HOME, 'alpha', UUID)).ok).toBe(true);
    await launched(made, { proxy: null }, change);
    expect(made.deps.files.has(stoppedFile)).toBe(stays);
  });
});

describe('the launch of a worker: a failure after the pane exists', () => {
  it('closes the pane by its id when the mark can not be set, and fails', async () => {
    const made = make({ tmux: { failing: 'set-option' } });
    const error = await failed(made);
    expectLaunchRule(made, { proxy: null });
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('set-option');
    expect(error.message).toContain(FIRST_NEW_PANE);
    expect(error.hint).toBe('Run "factory worker resume alpha" to try again.');
    expect(made.events).toEqual(['tmux list-panes', 'tmux list-panes', 'tmux split-window', 'tmux set-option', 'tmux kill-pane']);
    expect(made.tmux.calls.at(-1)?.args).toEqual(['kill-pane', '-t', FIRST_NEW_PANE]);
    expect(panesOf(made)).toBe(START_PANES);
  });

  it('reports a program that ended before the mark as a failed resume, with the delete of the pointer file, not as a pane that stays open', async () => {
    const made = make({ tmux: { newPanesGoneAtOnce: true } });
    const error = await failed(made, { resumeId: UUID });
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`resume failed: the pane ${FIRST_NEW_PANE} of the worker alpha is gone after the start`);
    expect(error.message).not.toContain('stays open');
    expect(error.hint).toContain(`delete the file ${POINTER}. Then run "factory worker resume alpha".`);
    expect(panesOf(made)).toBe(START_PANES);
    expect(made.deps.sleeps).toEqual([]);
  });

  it('reports a program of a new worker that ended before the mark as an ended pane, with the resume command', async () => {
    const made = make({ tmux: { newPanesGoneAtOnce: true } });
    const error = await failed(made);
    expectLaunchRule(made, { proxy: null });
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`the pane ${FIRST_NEW_PANE} of the worker alpha is gone after the start`);
    expect(error.hint).toBe('Run "factory worker resume alpha" to try again.');
    expect(error.hint).not.toContain(POINTER);
  });

  it('names the pane that stays when it can not be closed', async () => {
    const made = make({
      tmux: { failing: 'set-option' },
      answer: (call) => (call.args[0] === 'kill-pane' ? exited(1, '', 'no way\n') : undefined),
    });
    const error = await failed(made);
    expectLaunchRule(made, { proxy: null });
    expect(error.kind).toBe('failure');
    expect(error.message).toContain(`the pane ${FIRST_NEW_PANE} stays`);
    expect(error.hint).toBe(`Close the pane with "tmux kill-pane -t ${FIRST_NEW_PANE}". Then run "factory worker resume alpha" to try again.`);
  });
});

describe('the launch of a worker: the place directly before the pane', () => {
  const PROMPT = 'go on with the task';
  const resume = { resumeId: UUID, prompt: PROMPT };
  const splits = (made: Made): number => made.tmux.commands().filter((command) => command.startsWith('split-window')).length;

  it('calls back one time before the pane, with a time before the pane', async () => {
    const made = make();
    const seen: { splits: number; at: string }[] = [];
    await launchWorker(made.deps, request({
      beforePane: async (launchedAt) => {
        seen.push({ splits: splits(made), at: launchedAt.toISOString() });
        return 'with-prompt';
      },
    }));
    expect(seen).toEqual([{ splits: 0, at: expect.any(String) }]);
    expect(splits(made)).toBe(1);
  });

  it('starts the pane with no prompt word when the call takes the prompt away', async () => {
    const made = make();
    await launchWorker(made.deps, request({ ...resume, beforePane: async () => 'without-prompt' }));
    expect(wordsOf(made.tmux)).toContain(UUID);
    expect(wordsOf(made.tmux)).not.toContain(PROMPT);
  });

  it('starts the pane with the prompt when the call keeps it', async () => {
    const made = make();
    await launchWorker(made.deps, request({ ...resume, beforePane: async () => 'with-prompt' }));
    expect(wordsOf(made.tmux)).toContain(PROMPT);
  });

  it('starts no pane when the call stops the launch', async () => {
    const made = make();
    const result = await launchWorker(made.deps, request({ ...resume, beforePane: async () => 'no-pane' }));
    expect(result).toMatchObject({
      ok: false, error: { message: 'the launch of the worker alpha stopped before its pane. No pane starts' },
    });
    expect(splits(made)).toBe(0);
  });

  it('does not call back when a live pane of the worker stops the launch', async () => {
    const made = make({ tmux: { panes: [{ id: '%20', session: 'demo', command: launchWordsOf(HOME, 'alpha') }] } });
    let calls = 0;
    await launchWorker(made.deps, request({ beforePane: async () => { calls += 1; return 'with-prompt'; } }));
    expect(calls).toBe(0);
  });

  it('gives the marked pane to the caller, also for a launch that no event confirms', async () => {
    const made = make({ program: () => undefined });
    const panes: LaunchedPane[] = [];
    const result = await launchWorker(made.deps, request({ ...resume, onPane: (pane) => panes.push(pane) }));
    expect(result.ok).toBe(false);
    expect(panes).toEqual([{
      look: expect.objectContaining({ paneId: FIRST_NEW_PANE, workerId: 'alpha', resuming: true, prompt: PROMPT, launchedAt: expect.any(Date) }),
      warnings: [],
    }]);
  });
});
