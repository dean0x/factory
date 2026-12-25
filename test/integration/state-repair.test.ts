import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { repairAnswerCheck } from '../../src/board/repair-answers.js';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { layoutOf } from '../../src/state/layout.js';
import { undoRepair } from '../../src/state/repair.js';
import { captureSink } from '../helpers/sink.js';
import { DIST, makeSandbox, removeOpenSandboxes, type Sandbox } from './harness.js';

const BOARD = 'board.json';
const WAITING = 'waiting.json';
const LOG = 'decision-log.json';
const PROFILE = 'decision-profile';
const RECORD = `${PROFILE}/decisions/2026-02-01-d-1.md`;
const STAGED_RECORD = `${PROFILE}/decisions/2026-02-01-d-2-title.md`;
const BOARD_EDIT = 'unchecked board edit\n';
const LOG_EDIT = 'unchecked log edit\n';

let box: Sandbox;
let deps: Deps;
let state: string;
const path = (name: string) => join(state, name);
const put = (name: string, text: string | Buffer) => writeFile(path(name), text);
const text = (name: string) => readFile(path(name), 'utf8');
const git = async (...args: string[]) => {
  const result = await box.git(state, args);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
};
const call = async (words: readonly string[], target = deps) => {
  const sink = captureSink();
  const code = await runCli(words, target, sink);
  return { code, out: sink.out.join(''), err: sink.errors.join('') };
};
const repair = (undo = false, target = deps) => call(['state', 'repair', '--home', box.node, '--json', ...(undo ? ['--undo'] : [])], target);
const copies = () => readdir(path('backups')).catch(() => []);
const stage = (...paths: string[]) => git('add', '--', ...paths);
const commit = () => git('commit', '-qm', 'set up case');
const digest = (name: string) => readFile(path(name)).then((data) => createHash('sha256').update(data).digest('hex'), () => null);
const snapshot = async () => ({
  head: await git('rev-parse', 'HEAD'), index: await git('ls-files', '--stage'),
  board: await digest(BOARD), waiting: await digest(WAITING), log: await digest(LOG), copies: await copies(),
});
const dirtyPair = async () => {
  await put(BOARD, BOARD_EDIT);
  await put(`${PROFILE}/log.md`, LOG_EDIT);
  await stage(BOARD, `${PROFILE}/log.md`);
};
const inCopy = (name: string) => name.startsWith(`${path('backups')}/`);

beforeEach(async () => {
  box = await makeSandbox();
  const project = await box.makeProject('web');
  const made = await box.run(['init', '--yes', '--home', box.node, '--name', 'demo', '--owner-name', 'Test Owner', '--project', project]);
  expect(made.code, made.stderr).toBe(0);
  const config = join(box.node, 'factory.yaml');
  await writeFile(config, `${await readFile(config, 'utf8')}\nboard:\n  states: [open, doing, done]\n  in_progress: doing\n  closed: done\n`);
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']) vi.stubEnv(name, box.env[name]);
  deps = { ...createNodeDeps(), cwd: box.node, env: box.env, programArgv: [process.execPath, DIST] };
  state = join(box.node, '.factory');
}, 15_000);

afterEach(async () => {
  vi.unstubAllEnvs();
  await box.remove();
});
afterAll(removeOpenSandboxes);

it('lists an ignored record, a staged record and an unrelated path without a write', async () => {
  await mkdir(path(`${PROFILE}/decisions`), { recursive: true });
  await writeFile(path('.git/info/exclude'), `${RECORD}\n`);
  await put(RECORD, 'ignored\n');
  await put(STAGED_RECORD, 'staged\n');
  await put('note.txt', 'other\n');
  await stage(STAGED_RECORD);
  const before = await snapshot();
  const index = await readFile(path('.git/index'));
  const listed = await repair();
  expect(listed.code, listed.err).toBe(0);
  expect(JSON.parse(listed.out)).toMatchObject({ schema: 'factory.state-repair/v1', action: 'list', changed: [RECORD, STAGED_RECORD], other: ['note.txt'] });
  expect(await snapshot()).toEqual(before);
  expect(await readFile(path('.git/index'))).toEqual(index);
  expect(await text(RECORD)).toBe('ignored\n');
  expect(await text(STAGED_RECORD)).toBe('staged\n');
});

