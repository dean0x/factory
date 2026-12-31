import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { workerLaunchMarks } from '../../src/launch/argv.js';
import { commandLines, roleText } from '../../src/names.js';
import { launchWorker } from '../../src/workers/launch.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { createFakeDeps, registerRoot, type FakeDeps } from '../helpers/fake-deps.js';
import { seedSetupText, settingsFileOf, STATE_ENV } from '../helpers/role-delivery.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { tmuxHandler, type TmuxLog } from '../helpers/tmux-fake.js';
import { startsSession, withProgram } from '../helpers/worker-program.js';

/**
 * The whole path from a launch to the role text, with the builders of the program and no stand-in for any of them: the settings file
 * that the launch writes, the launch of the worker, and the hook command that the settings file names, run through the router with
 * the variables of the launch. A launch that has no path to the role text must fail here, and a launch that is refused must make no pane.
 */

const HOME = '/h/node';
const WORKER = 'alpha';
const COPY = `${HOME}/work-copies/web/${WORKER}`;
const SESSION = '00000000-0000-4000-8000-000000000001';
const SETUP_LINE = 'Write tests first.';
const SETTINGS_FILE = settingsFileOf(COPY);
const NODE_ID = sampleConfig().core.node.id;

const FIXTURE = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'claude', 'payloads.json'), 'utf8')) as {
  readonly hooks: { readonly SessionStart: Readonly<Record<string, unknown>> };
};

interface World {
  /** The text of the setup file. Default: one known line. */
  readonly text?: string;
  /** The settings file of the work copy. Default: no file, so the launch writes it. */
  readonly settings?: string;
}

interface Made {
  readonly deps: FakeDeps;
  readonly tmux: TmuxLog;
}

/** A node with a worker that has a record and a work copy, the setup file of the world, and the settings of its work copy. */
const make = async (world: World = {}): Promise<Made> => {
  const { handler, log } = tmuxHandler({ sessions: { [NODE_ID]: HOME } });
  const deps = createFakeDeps({
    env: { PATH: '/bin', ...STATE_ENV },
    run: (call) => handler(call),
  });
  seedConfig(deps, HOME);
  registerRoot(deps, HOME, NODE_ID);
  deps.seedDir(COPY);
  const written = await writeWorkerRecord(deps, HOME, { id: WORKER, project: 'web', workCopy: COPY, branch: `worker/${WORKER}` });
  expect(written.ok).toBe(true);
  seedSetupText(deps, HOME, world.text ?? `${SETUP_LINE}\n`);
  if (world.settings !== undefined) deps.seed(SETTINGS_FILE, world.settings);
  return { deps: withProgram(deps, log, startsSession(HOME, WORKER)), tmux: log };
};

const launch = (made: Made) =>
  launchWorker(made.deps, { home: HOME, config: sampleConfig(), worker: { id: WORKER, project: 'web', workCopy: COPY }, retry: commandLines.workerNew });

const panesMade = (made: Made): readonly string[] => made.tmux.commands().filter((command) => command.startsWith('split-window'));

/** The variables that the launch gives the pane: the words `NAME=value` of its start command. */
const paneEnvOf = (made: Made): Readonly<Record<string, string>> => {
  const split = made.tmux.calls.find((call) => call.args[0] === 'split-window');
  const words = split?.args.slice(split.args.indexOf('--') + 1) ?? [];
  const variables = workerLaunchMarks(HOME, WORKER).variables;
  for (const variable of variables) expect(words).toContain(variable);
  return Object.fromEntries(variables.map((variable) => [variable.slice(0, variable.indexOf('=')), variable.slice(variable.indexOf('=') + 1)]));
};

/** The command that the settings file names for the start of a session, run through the router as the program of the pane runs it. */
const runStartHook = async (made: Made, source: string) => {
  const settings = JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? '{}') as {
    hooks?: { SessionStart?: { hooks: { command: string }[] }[] };
  };
  const command = settings.hooks?.SessionStart?.[0]?.hooks[0]?.command ?? '';
  const [, ...argv] = command.split(' ');
  const stdin = JSON.stringify({ ...FIXTURE.hooks.SessionStart, session_id: SESSION, source });
  const hookDeps: Deps = { ...made.deps, cwd: COPY, env: { ...STATE_ENV, ...paneEnvOf(made) }, readStdin: async () => ok(stdin) };
  const sink = captureSink();
  const code = await runCli(argv, hookDeps, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

const withoutHook = (event: string): string =>
  JSON.stringify({ hooks: Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== event)) });

