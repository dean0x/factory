import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliError } from '../../src/cli/errors.js';
import { undoClones } from '../../src/commands/init-clone.js';
import type { Deps } from '../../src/core/deps.js';
import { gitClone } from '../../src/core/git.js';
import { createNodeDeps } from '../../src/core/node-deps.js';

const cause: CliError = { kind: 'failure', message: 'The next clone failed.' };
let root: string;
let source: string;
let target: string;
let deps: Deps;

const git = async (dir: string, ...args: string[]): Promise<string> => {
  const result = await deps.run('git', ['-C', dir, ...args], { stateRepo: {}, timeoutMs: 5_000 });
  if (!result.ok) throw new Error(result.error.message);
  if (result.value.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.value.stderr}`);
  return result.value.stdout;
};

const newTaggedCommit = async (dir: string): Promise<void> => {
  await git(dir, 'switch', '--quiet', '--detach');
  await git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'tagged work');
  await git(dir, 'tag', '-a', 'tagged-work', '-m', 'tagged work');
  await git(dir, 'switch', '--quiet', 'main');
};

const clone = async (): Promise<void> => {
  expect((await gitClone(deps, source, target)).ok).toBe(true);
};

const undo = () => undoClones(deps, [{ from: source, target, folderWasThere: false }], [], cause);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'init-clone-undo-'));
  source = join(root, 'source');
  target = join(root, 'clone');
  vi.stubEnv('HOME', root);
  vi.stubEnv('XDG_CONFIG_HOME', join(root, '.config'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, '.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  deps = { ...createNodeDeps(), cwd: root };
  await writeFile(join(root, '.gitconfig'), '[user]\nname = Test Owner\nemail = test.owner@example.com\n');
  await mkdir(source);
  await git(source, 'init', '--quiet', '-b', 'main');
  await git(source, 'commit', '--quiet', '--allow-empty', '-m', 'first');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('undo of a clone with real git', () => {
  it('removes an unchanged clone', async () => {
    await clone();

    expect(await undo()).toMatchObject({ error: { message: expect.stringContaining(`Removed the clone that this run made: ${target}.`) } });
    expect(await deps.fs.stat(target)).toEqual({ ok: true, value: null });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a new file', () => writeFile(join(target, 'notes.md'), 'my work\n')],
    ['a commit', () => git(target, 'commit', '--quiet', '--allow-empty', '-m', 'my work')],
    ['a stash entry', async () => {
      await writeFile(join(target, 'notes.md'), 'my work\n');
      await git(target, 'stash', 'push', '--quiet', '--include-untracked');
    }],
  ])('keeps and names a clone with %s', async (_, change) => {
    await clone();
    await change();

    expect(await undo()).toMatchObject({ error: { message: expect.stringContaining(`These clones could not be removed: ${target} (`) } });
    expect(await deps.fs.stat(target)).toEqual({ ok: true, value: 'dir' });
  });

  it('keeps and names a clone with a commit that only a new local tag holds', async () => {
    await clone();
    await newTaggedCommit(target);

    expect(await undo()).toMatchObject({ error: { message: expect.stringContaining(`These clones could not be removed: ${target} (`) } });
    expect(await git(target, 'show', '-s', '--format=%s', 'tagged-work^{commit}')).toBe('tagged work\n');
  });

  it('keeps an unchanged clone if a tag from its source holds a commit that no remote branch holds', async () => {
    await newTaggedCommit(source);
    await clone();

    expect(await undo()).toMatchObject({
      error: { message: expect.stringContaining(`${target} (cannot tell if its tags came from the clone)`) },
    });
    expect(await git(target, 'show', '-s', '--format=%s', 'tagged-work^{commit}')).toBe('tagged work\n');
  });
});