it('restores staged state with one private copy per file and keeps other edits and HEAD', async () => {
  const original = await text(BOARD);
  const head = await git('rev-parse', 'HEAD');
  await dirtyPair();
  await put('outside', 'other edit\n');
  await put('staged', 'other staged\n');
  await stage('staged');
  const undone = await repair(true);
  expect(undone.code, undone.err).toBe(0);
  expect(JSON.parse(undone.out)).toMatchObject({ action: 'undo', restored: [BOARD], removed: [`${PROFILE}/log.md`], left: [] });
  const saved = await copies();
  expect(saved).toHaveLength(2);
  expect((await Promise.all(saved.map((name) => text(`backups/${name}`)))).sort()).toEqual([BOARD_EDIT, LOG_EDIT].sort());
  expect(await Promise.all(saved.map(async (name) => (await stat(path(`backups/${name}`))).mode & 0o777))).toEqual([0o600, 0o600]);
  expect(await text(BOARD)).toBe(original);
  expect(await git('show', ':board.json')).toBe(original);
  expect(await git('diff', '--cached', '--name-only')).toBe('staged\n');
  expect(await text('outside')).toBe('other edit\n');
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await repair(true)).toMatchObject({ code: 0, out: expect.stringContaining('"left": []') });
  expect(await copies()).toEqual(saved);
});

it('refuses an index version that is in neither the work tree nor HEAD before the first copy', async () => {
  await dirtyPair();
  await put(BOARD, 'third version\n');
  const before = await snapshot();
  const result = await repair(true);
  expect(result).toMatchObject({ code: 1, err: expect.stringMatching(/staged.*board\.json|board\.json.*staged/) });
  expect(await snapshot()).toEqual(before);
});

it.each(['backups', PROFILE, RECORD])('refuses a link at %s before the first copy', async (name) => {
  await put(BOARD, BOARD_EDIT);
  if (name === PROFILE) await rename(path(PROFILE), path('profile-copy'));
  if (name === RECORD) await mkdir(path(`${PROFILE}/decisions`), { recursive: true });
  await symlink(box.root, path(name));
  const before = await snapshot();
  const result = await repair(true);
  expect(result).toMatchObject({ code: 4, err: expect.stringContaining(`${name} is a link`) });
  expect(await snapshot()).toEqual(before);
});

it.each(['disk UTF-8', 'commit UTF-8', 'size', 'count'] as const)('refuses unsafe input before copies: %s', async (fault) => {
  if (fault === 'commit UTF-8') {
    await put(`${PROFILE}/log.md`, Buffer.from([0xff]));
    await stage(`${PROFILE}/log.md`);
    await commit();
    await put(`${PROFILE}/log.md`, LOG_EDIT);
  } else if (fault === 'count') {
    await mkdir(path(`${PROFILE}/decisions`), { recursive: true });
    for (let n = 1; n <= 101; n += 1) await put(`${PROFILE}/decisions/2026-02-01-d-${n}.md`, 'new\n');
  } else {
    await put(BOARD, fault === 'disk UTF-8' ? Buffer.from([0xff]) : Buffer.alloc(1_048_577, 65));
  }
  const before = await snapshot();
  const result = await repair(true);
  expect(result).toMatchObject({ code: 1, err: expect.stringMatching(fault.endsWith('UTF-8') ? /UTF-8/ : fault === 'size' ? /1048576/ : /100 changed/) });
  expect(await snapshot()).toEqual(before);
});

it('restores a renamed board without changing the new name', async () => {
  const original = await text(BOARD);
  await git('mv', '--', BOARD, 'old-board.json');
  const listed = await repair();
  expect(JSON.parse(listed.out)).toMatchObject({ changed: [BOARD], other: ['old-board.json'] });
  expect(await repair(true)).toMatchObject({ code: 0 });
  expect(await text(BOARD)).toBe(original);
  expect(await text('old-board.json')).toBe(original);
  expect(await git('diff', '--cached', '--name-only')).toBe('old-board.json\n');
});

it('refuses when HEAD does not hold a required board file', async () => {
  await git('-c', 'core.hooksPath=/dev/null', 'rm', '--', BOARD);
  await git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'remove board');
  await put(BOARD, BOARD_EDIT);
  const before = await snapshot();
  const result = await repair(true);
  expect(result).toMatchObject({ code: 1, err: expect.stringContaining('the last commit does not hold board.json') });
  expect(await snapshot()).toEqual(before);
});

