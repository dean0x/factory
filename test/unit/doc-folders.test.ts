import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { withFsWatch } from '../helpers/fake-deps.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { HOME } from '../helpers/state-repo.js';
import { sampleConfigWithBoard } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const board = boardText([itemRecord('B-1')]);
const dir = '/exports/guides';
const home = '/person';

const node = async (path: string, stored = board) => {
  const config = sampleConfigWithBoard();
  return boardNode({ board: stored, env: { PATH: '/bin', HOME: home, XDG_STATE_HOME: '/local/state' }, config: {
    ...config, core: { ...config.core, doc_folders: { guides: path } },
  } });
};

const link = ['item', '--home', HOME, 'doc', 'B-1'];

describe('external doc folders', () => {
  it('stores only the short text and prints the real file path', async () => {
    const path = `${home}/guides`;
    const repo = await node(path);
    repo.deps.seed(`${path}/plan.md`, '# Plan');
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], repo.deps, sink)).toBe(0);
    expect(sink.out.join('')).toContain(`${path}/plan.md`);
    expect(repo.textOf('board.json')).toContain('guides:plan.md');
    expect(repo.textOf('board.json')).not.toContain(path);
    expect(repo.commits).toHaveLength(1);
  });

  it.each([
    ['remote:plan.md', 2, 'folder remote is not set here'],
    ['guides:plan.md', 2, 'folder guides is missing'],
  ] as const)('distinguishes an unset name and a missing folder', async (text, exit, reason) => {
    const repo = await node(dir);
    const sink = captureSink();
    expect(await runCli([...link, text], repo.deps, sink)).toBe(exit);
    expect(sink.errors.join('')).toContain(reason);
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it.each(['remote', 'guides'])('refuses a new link with the same text as a factory file', async (name) => {
    const text = `${name}:plan.md`;
    const stored = boardText([itemRecord('B-1', { docs: [text] })]);
    const repo = await node(dir, stored);
    repo.deps.seed(`${HOME}/${text}`, '# Factory plan');
    repo.deps.seed(`${dir}/plan.md`, '# Folder plan');
    const sink = captureSink();
    expect(await runCli([...link, text], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain(name === 'guides' ? 'the doc entry is not clear' : 'the factory file name has the form of a doc folder link');
    expect(sink.errors.join('')).toContain('Rename the factory file. Then run "factory item doc ID PATH" with the new path.');
    expect(repo.textOf('board.json')).toBe(stored);
    expect(repo.commits).toEqual([]);
  });

  it('keeps machine paths out of a JSON doc error', async () => {
    const repo = await node(dir);
    const file = `${dir}/plan.md`;
    repo.deps.seed(file, '# Plan');
    const fs = repo.deps.fs;
    const fault = failure(`access denied for ${file}`);
    const deps = { ...repo.deps, fs: { ...fs,
      statInfo: (path: string) => path === file ? Promise.resolve(fault) : fs.statInfo(path),
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md', '--json'], deps, sink)).toBe(1);
    const errors = sink.errors.join('');
    expect(errors).toContain('cannot read "plan.md"');
    expect(errors).toContain('Make sure that you can read the file. Then run "factory item doc" again.');
    expect(`${sink.out.join('')}${errors}`).not.toContain('/exports');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it.each(['.notes/plan.md', '../plan.md', 'a/'.repeat(40) + 'plan.md'])('links the file %s of a folder below the home of the user', async (path) => {
    const root = `${home}/docs/guides`;
    const repo = await node(root);
    repo.deps.seedDir(root);
    repo.deps.seed(join(root, path), '# Plan');
    expect(await runCli([...link, `guides:${path}`], repo.deps, captureSink())).toBe(0);
    expect(JSON.parse(repo.textOf('board.json') ?? '')).toMatchObject({ items: [{ docs: [`guides:${path}`] }] });
  });

  it('lists short text even when a folder is missing', async () => {
    const stored = boardText([itemRecord('B-1', { docs: ['guides:plan.md', 'remote:guide.md'] })]);
    for (const path of [dir, '/exports']) {
      const repo = await node(path, stored);
      const opened: string[] = [];
      const deps = withFsWatch(repo.deps, (method, name) => {
        if (method === 'openChecked' && name.endsWith('.md')) opened.push(name);
      });
      const sink = captureSink();
      expect(await runCli(['item', '--home', HOME, 'list', '--json'], deps, sink)).toBe(0);
      expect(JSON.parse(sink.out.join(''))).toMatchObject({ items: [{ docs: ['guides:plan.md', 'remote:guide.md'] }] });
      expect(repo.textOf('board.json')).toBe(stored);
      expect(repo.commits).toEqual([]);
      expect(await runCli(['item', '--home', HOME, 'update', 'B-1', '--title', 'New title'], deps, captureSink())).toBe(0);
      expect(repo.textOf('board.json')).toContain('remote:guide.md');
      expect(opened).toEqual([]);
    }
  });
});
