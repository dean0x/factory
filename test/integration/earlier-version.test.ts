import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderBlock } from '../../src/blocks/managed.js';
import { writeOldStateHook } from '../helpers/old-state-hook.js';
import { makeSandbox, removeOpenSandboxes, type RunResult, type Sandbox } from './harness.js';
import { scaled } from './load.js';

/**
 * A factory folder in the file forms of version 0.7.0, with the built program and real git. The old keys, stores, blocks, board rows,
 * settings and the Git hook are written out here, because the package does not write them now.
 */

let box: Sandbox;

/** The time that a case may take: `init`, `upgrade` and one run of the program for each command. */
const CASE_MS = scaled(180_000);

const AT = '2030-01-02T03:04:05.678Z';
const STORES = ['guard-records.json', 'owner-records.json', 'owner-decisions.json', 'setup-acceptances.json'] as const;
const USER_RULE = 'Read(./private/**)';
const USER_STATUS_LINE = { type: 'command', command: 'my-line --short' };
const NOTICE = 'have no effect now. You can delete them.';

const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const stateDir = (): string => join(box.node, '.factory');
const claudeFile = (): string => join(box.node, 'coordinator', 'CLAUDE.md');
const localFile = (): string => join(box.node, 'factory.local.yaml');
const settingsFile = (): string => join(box.node, 'coordinator', '.claude', 'settings.local.json');
const storeDir = (): string => join(box.env['HOME'] ?? '', '.local', 'state', 'factory');

const factory = (args: readonly string[]): Promise<RunResult> => box.run([...args, '--home', box.node]);