it('keeps a late staged entry and reports the copies without a work tree change', async () => {
  await dirtyPair();
  const id = (await git('hash-object', '-w', 'board.json')).trim();
  await put('late', 'new staged entry\n');
  const late = (await git('hash-object', '-w', 'late')).trim();
  let count = 0;
  const target = { ...deps, fs: { ...deps.fs, writeTextExclusive: async (name: string, value: string, mode: number) => {
    const created = await deps.fs.writeTextExclusive(name, value, mode);
    if (inCopy(name) && ++count === 2) await git('update-index', '--cacheinfo', `100644,${late},${BOARD}`);
    return created;
  } } };
  const result = await repair(true, target);
  expect(result.code, result.err).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({ left: [BOARD, `${PROFILE}/log.md`], copies: expect.arrayContaining([expect.any(String), expect.any(String)]) });
  expect(await git('rev-parse', ':board.json')).toBe(`${late}\n`);
  expect(await text(BOARD)).toBe(BOARD_EDIT);
  expect(await text(`${PROFILE}/log.md`)).toBe(LOG_EDIT);
  await git('update-index', '--cacheinfo', `100644,${id},${BOARD}`);
  expect(await repair(true)).toMatchObject({ code: 0 });
});

it('does not overwrite a file that changes after the copies and completes on the next run', async () => {
  await dirtyPair();
  let count = 0;
  const target = { ...deps, fs: { ...deps.fs, writeTextExclusive: async (name: string, value: string, mode: number) => {
    const created = await deps.fs.writeTextExclusive(name, value, mode);
    if (inCopy(name) && ++count === 2) await put(BOARD, 'late work tree edit\n');
    return created;
  } } };
  const result = await repair(true, target);
  expect(result.code, result.err).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({ left: [BOARD, `${PROFILE}/log.md`], copies: expect.arrayContaining([expect.any(String), expect.any(String)]) });
  expect(await text(BOARD)).toBe('late work tree edit\n');
  expect(await git('diff', '--cached', '--name-only')).toBe('');
  expect(await repair(true)).toMatchObject({ code: 0 });
  expect(await Promise.all((await copies()).map((name) => text(`backups/${name}`)))).toContain('late work tree edit\n');
});

