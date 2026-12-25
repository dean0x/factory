import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { ok } from '../../src/core/result.js';
import { withFsWatch } from '../helpers/fake-deps.js';
import { boardNode, boardText, itemRecord } from '../helpers/board-node.js';
import { HOME } from '../helpers/guard-fixture.js';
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
  it.each([HOME, `${HOME}/docs`, '/h', '/', home, '/local/state', '/local/state/factory', '/local/state/factory/docs', `${home}/.claude`, `${home}/.claude/docs`])('refuses a protected location', async (path) => {
    const repo = await node(path);
    repo.deps.seedDir(path);
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], repo.deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('is in a protected place or contains one');
    expect(sink.errors.join('')).toContain('Run "factory doctor" to check the folder.');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it.each(['.private/plan.md', '../plan.md', 'FACTORY.LOCAL.YAML/plan.md', 'docs/factory.local.yaml'])('refuses a protected path part', async (path) => {
    const repo = await node(dir);
    repo.deps.seedDir(dir);
    const sink = captureSink();
    expect(await runCli([...link, `guides:${path}`], repo.deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('the doc folder path has a refused part');
    expect(sink.errors.join('')).toContain('Then run "factory item doc ID NAME:PATH".');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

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
    ['guides:plan.md', 4, 'folder guides is missing'],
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

  it.each(['root', 'below', 'parent'] as const)('refuses a linked %s', async (where) => {
    const repo = await node(dir);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    const fs = repo.deps.fs;
    const deps = { ...repo.deps, fs: { ...fs,
      lstatInfo: (path: string) => where === 'root' && path === dir ? Promise.resolve(ok({ kind: 'link' as const })) : fs.lstatInfo(path),
      realpath: (path: string) => where === 'parent' && path === dir ? Promise.resolve(ok(HOME)) : fs.realpath(path),
      lstat: (path: string) => where === 'below' && path === `${dir}/plan.md` ? Promise.resolve(ok('link' as const)) : fs.lstat(path),
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    const reason = { root: 'is not a plain folder', below: 'is a link', parent: 'is in a protected place or contains one' }[where];
    expect(sink.errors.join('')).toContain(reason);
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it.each([`${dir}/`, `${dir}/./.`])('checks the folder itself with a trailing slash or dot', async (path) => {
    const repo = await node(path);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    const fs = repo.deps.fs;
    const deps = { ...repo.deps, fs: { ...fs,
      lstatInfo: (name: string) => name === dir ? Promise.resolve(ok({ kind: 'link' as const })) : fs.lstatInfo(name),
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('is not a plain folder');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('checks a written path against the real settings folder in either letter case on macOS', async () => {
    const written = '/Settings/archive/guides';
    const repo = await node(written);
    repo.deps.seedDir(`${home}/.claude`);
    repo.deps.seedDir(written);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    const fs = repo.deps.fs;
    const aliases = new Map([[`${home}/.claude`, '/settings'], [written, dir]]);
    const deps = { ...repo.deps, platform: { ...repo.deps.platform, os: 'darwin' as const }, fs: { ...fs,
      realpath: async (path: string) => {
        const target = aliases.get(path);
        return target === undefined ? fs.realpath(path) : ok(target);
      },
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('is in a protected place or contains one');
    expect(sink.errors.join('')).toContain('Run "factory doctor" to check the folder.');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('stops if a link replaces the root during the file read', async () => {
    const repo = await node(dir);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    let replaced = false;
    const fs = repo.deps.fs;
    const deps = { ...repo.deps, fs: { ...fs,
      openChecked: async (...args: Parameters<typeof fs.openChecked>) => {
        const result = await fs.openChecked(...args);
        if (args[0] === `${dir}/plan.md`) replaced = true;
        return result;
      },
      lstatInfo: (path: string) => replaced && path === dir ? Promise.resolve(ok({ kind: 'link' as const })) : fs.lstatInfo(path),
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('is not a plain folder');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it.each(['lstatInfo', 'lstat', 'openChecked'] as const)('keeps machine paths out of a JSON doc error from %s', async (method) => {
    const repo = await node(dir);
    const file = `${dir}/plan.md`;
    repo.deps.seed(file, '# Plan');
    const fs = repo.deps.fs;
    const fault = failure(`access denied for ${file}`);
    const deps = { ...repo.deps, fs: { ...fs,
      lstatInfo: (path: string) => method === 'lstatInfo' && path === file ? Promise.resolve(fault) : fs.lstatInfo(path),
      lstat: (path: string) => method === 'lstat' && path === file ? Promise.resolve(fault) : fs.lstat(path),
      openChecked: (...args: Parameters<typeof fs.openChecked>) => method === 'openChecked' && args[0] === file ? Promise.resolve(fault) : fs.openChecked(...args),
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

  const pathWithParts = (parts: number): string => `${'d/'.repeat(parts - 1)}plan.md`;

  it('links a folder doc with 32 path parts', async () => {
    const path = pathWithParts(32);
    const repo = await node(dir);
    repo.deps.seed(`${dir}/${path}`, '# Plan');
    expect(await runCli([...link, `guides:${path}`, '--json'], repo.deps, captureSink())).toBe(0);
    expect(JSON.parse(repo.textOf('board.json') ?? '')).toMatchObject({ items: [{ docs: [`guides:${path}`] }] });
    expect(repo.commits).toHaveLength(1);
  });

  it.each([33, 34])('refuses a folder doc with %i path parts', async (parts) => {
    const path = pathWithParts(parts);
    const repo = await node(dir);
    repo.deps.seed(`${dir}/${path}`, '# Plan');
    const sink = captureSink();
    expect(await runCli([...link, `guides:${path}`, '--json'], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('the doc folder path has more than 32 parts');
    expect(`${sink.out.join('')}${sink.errors.join('')}`).not.toContain('/exports');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a factory doc with 33 path parts', async () => {
    const path = pathWithParts(33);
    const repo = await node(dir);
    repo.deps.seed(`${HOME}/${path}`, '# Plan');
    const sink = captureSink();
    expect(await runCli([...link, path, '--json'], repo.deps, sink)).toBe(2);
    expect(sink.errors.join('')).toContain('the doc path has more than 32 parts');
    expect(`${sink.out.join('')}${sink.errors.join('')}`).not.toContain(HOME);
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  const settings = '/settings/claude';

  it.each([settings, `${settings}/docs`, '/settings'])('refuses a doc folder that overlaps the moved settings folder: %s', async (path) => {
    const repo = await node(path);
    repo.deps.seed(`${settings}/settings.json`, '{}');
    repo.deps.seed(`${path}/plan.md`, '# Plan');
    const deps = { ...repo.deps, env: { ...repo.deps.env, CLAUDE_CONFIG_DIR: settings } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('folder guides is in a protected place or contains one');
    expect(sink.errors.join('')).toContain('Run "factory doctor" to check the folder.');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('links a doc outside the moved settings folder', async () => {
    const repo = await node(dir);
    repo.deps.seedDir(settings);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    const deps = { ...repo.deps, env: { ...repo.deps.env, CLAUDE_CONFIG_DIR: settings } };
    expect(await runCli([...link, 'guides:plan.md'], deps, captureSink())).toBe(0);
    expect(repo.textOf('board.json')).toContain('guides:plan.md');
    expect(repo.commits).toHaveLength(1);
  });

  it('refuses a doc folder when the settings path is relative', async () => {
    const repo = await node(dir);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    const deps = { ...repo.deps, env: { ...repo.deps.env, CLAUDE_CONFIG_DIR: 'settings/claude' } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('a protected place is unknown');
    expect(sink.errors.join('')).toContain('Run "factory doctor" to check the folder.');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a folder whose real path changes during the file read', async () => {
    const repo = await node(dir);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    repo.deps.seedDir('/exports/archive');
    let opened = false;
    const fs = repo.deps.fs;
    const deps = { ...repo.deps, fs: { ...fs,
      openChecked: async (...args: Parameters<typeof fs.openChecked>) => {
        const result = await fs.openChecked(...args);
        if (args[0] === `${dir}/plan.md`) opened = true;
        return result;
      },
      realpath: (path: string) => opened && path === dir ? Promise.resolve(ok('/exports/archive')) : fs.realpath(path),
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('folder guides changed');
    expect(sink.errors.join('')).toContain('Run "factory doctor" to check the folder.');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a doc folder if the settings folder cannot be resolved', async () => {
    const repo = await node(dir);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    repo.deps.seedDir(`${home}/.claude`);
    const fs = repo.deps.fs;
    const deps = { ...repo.deps, fs: { ...fs,
      realpath: (path: string) => path === `${home}/.claude` ? Promise.resolve(failure('cannot resolve the settings folder')) : fs.realpath(path),
    } };
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('folder guides cannot be checked');
    expect(sink.errors.join('')).toContain('Run "factory doctor" to check the folder.');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('checks the whole doc file for a token', async () => {
    const repo = await node(dir);
    const token = 'a1b2c3d4e5'.repeat(4);
    repo.deps.seed(`${dir}/plan.md`, `# Plan\n${token}`);
    const sink = captureSink();
    expect(await runCli([...link, 'guides:plan.md'], repo.deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('Remove the token from the doc file');
    expect(sink.errors.join('')).not.toContain(token);
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('refuses a doc folder if the user home is unknown', async () => {
    const repo = await node(dir);
    repo.deps.seed(`${dir}/plan.md`, '# Plan');
    const sink = captureSink();
    const deps = { ...repo.deps, env: { ...repo.deps.env, HOME: '' } };
    expect(await runCli([...link, 'guides:plan.md'], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toContain('a protected place is unknown');
    expect(repo.textOf('board.json')).toBe(board);
    expect(repo.commits).toEqual([]);
  });

  it('lists short text even when a folder is missing or refused', async () => {
    const stored = boardText([itemRecord('B-1', { docs: ['guides:plan.md', 'remote:guide.md'] })]);
    for (const path of [dir, HOME]) {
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
