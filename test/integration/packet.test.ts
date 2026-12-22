import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseBlocks, sha256Hex, type ParsedBlock } from '../../src/blocks/managed.js';
import { blockNames, defaultOwnerPrefix, env, files, program } from '../../src/names.js';
import { mergePacketSchema, type MergePacket } from '../../src/upgrade/packet-data.js';
import { runInTerminal, scriptGate } from './fake-terminal.js';
import { DIST, makeSandbox, placesInStateRepo, removeOpenSandboxes, treeOf, type Sandbox } from './harness.js';
import { scaled } from './load.js';

/**
 * `factory packet apply` with the built program and real git, in a scratch folder with its own HOME. The packet comes from a real
 * upgrade: the owner adds a line next to a line of the coordinator block, and a copy of the built program holds a newer version
 * of that block with another text of the same line.
 */

const gate = scriptGate();
if (gate === 'skip') console.warn('packet.test.ts is skipped: the program script is not installed.');

const CASE_MS = scaled(120_000);
const PACKAGE_TEXT = 'Coordinate. Do not produce.';
const NEXT_PACKAGE_TEXT = 'Coordinate the work. Do not produce.';
const OWNER_LINE = '- Write short notes for this team.';
const QUESTION = /Apply this draft to block coordinator\? \[y\/N\] $/;

let box: Sandbox;
/** The copy of the built program with the newer coordinator block. */
let next: string;
let packet: MergePacket;
/** The words of the command that the packet names, without the program. */
let applyWords: readonly string[];
let draftPath: string;

const packetPath = (): string => join(box.node, '.factory', 'merge', 'packets', 'coordinator.json');
const userState = (): string => join(box.env['HOME'] ?? '', '.local', 'state', program);
const recordPath = (): string => join(userState(), files.applyRecords);

/** Add the line of the owner below the line that holds a text. */
const withOwnerLine = (text: string, below: string): string => {
  const changed = text.split('\n').flatMap((line) => (line.includes(below) ? [line, OWNER_LINE] : [line])).join('\n');
  expect(changed).not.toBe(text);
  return changed;
};

const coordinatorBlock = async (): Promise<ParsedBlock> => {
  const parsed = parseBlocks(await box.read(join(box.node, 'coordinator', files.claudeMd)));
  const block = parsed.ok ? parsed.value.find(({ name }) => name === blockNames.coordinator) : undefined;
  if (block === undefined) throw new Error('expected a coordinator block');
  return block;
};

const commitCount = async (): Promise<number> =>
  Number((await box.git(join(box.node, '.factory'), ['rev-list', '--count', '--all'])).stdout.trim());

/** Each file of the factory folder and of the state folder of the user, with its text. */
const filesNow = async (): Promise<Readonly<Record<string, string>>> => {
  const found: Record<string, string> = {};
  for (const folder of [box.node, userState()]) {
    for (const path of await treeOf(folder)) {
      if ((await lstat(join(folder, path))).isFile()) found[join(folder, path)] = await readFile(join(folder, path), 'utf8');
    }
  }
  return found;
};

const applyInTerminal = (options: Parameters<typeof runInTerminal>[2]) =>
  runInTerminal(box, [process.execPath, next, ...applyWords], { cwd: box.node, ...options });

beforeEach(async () => {
  box = await makeSandbox();
  const made = await box.run(['init', '--yes', '--home', box.node, '--name', 'demo', '--owner-name', 'Test Owner']);
  expect(made.code, made.stderr).toBe(0);
  const claude = join(box.node, 'coordinator', files.claudeMd);
  await writeFile(claude, withOwnerLine(await box.read(claude), PACKAGE_TEXT));

  const source = await box.read(DIST);
  const version = /(name: blockNames\.coordinator,\s+version: )(\d+)/;
  expect(source).toMatch(version);
  expect(source).toContain(PACKAGE_TEXT);
  next = join(box.root, 'factory-next.js');
  await writeFile(next, source.replace(PACKAGE_TEXT, NEXT_PACKAGE_TEXT)
    .replace(version, (_all, head: string, found: string) => `${head}${Number(found) + 1}`));

  const upgraded = await box.run(['upgrade', '--home', box.node, '--json'], { program: next });
  expect(upgraded.code, upgraded.stderr).toBe(0);
  expect(JSON.parse(upgraded.stdout)).toMatchObject({ packets: [{ block: blockNames.coordinator, action: 'write' }] });

  // The packet itself tells its reader where the draft goes and which command to run.
  packet = mergePacketSchema.parse(JSON.parse(await box.read(packetPath())));
  const [, draft, command] = /new body in (\S+\.md)\..*"factory ([^"]+)"/.exec(packet.howTo) ?? [];
  if (draft === undefined || command === undefined) throw new Error(`the packet names no draft file or no command: ${packet.howTo}`);
  draftPath = join(box.node, draft);
  applyWords = command.split(' ');
  await writeFile(draftPath, withOwnerLine(packet.incoming, NEXT_PACKAGE_TEXT));
}, CASE_MS);

afterEach(async () => {
  await box.remove();
});

afterAll(removeOpenSandboxes);