it('does not reset the index if the second private copy fails', async () => {
  await dirtyPair();
  const before = await snapshot();
  let count = 0;
  const target = { ...deps, fs: { ...deps.fs, writeTextExclusive: (name: string, value: string, mode: number) =>
    inCopy(name) && ++count === 2 ? Promise.resolve(failure('copy failed')) : deps.fs.writeTextExclusive(name, value, mode) } };
  const result = await repair(true, target);
  expect(result.code).toBe(1);
  const output = JSON.parse(result.out);
  expect(output).toMatchObject({ left: [BOARD, `${PROFILE}/log.md`], copies: [expect.any(String)] });
  expect(await snapshot()).toEqual({ ...before, copies: await copies() });
  expect(await copies()).toHaveLength(1);
  expect(await text(output.copies[0].replace(/^\.factory\//, ''))).toBe(BOARD_EDIT);
});

it.each(['staged', 'unstaged'])('reports the index lock and keeps %s files as they were', async (kind) => {
  await put(BOARD, BOARD_EDIT);
  if (kind === 'staged') await stage(BOARD);
  await put('.git/index.lock', 'another process\n');
  const before = await snapshot();
  const result = await call(['state', 'repair', '--undo', '--home', box.node]);
  expect(result.code).toBe(1);
  expect(result.out).toContain('.factory/.git/index.lock');
  expect(await snapshot()).toEqual({ ...before, copies: await copies() });
  expect(await text('.git/index.lock')).toBe('another process\n');
});

class Stop extends Error {}

it.each(['first copy', 'second copy', 'index reset', 'first file'] as const)('completes the undo after a stop at %s', async (boundary) => {
  await dirtyPair();
  const original = await git('show', 'HEAD:board.json');
  const before = await snapshot();
  let count = 0;
  const target: Deps = { ...deps, fs: {
    ...deps.fs,
    writeTextExclusive: async (name, value, mode) => {
      const result = await deps.fs.writeTextExclusive(name, value, mode);
      if (inCopy(name) && (boundary === 'first copy' && ++count === 1 || boundary === 'second copy' && ++count === 2)) throw new Stop();
      return result;
    },
    writeTextAtomic: async (...args) => {
      const result = await deps.fs.writeTextAtomic(...args);
      if (boundary === 'first file' && args[0] === path(BOARD)) throw new Stop();
      return result;
    },
  }, run: async (command, args, options) => {
    const result = await deps.run(command, args, options);
    if (boundary === 'index reset' && args.includes('--index-info')) throw new Stop();
    return result;
  } };
  await expect(repair(true, target)).rejects.toBeInstanceOf(Stop);
  const cut = await snapshot();
  expect(cut.copies).toHaveLength(boundary === 'first copy' ? 1 : 2);
  if (boundary.endsWith('copy')) expect(cut).toEqual({ ...before, copies: cut.copies });
  else expect(await git('diff', '--cached', '--name-only')).toBe('');
  expect(await text(BOARD)).toBe(boundary === 'first file' ? original : BOARD_EDIT);
  expect(await text(`${PROFILE}/log.md`)).toBe(LOG_EDIT);
  expect(await repair(true)).toMatchObject({ code: 0 });
  expect(await text(BOARD)).toBe(original);
  expect(existsSync(path(`${PROFILE}/log.md`))).toBe(false);
  expect((await snapshot()).head).toBe(before.head);
  expect(await Promise.all(cut.copies.map((name) => text(`backups/${name}`)))).toContain(BOARD_EDIT);
});

it('reports a work tree mode difference that the text save does not change', async () => {
  await chmod(path(BOARD), 0o755);
  const result = await repair(true);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({ restored: [], left: [BOARD], copies: [expect.any(String)] });
  await chmod(path(BOARD), 0o644);
  expect(await repair(true)).toMatchObject({ code: 0 });
});

it('names repair when a board write finds the file from a stopped save', async () => {
  const previous = await text(BOARD);
  const head = await git('rev-parse', 'HEAD');
  const words = ['item', 'add', '--title', 'A task', '--home', box.node];
  const target = { ...deps, fs: { ...deps.fs, writeTextAtomic: async (...args: Parameters<Deps['fs']['writeTextAtomic']>) => {
    const done = await deps.fs.writeTextAtomic(...args);
    if (done.ok && args[0] === path(BOARD)) throw new Stop();
    return done;
  } } };
  await expect(call(words, target)).rejects.toBeInstanceOf(Stop);
  const before = await snapshot();
  expect(before.head).toBe(head);
  const result = await call(words);
  expect(result).toMatchObject({ code: 1, err: expect.stringContaining('factory state repair') });
  expect(await snapshot()).toEqual(before);
  await unlink(path(BOARD));
  expect(await repair(true)).toMatchObject({ code: 0 });
  expect(await text(BOARD)).toBe(previous);
});

const ask = async () => {
  const result = await call(['request', 'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Yes', '--option', 'b=No', '--home', box.node]);
  expect(result.code, result.err).toBe(0);
};
const ownerFile = () => join(box.env['HOME'] ?? '', '.local/state/factory/owner-decisions.json');
const decide = (target = deps, id = 'D-1') => call(['decide', id, 'a', '--home', box.node], {
  ...target, stdinIsTTY: true, stdoutIsTTY: true, stdoutIsTerminal: () => true, promptTerminal: () => ({ columns: 90 }),
  writeStdout: async () => ok(undefined), prompt: async () => ok('yes'),
});
const cutDecision = async (boundary: 'before waiting' | 'waiting' | 'log' | 'record' | 'profile log' | 'index', id = 'D-1') => {
  const target: Deps = { ...deps, fs: { ...deps.fs, writeTextAtomic: async (...args) => {
    const name = args[0];
    if (boundary === 'before waiting' && name === path(WAITING)) throw new Stop();
    const result = await deps.fs.writeTextAtomic(...args);
    if (boundary === 'waiting' && name === path(WAITING) || boundary === 'log' && name === path(LOG) ||
      boundary === 'record' && name.startsWith(`${path(`${PROFILE}/decisions`)}/`) ||
      boundary === 'profile log' && name === path(`${PROFILE}/log.md`)) throw new Stop();
    return result;
  } }, run: async (command, args, options) => {
    const result = await deps.run(command, args, options);
    if (boundary === 'index' && args.includes('--index-info') && options?.stateRepo?.indexFile === undefined) throw new Stop();
    return result;
  } };
  await expect(decide(target, id)).rejects.toBeInstanceOf(Stop);
};

const BROKEN_JSON = Buffer.from('{"unterminated":\r\n');

const answerFirst = async () => {
  await ask();
  const result = await decide();
  expect(result.code, result.err).toBe(0);
};

it.each([WAITING, LOG])('restores broken %s when the last commit holds the complete answer', async (name) => {
  await answerFirst();
  const original = await readFile(path(name));
  const head = await git('rev-parse', 'HEAD');
  const proof = await readFile(ownerFile());
  await put(name, BROKEN_JSON);

  const result = await repair(true);

  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ restored: [name], left: [] });
  expect(await readFile(path(name))).toEqual(original);
  const saved = await copies();
  expect(saved).toHaveLength(1);
  const copy = path(`backups/${saved[0]}`);
  expect(await readFile(copy)).toEqual(BROKEN_JSON);
  expect((await stat(copy)).mode & 0o777).toBe(0o600);
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await readFile(ownerFile())).toEqual(proof);
});

