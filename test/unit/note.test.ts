import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { STATE_GITIGNORE, withAddedLines } from '../../src/state/files.js';
import { branchOf, workCopyOf, writeWorkerRecord } from '../../src/workers/registry.js';
import { createFakeDeps, registerRoot, type FakeDeps } from '../helpers/fake-deps.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { tokensOf } from '../helpers/token-budget.js';

const HOME = '/h/factory';
const NODE = sampleConfig().core.node.id;
const STATE = `${HOME}/.factory`;
const RESUME = `${STATE}/resume`;
const WORKERS = `${STATE}/workers`;
const WORKER = `${WORKERS}/alpha`;
const NODE_NOTES = `${RESUME}/${NODE}.notes.md`;
const WORKER_NOTES = `${WORKER}/notes.md`;
const NOW = '2030-01-02T03:04:05.678Z';

const make = async (session: string = NODE) => {
  const links: Record<string, string> = {};
  const deps = createFakeDeps({ cwd: HOME, env: { XDG_STATE_HOME: '/state', FACTORY_HOME: HOME, FACTORY_SESSION: session }, links });
  seedConfig(deps, HOME);
  registerRoot(deps, HOME, NODE);
  const worker = { id: 'alpha', project: 'app', workCopy: workCopyOf(HOME, 'app', 'alpha'), branch: branchOf('alpha') };
  expect((await writeWorkerRecord(deps, HOME, worker)).ok).toBe(true);
  return { deps, links };
};

const note = async (deps: FakeDeps, ...args: string[]) => {
  const sink = captureSink();
  const code = await runCli(['note', '--no-color', ...args], deps, sink);
  expect(deps.calls).toEqual([]);
  expect(deps.attached).toEqual([]);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};

const snapshot = (deps: FakeDeps): string => JSON.stringify([[...deps.files.entries()].sort(), [...deps.dirs].sort()]);

it.each([[NODE, NODE_NOTES], ['alpha', WORKER_NOTES]])('appends dated lines for %s', async (session, path) => {
  const { deps } = await make(session);
  expect(deps.dirs.has(RESUME)).toBe(false);
  expect(await note(deps, '  Check the board.  ')).toMatchObject({ code: 0, err: '' });
  expect(await note(deps, 'Read the result.')).toMatchObject({ code: 0, err: '' });
  expect(deps.files.get(path)).toBe(`${NOW} Check the board.\n${NOW} Read the result.\n`);
  expect(deps.modes.get(path)).toBe(0o600);
  expect(deps.dirs.has(RESUME)).toBe(session === NODE);
});

it('shows only the last ten lines and keeps the output within its budget', async () => {
  const { deps } = await make();
  const history = Array.from({ length: 12 }, (_, index) => `${NOW} Note ${index}: ${'x'.repeat(490)}\u001b`);
  deps.seed(NODE_NOTES, `${'x'.repeat(30_000)}\n${history.join('\n')}\n`);
  const { code, out, err } = await note(deps);
  expect({ code, err }).toEqual({ code: 0, err: '' });
  expect(out.trimEnd().split('\n').map((line) => line.split(': ')[0])).toEqual(history.slice(-10).map((line) => line.split(': ')[0]));
  expect(out).not.toContain('\u001b');
  const table = readFileSync(join(__dirname, '..', '..', 'docs', 'token-budget.md'), 'utf8');
  expect(table).toContain(`| \`factory note\` | Ten notes cut to 120 characters each | ${tokensOf(out)} |`);
  expect(tokensOf(out)).toBeLessThanOrEqual(500);
});

it('keeps a full note in JSON output', async () => {
  const { deps } = await make();
  const text = 'x'.repeat(500);
  expect((await note(deps, text)).code).toBe(0);
  const { code, out } = await note(deps, '--json');
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ schema: 'factory.note/v1', saved: false, notes: [`${NOW} ${text}`] });
});

it('shows no notes without it creating the resume folder', async () => {
  const { deps } = await make();
  const before = snapshot(deps);
  expect(await note(deps)).toMatchObject({ code: 0, out: 'No notes.\n', err: '' });
  expect(snapshot(deps)).toBe(before);
});

it.each([
  [{ FACTORY_HOME: undefined }, 'FACTORY_HOME'],
  [{ FACTORY_SESSION: undefined }, 'FACTORY_SESSION'],
  [{ FACTORY_SESSION: 'unknown' }, 'FACTORY_SESSION'],
  [{ FACTORY_SESSION: '../alpha' }, 'FACTORY_SESSION'],
])('refuses an incorrect caller (%j) without a write', async (env, reason) => {
  const { deps } = await make();
  const before = snapshot(deps);
  const result = await note({ ...deps, env: { ...deps.env, ...env } }, 'Check the board.');
  expect(result.code).toBe(2);
  expect(result.err).toContain(reason);
  expect(result.err).toContain('Run "factory note" from a session that Factory started.');
  expect(snapshot(deps)).toBe(before);
});

it.each([['x'.repeat(501)], ['First\nSecond'], ['Note\u001b'], ['First', 'Second']])(
  'refuses text outside the one-line format', async (...words) => {
    const { deps } = await make();
    const before = snapshot(deps);
    const result = await note(deps, ...words);
    expect(result.code).toBe(2);
    expect(result.err).toContain('Give one line of at most 500 visible characters.');
    expect(snapshot(deps)).toBe(before);
  },
);

it.each([
  [NODE, STATE], [NODE, RESUME], [NODE, NODE_NOTES],
  ['alpha', WORKER_NOTES],
])('refuses a link at %s: %s', async (session, path) => {
  const { deps, links } = await make(session);
  deps.seedDir(RESUME);
  deps.seed('/elsewhere/notes.md', 'Handwritten note.\n');
  links[path] = '/elsewhere';
  const before = snapshot(deps);
  const result = await note(deps, 'Check the board.');
  expect(result.code).toBe(4);
  expect(result.err).toContain('is a link');
  expect(result.err).toContain('run "factory doctor"');
  expect(snapshot(deps)).toBe(before);
});

it.each([WORKERS, WORKER])('checks %s again before it writes a worker note', async (path) => {
  const { deps, links } = await make('alpha');
  const before = snapshot(deps);
  const read = deps.fs.readTextLimited;
  const fs = { ...deps.fs, readTextLimited: async (...args: Parameters<typeof read>) => {
    const result = await read(...args);
    if (args[0] === `${WORKER}/worker.json`) links[path] = '/elsewhere';
    return result;
  } };
  const result = await note({ ...deps, fs }, 'Check the board.');
  expect(result.code).toBe(4);
  expect(result.err).toContain('is a link');
  expect(result.err).toContain('run "factory doctor"');
  expect(snapshot(deps)).toBe(before);
});

it('refuses a folder at the notes file path', async () => {
  const { deps } = await make();
  deps.seedDir(NODE_NOTES);
  const before = snapshot(deps);
  const result = await note(deps, 'Check the board.');
  expect(result.code).toBe(4);
  expect(result.err).toContain('is not a regular file');
  expect(result.err).toContain('run "factory doctor"');
  expect(snapshot(deps)).toBe(before);
});

it('gives the state repo an ignore rule for coordinator notes on init and upgrade', () => {
  const rule = 'resume/*.notes.md';
  expect(STATE_GITIGNORE.split('\n')).toContain(rule);
  expect(withAddedLines('workers/\n').added).toContain(rule);
  expect(STATE_GITIGNORE.split('\n')).not.toContain('resume/');
});