/** A run that must exit 0. */
const mustRun = async (args: readonly string[]): Promise<RunResult> => {
  const result = await factory(args);
  expect(result.code, `${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(0);
  return result;
};

const mustGit = async (args: readonly string[]): Promise<string> => {
  const result = await box.git(stateDir(), args);
  expect(result.code, `git ${args.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
};

const blockText = (name: string, body: string): string => {
  const block = renderBlock({ name, version: 1, body });
  if (!block.ok) throw new Error(block.error.message);
  return block.value;
};

const STAGES = ['ticket', 'planning', 'plan-review', 'plan-approved', 'building', 'review', 'fixes', 'merged', 'released'];
const item = (id: string, title: string, stage: string) => ({ id, title, status: 'open', stage, stage_at: AT, stages: STAGES, notes: [] });
const request = (id: string, title: string) => ({
  id, title, question: 'Which one?', options: [{ key: 'a', text: 'The first.' }, { key: 'b', text: 'The second.' }], opened_at: AT, group: 'now',
});

const BOARD = {
  merge: [{ name: 'Docs', items: ['B-1'], note: 'Row note' }],
  items: [item('B-1', 'One', 'planning'), item('B-2', 'Two', 'plan-review')],
  tracks: [{ id: 'core', name: 'Core', roadmap: false }],
};
const WAITING = { intro: 'Items that wait.', groups: [], items: [request('D-2', 'Pick a color'), request('D-3', 'Pick a name')] };
const LOG = {
  rows: [{ item: 'D-1: Pick a guide', decision: 'a', date: '2030-01-02', by: 'owner', request: JSON.stringify(request('D-1', 'Pick a guide')) }],
};

/** The four stores of the user in the forms of version 0.7.0. The result holds the text of each one. */
const writeStores = async (root: string): Promise<ReadonlyMap<string, string>> => {
  const scope = { node: 'demo', root };
  const texts = new Map<string, string>([
    [STORES[0], JSON.stringify({ schema: 1, records: [{
      ...scope, prefix: { hash: 'a'.repeat(64), at: AT }, values: { 'owner-go': { value: 'on', at: AT }, secrets: { value: 'off', at: AT } },
    }] })],
    [STORES[1], JSON.stringify({ schema: 1, records: [{ kind: 'delegation', ...scope, point: 'merge', mode: 'delegated', at: AT }] })],
    [STORES[2], JSON.stringify({ schema: 1, records: [{ ...scope, id: 'D-1', option: 'a', hash: 'b'.repeat(64), at: AT }] })],
    [STORES[3], JSON.stringify({ schema: 1, acceptances: [] })],
  ]);
  await mkdir(storeDir(), { recursive: true, mode: 0o700 });
  for (const [name, text] of texts) await writeFile(join(storeDir(), name), text, { mode: 0o600 });
  return texts;
};

interface OldFolder {
  readonly stores: ReadonlyMap<string, string>;
  readonly local: string;
}

/** Turn a new folder into a folder of version 0.7.0. */
const makeOldFolder = async (): Promise<OldFolder> => {
  const made = await box.run(['init', '--yes', '--home', box.node, '--name', 'demo', '--owner-name', 'Test Owner']);
  expect(made.code, made.stderr).toBe(0);
  const root = await realpath(box.node);
  const stores = await writeStores(root);

  const config = join(box.node, 'factory.yaml');
  await writeFile(config, `${await box.read(config)}\nshared_guards:\n  secrets: on\nboard:\n  states: [open, doing, done]\n  in_progress: doing\n  closed: done\n`);
  const plain = await box.read(localFile());
  const local = `${plain.replace(/^owner:\n/m, 'owner:\n  prefix: "Note for {owner}"\n')}\nguards:\n  owner-go: on\n  secrets: off\napproval:\n  merge: delegated\n  release: each\n`;
  expect(local).toContain('Note for {owner}');
  await writeFile(localFile(), local);

  await mkdir(join(box.node, 'setup'), { recursive: true });
  await writeFile(join(box.node, 'setup', 'coordinator.md'), 'Read the team notes first.\n');

  const safety = blockText('safety', 'Text of safety.').replace('Text of safety.', 'Text of safety, with a line of the owner.');
  const text = await box.read(claudeFile());
  const at = text.indexOf('<!-- factory:begin context');
  expect(at).toBeGreaterThan(0);
  await writeFile(claudeFile(), `${text.slice(0, at)}${safety}\n\n${blockText('work-rules', 'Text of work-rules.')}\n\n${text.slice(at)}\nMy own last line.\n`);

  const settings = JSON.parse(await box.read(settingsFile())) as Record<string, unknown>;
  const oldRules = [join(root, 'factory.yaml'), join(root, 'factory.local.yaml'), join(storeDir(), STORES[0])].map((path) => `Edit(/${path})`);
  await writeFile(settingsFile(), jsonText({ ...settings, statusLine: USER_STATUS_LINE, permissions: { deny: [USER_RULE, ...oldRules] } }));

  const nodePath = join(stateDir(), 'node.json');
  const state = JSON.parse(await box.read(nodePath)) as { blocks: Record<string, number> };
  await writeFile(nodePath, jsonText({ ...state, created_with: '0.7.0', blocks: { ...state.blocks, safety: 1, 'work-rules': 1 } }));
  await writeFile(join(stateDir(), 'board.json'), jsonText(BOARD));
  await writeFile(join(stateDir(), 'waiting.json'), jsonText(WAITING));
  await writeFile(join(stateDir(), 'decision-log.json'), jsonText(LOG));
  await mustGit(['add', '--', 'node.json', 'board.json', 'waiting.json', 'decision-log.json']);
  await mustGit(['commit', '-q', '-m', 'The state of version 0.7.0']);
  await writeOldStateHook(box, stateDir(), join(box.root, 'gone', 'factory.js'));
  return { stores, local };
};

/** Each text file of the backup folder of the state, as one text. */
const backupText = async (): Promise<string> => {
  const folder = join(stateDir(), 'backups');
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return (await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n');
};

let old: OldFolder;

beforeEach(async () => {
  box = await makeSandbox();
  old = await makeOldFolder();
}, CASE_MS);

afterEach(async () => {
  await box.remove();
});

afterAll(removeOpenSandboxes);

describe('a factory folder in the file forms of version 0.7.0 (built binary)', () => {
  it('upgrades in one run, and keeps the board, the old keys, the old stores and the text of the user', async () => {
    const board = await box.read(join(stateDir(), 'board.json'));
    const upgraded = await mustRun(['upgrade']);
    expect(`${upgraded.stdout}${upgraded.stderr}`.split(NOTICE)).toHaveLength(2);

    for (const [name, text] of old.stores) expect(sha256(await box.read(join(storeDir(), name))), name).toBe(sha256(text));
    expect(await box.read(localFile())).toBe(old.local);
    expect(await box.read(join(stateDir(), 'board.json'))).toBe(board);
    expect(JSON.parse(await box.read(join(stateDir(), 'waiting.json')))).toEqual(WAITING);
    expect(JSON.parse(await box.read(join(stateDir(), 'decision-log.json')))).toEqual(LOG);

    const claude = await box.read(claudeFile());
    expect(claude).toContain('My own last line.');
    expect(claude).toContain('Read the team notes first.');
    expect(claude).not.toMatch(/factory:begin (safety|work-rules)/);
    const saved = await backupText();
    expect(saved).toContain('with a line of the owner');

    const settings = JSON.parse(await box.read(settingsFile())) as { permissions: unknown; statusLine: { command: string } };
    expect(settings.permissions).toEqual({ deny: [USER_RULE] });
    expect(settings.statusLine.command).toBe('factory hook statusline');
    expect(saved).toContain(USER_STATUS_LINE.command);

    expect((await mustRun(['upgrade'])).stdout).toContain('Nothing to upgrade.');
    await mustRun(['doctor']);
    expect(await mustGit(['status', '--porcelain'])).toBe('');
  }, CASE_MS);

  it('runs each group of commands after the upgrade, and takes a commit by hand', async () => {
    await mustRun(['upgrade']);

    expect((await mustRun(['start', '--dry-run'])).stderr).toContain(NOTICE);
    expect((await mustRun(['item', 'list'])).stdout).toContain('2 items in 1 track');
    await mustRun(['item', 'move', 'B-2', '--stage', 'plan-approved']);
    await mustRun(['item', 'close', 'B-2', '--reason', 'Not needed']);
    await mustRun(['item', 'add', '--title', 'Three']);
    expect((await mustRun(['queue', 'show'])).stdout).toContain('Docs');
    expect((await mustRun(['track', 'list'])).stdout).toContain('Core');
    expect((await mustRun(['request', 'list'])).stdout).toMatch(/Pick a color[\s\S]*Pick a name/);

    expect((await mustRun(['decide', 'read', 'D-1'])).stdout).toContain('Pick a guide');
    await mustRun(['decide', 'D-2', 'b']);
    await mustRun(['request', 'close', 'D-3', '--decision', 'Keep the name', '--made-by', 'Ada']);
    const log = JSON.parse(await box.read(join(stateDir(), 'decision-log.json'))) as { rows: Record<string, unknown>[] };
    expect(log.rows).toHaveLength(3);
    expect(log.rows).toContainEqual(LOG.rows[0]);
    for (const args of [['board'], ['status'], ['report'], ['worker', 'list'], ['node', 'children']]) await mustRun(args);

    await writeFile(join(stateDir(), 'mine.md'), 'my text\n');
    await mustGit(['add', '--', 'mine.md']);
    await mustGit(['commit', '-q', '-m', 'by hand']);
    expect((await factory(['guard', 'list'])).code).toBe(2);
    for (const [name, text] of old.stores) expect(await box.read(join(storeDir(), name)), name).toBe(text);
  }, CASE_MS);
});