it('refuses broken waiting JSON when the last commit lacks an answered request', async () => {
  await answerFirst();
  const head = (await git('rev-parse', 'HEAD')).trim();
  await ask();
  await cutDecision('before waiting', 'D-2');
  await git('reset', '--mixed', head);
  await put(WAITING, BROKEN_JSON);
  const before = await snapshot();
  const proof = await readFile(ownerFile());

  const result = await repair(true);

  expect(result).toMatchObject({ code: 1, err: expect.stringContaining('cannot undo D-2: the last commit does not hold the request or complete owner answer') });
  expect(await snapshot()).toEqual(before);
  expect(await readFile(ownerFile())).toEqual(proof);
});

it.each(['waiting', 'log', 'record', 'profile log', 'index'] as const)('keeps the answer after a stopped decide at %s and permits a retry', async (boundary) => {
  await ask();
  const waiting = await text(WAITING);
  const head = await git('rev-parse', 'HEAD');
  await cutDecision(boundary);
  const proof = await readFile(ownerFile(), 'utf8');
  const result = await call(['state', 'repair', '--undo', '--home', box.node]);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('An owner answer stays saved. Run `decide` again with the same option.');
  expect(await text(WAITING)).toBe(waiting);
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await readFile(ownerFile(), 'utf8')).toBe(proof);
  expect(await decide()).toMatchObject({ code: 0, out: expect.stringContaining('Finished the board copy of the answer a for D-1') });
  expect(await readFile(ownerFile(), 'utf8')).toBe(proof);
});

it.each(['before waiting', 'waiting'] as const)('does not undo a request for a different answer hash after a stop at %s', async (boundary) => {
  await ask();
  const original = (await git('rev-parse', 'HEAD')).trim();
  await put(WAITING, (await text(WAITING)).replace('Which?', 'Which new option?'));
  await stage(WAITING);
  await commit();
  await cutDecision(boundary);
  await git('reset', '--mixed', original);
  const before = await snapshot();
  const proof = await readFile(ownerFile(), 'utf8');
  const result = await repair(true);
  expect(result).toMatchObject({ code: 1, err: expect.stringMatching(/owner answer.*D-1|D-1.*owner answer/) });
  expect(await snapshot()).toEqual(before);
  expect(await readFile(ownerFile(), 'utf8')).toBe(proof);
});

it('refuses a request change when there is no place for the owner store', async () => {
  await ask();
  await cutDecision('waiting');
  const before = await snapshot();
  const { HOME: _home, XDG_STATE_HOME: _state, ...env } = deps.env;
  const target = { ...deps, env };
  const result = await undoRepair(target, layoutOf(box.node), repairAnswerCheck(target, box.node, 'demo', undefined));
  expect(result).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringMatching(/owner.*store.*no place.*D-1/) } });
  expect(await snapshot()).toEqual(before);
});

it('names an owner record that had no request before repair and gives no advice to answer it', async () => {
  const noRequests = await text(WAITING);
  await ask();
  await cutDecision('before waiting');
  await put(WAITING, noRequests);
  await stage(WAITING);
  await commit();
  const proof = await readFile(ownerFile(), 'utf8');
  await put(BOARD, BOARD_EDIT);
  for (const args of [[], ['--undo']]) {
    const result = await call(['state', 'repair', '--home', box.node, ...args]);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('Saved owner answer with no request: D-1');
    expect(result.out).not.toContain('decide');
    expect(await readFile(ownerFile(), 'utf8')).toBe(proof);
  }
});

it('refuses a valid hosted tracker before it makes a copy', async () => {
  const config = join(box.node, 'factory.yaml');
  const original = await readFile(config, 'utf8');
  await writeFile(config, original.replace(/(tracker:\n +kind:) local/, '$1 github\n  items: acme/web\n  decisions: acme/web'));
  await put(BOARD, BOARD_EDIT);
  const before = await snapshot();
  const result = await repair(true);
  expect(result).toMatchObject({ code: 4, err: expect.stringContaining('github') });
  expect(await snapshot()).toEqual(before);
});

it('refuses more than 16 MiB of repair text without changing the files or the index', async () => {
  await mkdir(path(`${PROFILE}/decisions`), { recursive: true });
  const names = Array.from({ length: 17 }, (_, i) => `${PROFILE}/decisions/2026-02-01-d-${i + 1}.md`);
  const payload = Buffer.alloc(1_048_576, 65);
  for (const name of names) await put(name, payload);
  const before = await snapshot();
  const digests = await Promise.all(names.map(digest));
  expect(await repair(true)).toMatchObject({ code: 1, err: expect.stringContaining('16777216 bytes') });
  expect(await snapshot()).toEqual(before);
  expect(await Promise.all(names.map(digest))).toEqual(digests);
});
