import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { files, stateGuard } from '../../src/names.js';
import { stateRel } from '../../src/state/layout.js';
import { makeSandbox, removeOpenSandboxes, type RunResult, type Sandbox } from './harness.js';
import { scaled } from './load.js';

/**
 * `factory decide` with the built program and real git, in a scratch folder with its own HOME and git identity. The node is made by
 * `init`, so the state repo, its delete guard and its board files are the ones that a user gets. The input and the output are pipes,
 * as in a session.
 */

let box: Sandbox;

/** The time limit of a case. */
const CASE_MS = scaled(120_000);

const BOARD_BLOCK = ['board:', '  states: [open, doing, done]', '  in_progress: doing', '  closed: done', ''].join('\n');

const BOARD_FILES = [files.board, files.waiting, files.decisionLog];

const stateDir = (): string => join(box.node, '.factory');

const stateGit = (args: readonly string[]): Promise<RunResult> => box.git(stateDir(), args);

const commitCount = async (): Promise<number> => Number((await stateGit(['rev-list', '--count', 'HEAD'])).stdout.trim());

const textOf = (file: string): Promise<string> => readFile(join(stateDir(), file), 'utf8');

const decisionsFolder = (): string => join(stateDir(), stateRel.profileDecisions);

const profileLog = (): string => join(stateDir(), stateRel.profileLog);

/** What a refused decide must leave as it is: the board files, the commits, the decisions folder and the log of the profile. */
const stateNow = async (): Promise<unknown> => ({
  board: await Promise.all(BOARD_FILES.map(textOf)),
  commits: await commitCount(),
  decisionsFolder: existsSync(decisionsFolder()),
  profileLog: existsSync(profileLog()),
});

const decide = (args: readonly string[]): Promise<RunResult> => box.run(['decide', ...args, '--home', box.node]);

beforeEach(async () => {
  box = await makeSandbox();
  const project = await box.makeProject('web');
  expect((await box.git(project, ['commit', '--allow-empty', '-q', '-m', 'first'])).code).toBe(0);
  const made = await box.run(['init', '--yes', '--home', box.node, '--name', 'demo', '--owner-name', 'Test Owner', '--project', project]);
  expect(made.code, made.stderr).toBe(0);
  const config = join(box.node, files.config);
  const text = await readFile(config, 'utf8');
  await writeFile(config, `${text}${text.endsWith('\n') ? '' : '\n'}${BOARD_BLOCK}`);
  const asked = await box.run(['request', 'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Yes', '--option', 'b=No', '--home', box.node]);
  expect(asked.code, asked.stderr).toBe(0);
}, CASE_MS);

afterEach(async () => {
  await box.remove();
});

afterAll(removeOpenSandboxes);

describe('decide (built binary)', () => {
  it(
    'records the first answer after init: one decisions folder, a first log.md and one state commit',
    async () => {
      expect(existsSync(decisionsFolder())).toBe(false);
      expect(existsSync(profileLog())).toBe(false);
      const before = await commitCount();

      const result = await decide(['D-1', 'a', '--made-by', 'Ada', '--json']);

      expect(result.code, result.stderr).toBe(0);
      const { at } = JSON.parse(result.stdout) as { at: string };
      expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const date = at.slice(0, 10);
      const stem = `${date}-d-1-pick`;
      expect(await readdir(decisionsFolder())).toEqual([`${stem}.md`]);
      const text = await readFile(join(decisionsFolder(), `${stem}.md`), 'utf8');
      expect(text).toContain(`time: ${at}\n`);
      expect(text).toContain('context: demo\n');
      expect(text).toContain('decided_by: "Ada"\n');
      expect(text).toContain('Option: a\n');
      expect(await readFile(profileLog(), 'utf8')).toBe(`# Decision log\n\n- ${date} D-1: a ([[${stem}]])\n`);

      expect(await commitCount()).toBe(before + 1);
      const committed = (await stateGit(['show', '--name-only', '--format=', 'HEAD'])).stdout.split('\n').filter((line) => line !== '');
      expect(committed).toEqual(expect.arrayContaining([join(stateRel.profileDecisions, `${stem}.md`), stateRel.profileLog, files.waiting, files.decisionLog]));
      expect((await stateGit(['status', '--porcelain'])).stdout).toBe('');

      expect(await textOf(files.waiting)).not.toContain('D-1');
      const { rows } = JSON.parse(await textOf(files.decisionLog)) as { rows: unknown[] };
      expect(rows).toEqual([{ item: 'D-1: Pick', decision: 'a', date, at, given_by: 'Ada', request: expect.stringContaining('"id":"D-1"') }]);

      const read = await decide(['read', 'D-1', '--json']);
      expect(read.code, read.stderr).toBe(0);
      expect(JSON.parse(read.stdout)).toMatchObject({ id: 'D-1', option: 'a', given_by: 'Ada', at });
    },
    CASE_MS,
  );

  it(
    'writes nothing for an option that the request does not have, and for a second answer',
    async () => {
      const before = await stateNow();
      expect((await decide(['D-1', 'zzz'])).code).toBe(2);
      expect(await stateNow()).toEqual(before);
      expect((await decide(['D-1', 'a'])).code).toBe(0);
      const answered = await stateNow();
      expect((await decide(['D-1', 'b'])).code).not.toBe(0);
      expect(await stateNow()).toEqual(answered);
    },
    CASE_MS,
  );

  it(
    'exits 4 with the delete guard off, and writes nothing',
    async () => {
      expect((await stateGit(['config', stateGuard.hooksPathKey, '/somewhere/else'])).code).toBe(0);
      const before = await stateNow();
      const result = await decide(['D-1', 'a']);
      expect(result.code, result.stderr).toBe(4);
      expect(await stateNow()).toEqual(before);
    },
    CASE_MS,
  );

  it('reads an open request and changes nothing', async () => {
    const before = await stateNow();
    const result = await decide(['read', 'D-1', '--json']);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr + result.stdout).toContain('D-1');
    expect(await stateNow()).toEqual(before);
  }, CASE_MS);
});