describe('factory packet apply (built binary)', () => {
  it.runIf(gate === 'fail')('needs the program script, because the variable CI is set', () => {
    throw new Error('the program script is not installed, and the tests run with CI set');
  });

  it('refuses with no terminal, names the terminal window and writes nothing', async () => {
    const before = await filesNow();
    const refused = await box.run(applyWords, { cwd: box.node, program: next, input: 'y\n' });
    expect(refused).toMatchObject({ code: 4, stdout: '' });
    expect(refused.stderr).toContain('apply needs a terminal window');
    expect(refused.stderr).toContain('Run "factory packet apply coordinator" in a terminal window with no redirect.');
    expect(await filesNow()).toEqual(before);
  }, CASE_MS);

  it.skipIf(gate !== 'run')('refuses a terminal run when standard error goes to a file', async () => {
    const before = await filesNow();
    const reviewFile = join(box.root, 'review.txt');
    const refused = await runInTerminal(box, [
      '/bin/sh', '-c', 'printf "Ready for the test? "; "$@" 2> "$REVIEW_FILE"', 'sh', process.execPath, next, ...applyWords,
    ], {
      cwd: box.node, env: { REVIEW_FILE: reviewFile }, totalMs: 15_000,
      exchanges: [{ prompt: /Ready for the test\? $/, answer: '' }],
    });
    const message = await box.read(reviewFile);
    expect(refused.code).toBe(4);
    expect(message).toContain('apply needs a terminal window');
    expect(message).toContain('Run "factory packet apply coordinator" in a terminal window with no redirect.');
    expect(message).not.toContain(OWNER_LINE);
    expect(await filesNow()).toEqual(before);
  }, CASE_MS);

  it.skipIf(gate !== 'run')('refuses in a session, also as a dry run, and outside it the same packet gets a question with no as the default', async () => {
    const before = await filesNow();
    const session = { [env.session]: 'demo' };
    const refused = await applyInTerminal({ env: session });
    expect(refused.code, refused.screen).toBe(4);
    expect(refused.screen).toContain('a factory session cannot apply a packet');
    expect(refused.screen).toContain('Run "factory packet apply coordinator" in a terminal window outside a factory session.');
    const dryRun = await box.run([...applyWords, '--dry-run'], { cwd: box.node, env: session, program: next });
    expect(dryRun).toMatchObject({ code: 4, stdout: '' });
    expect(dryRun.stderr).toContain('a factory session cannot apply a packet');

    const declined = await applyInTerminal({ exchanges: [{ prompt: QUESTION, answer: '' }] });
    expect(declined.code, declined.screen).toBe(0);
    expect(declined.screen).toContain('Nothing changed.');
    expect(await filesNow()).toEqual(before);
  }, CASE_MS);

  it.skipIf(gate !== 'run')('writes the draft after a yes, and keeps the owner prefix out of the state repo, the packet files and the apply record', async () => {
    const state = join(box.node, '.factory');
    expect(await box.read(join(box.node, 'coordinator', files.claudeMd))).toContain(defaultOwnerPrefix);
    expect(await box.read(packetPath())).not.toContain(defaultOwnerPrefix);
    expect(await placesInStateRepo(box, defaultOwnerPrefix)).toEqual([]);
    const draft = await box.read(draftPath);
    const commits = await commitCount();

    const applied = await applyInTerminal({ exchanges: [{ prompt: QUESTION, answer: 'y' }] });
    expect(applied.code, applied.screen).toBe(0);
    expect(applied.screen).toContain(NEXT_PACKAGE_TEXT);
    expect(applied.screen).toContain('Applied the draft to block coordinator.');
    expect(applied.screen).not.toContain(defaultOwnerPrefix);
    expect(await coordinatorBlock()).toMatchObject({ body: draft, version: packet.binding.to });

    // The apply closes the packet and makes one commit of the block version.
    const mergeFiles = await treeOf(join(state, 'merge'));
    expect(mergeFiles.filter((path) => path.includes(packet.id) || path.endsWith('.json'))).toEqual([]);
    expect(await commitCount()).toBe(commits + 1);
    expect((await box.git(state, ['show', '--name-only', '--format=', 'HEAD'])).stdout.trim()).toBe(files.nodeState);

    // The search finds a text that the state repo does hold, so an empty result for the prefix is a proof.
    expect(await placesInStateRepo(box, `"${blockNames.coordinator}"`)).toEqual(['tracked files', 'commits']);
    expect(await placesInStateRepo(box, defaultOwnerPrefix)).toEqual([]);
    for (const [path, text] of Object.entries(await filesNow())) {
      if (path.startsWith(join(state, 'merge'))) expect(text, path).not.toContain(defaultOwnerPrefix);
    }

    const records = await box.read(recordPath());
    expect((await stat(recordPath())).mode & 0o777).toBe(0o600);
    expect((await stat(userState())).mode & 0o777).toBe(0o700);
    expect(JSON.parse(records)).toMatchObject({ records: [{
      block: blockNames.coordinator, from: packet.binding.from, to: packet.binding.to, writtenHash: sha256Hex(draft),
    }] });
    expect(records).not.toContain(defaultOwnerPrefix);
    expect(records).not.toContain(OWNER_LINE);

    const again = await box.run(['upgrade', '--home', box.node], { program: next });
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain('Nothing to upgrade.');
  }, CASE_MS);
});