const startupOnly = JSON.stringify({
  hooks: { ...ownSettingsEntries.hooks, SessionStart: [{ matcher: 'startup', hooks: ownSettingsEntries.hooks['SessionStart']?.[0]?.hooks ?? [] }] },
});

describe('a worker that launches gets its role text', () => {
  it.each([
    ['startup', undefined],
    ['resume', undefined],
    ['clear', undefined],
    ['compact', undefined],
    ['startup', withoutHook('SessionStart')],
    ['startup', startupOnly],
  ])('prints the known setup line at the session start with the source %s, for the work copy settings %s', async (source, settings) => {
    const made = await make(settings === undefined ? {} : { settings });
    expect((await launch(made)).ok).toBe(true);
    expect(panesMade(made)).toHaveLength(1);
    const ran = await runStartHook(made, source);
    expect({ code: ran.code, err: ran.err }).toEqual({ code: 0, err: '' });
    const printed = JSON.parse(ran.out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(printed.hookSpecificOutput.hookEventName).toBe('SessionStart');
    const lines = printed.hookSpecificOutput.additionalContext.split('\n');
    expect(lines[0]).toBe(roleText.sourceLine);
    expect(lines).toContain(SETUP_LINE);
  });
});

describe('a setup file with a fault', () => {
  const MARKER = '<!-- factory:begin safety v1 sha256=abc -->\n';

  it.each([
    ['a text above the cap', `${'x'.repeat(8_500)}\n`],
    ['a block marker', MARKER],
  ])('stops a launch with %s (exit 1), and makes no pane', async (_name, text) => {
    const made = await make({ text });
    const result = await launch(made);
    if (result.ok) throw new Error('expected a stop');
    expect(exitCodeOf[result.error.kind]).toBe(1);
    expect(panesMade(made)).toEqual([]);
  });

  it('gives the package rules to a session of a worker that runs already, with one line for the fault', async () => {
    const made = await make();
    expect((await launch(made)).ok).toBe(true);
    seedSetupText(made.deps, HOME, MARKER);
    const ran = await runStartHook(made, 'compact');
    expect(ran.code).toBe(0);
    const lines = (JSON.parse(ran.out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext.split('\n');
    expect(lines[0]).toBe(roleText.sourceLine);
    expect(lines.some((line) => line.startsWith('- Your resume file is '))).toBe(true);
    expect(lines.at(-1)).toBe('The setup text is missing here: setup/roles/worker.md holds a line that starts a managed block.');
  });
});

describe('settings that turn every hook off', () => {
  const NO_TEXT_LINE = `The worker ${WORKER} gets no role text: disableAllHooks is true in ${SETTINGS_FILE}.`;
  const linesAboutHooks = (made: Made): readonly string[] => made.deps.warned.filter((line) => line.includes('disableAllHooks'));

  it.each([
    ['with the hooks of the program', { ...ownSettingsEntries, disableAllHooks: true }],
    ['with no other key', { disableAllHooks: true }],
  ])('starts the worker, prints one line and keeps the key, for a file %s', async (_name, settings) => {
    const made = await make({ settings: JSON.stringify(settings) });
    expect((await launch(made)).ok).toBe(true);
    expect(panesMade(made)).toHaveLength(1);
    expect(linesAboutHooks(made)).toEqual([NO_TEXT_LINE]);
    expect(JSON.parse(made.deps.files.get(SETTINGS_FILE) ?? '{}')).toMatchObject({ disableAllHooks: true });
  });

  it.each([
    ['no such key', undefined],
    ['the value false', JSON.stringify({ disableAllHooks: false })],
    ['a value that is no boolean', JSON.stringify({ disableAllHooks: 'true' })],
  ])('prints no line for %s', async (_name, settings) => {
    const made = await make(settings === undefined ? {} : { settings });
    expect((await launch(made)).ok).toBe(true);
    expect(linesAboutHooks(made)).toEqual([]);
  });
});
