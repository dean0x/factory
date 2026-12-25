import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { maxFileBytes } from '../../src/names.js';
import { readAssignment } from '../../src/workers/assignment.js';
import { createFakeDeps, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';

const HOME = '/w/node';
const TREE = '/w/tree';
const AGAIN = 'worker new alpha --project web --assignment FILE';
const TEXT = '# Task\n\nFix the build.\n';

interface Setup {
  /** The working folder of the caller. Default: `TREE`. */
  readonly cwd?: string;
  /** Files by path. `TREE` and the factory folder exist, so their folders exist. */
  readonly files?: Readonly<Record<string, string>>;
  /** Links: a path under a key resolves to the same path under the value. */
  readonly links?: Readonly<Record<string, string>>;
}

interface Made {
  readonly deps: FakeDeps;
}

const make = (setup: Setup = {}): Made => {
  const deps = createFakeDeps({ cwd: setup.cwd ?? TREE, links: setup.links ?? {} });
  deps.seedDir(HOME);
  deps.seedDir(TREE);
  for (const [path, text] of Object.entries(setup.files ?? {})) deps.seed(path, text);
  return { deps };
};

const read = (deps: Deps, path: string): Promise<CliResult<string>> => readAssignment(deps, { home: HOME, path, again: AGAIN });

const errorOf = (result: CliResult<string>): CliError => {
  if (result.ok) throw new Error('expected a refusal, but the check passed');
  return result.error;
};

const codeOf = (result: CliResult<string>): number => exitCodeOf[errorOf(result).kind];

const valueOf = (result: CliResult<string>): string => {
  if (!result.ok) throw new Error(`the check failed: ${result.error.message}`);
  return result.value;
};

/** The deps with a FIFO at one path. */
const withFifo = (deps: FakeDeps, path: string): Deps => ({
  ...deps,
  fs: {
    ...deps.fs,
    statInfo: async (asked) => {
      const found = await deps.fs.statInfo(asked);
      return asked === path && found.ok && found.value !== null ? ok({ ...found.value, kind: 'other' }) : found;
    },
  },
});

describe('a source that is not a plain text file (exit 2) changes nothing', () => {
  const refusedWith2 = async (made: { readonly deps: Deps }, path: string): Promise<CliError> => {
    const error = errorOf(await read(made.deps, path));
    expect(exitCodeOf[error.kind]).toBe(2);
    return error;
  };

  it('refuses a FIFO before it opens the file', async () => {
    const made = make({ files: { [`${TREE}/task.md`]: TEXT } });
    const opened: string[] = [];
    const watched = withFsWatch(withFifo(made.deps, `${TREE}/task.md`), (method, path) => {
      if (method === 'readTextLimited' || method === 'readText') opened.push(path);
    });
    await refusedWith2({ deps: watched }, `${TREE}/task.md`);
    expect(opened).toEqual([]);
  });

  it('refuses a file of more than 1 MiB, and takes one of exactly 1 MiB', async () => {
    const big = make({ files: { [`${TREE}/big.md`]: 'a'.repeat(maxFileBytes + 1) } });
    await refusedWith2(big, `${TREE}/big.md`);
    const edge = make({ files: { [`${TREE}/edge.md`]: 'a'.repeat(maxFileBytes) } });
    expect(valueOf(await read(edge.deps, `${TREE}/edge.md`))).toHaveLength(maxFileBytes);
  });

  it('refuses a file with a NUL byte, and does not repeat its text', async () => {
    const made = make({ files: { [`${TREE}/task.md`]: 'secret\0text' } });
    const error = await refusedWith2(made, `${TREE}/task.md`);
    expect(error.message).not.toContain('secret');
  });

  it('refuses a file that is not valid UTF-8 (the decoder marks a bad byte with U+FFFD)', async () => {
    const made = make({ files: { [`${TREE}/task.md`]: 'secret � text' } });
    const error = await refusedWith2(made, `${TREE}/task.md`);
    expect(error.message).not.toContain('secret');
  });

  it('refuses a folder where a file must be', async () => {
    const made = make({});
    made.deps.seedDir(`${TREE}/docs`);
    await refusedWith2(made, `${TREE}/docs`);
  });

  it('refuses a file that does not exist', async () => {
    await refusedWith2(make({}), `${TREE}/missing.md`);
  });

  it('refuses a link whose target does not exist', async () => {
    const error = await refusedWith2(make({ links: { [`${TREE}/task.md`]: '/w/gone.md' } }), `${TREE}/task.md`);
    expect(error.message).toContain('does not exist');
  });

  it('refuses an empty path', async () => {
    await refusedWith2(make({}), '');
  });
});

describe('a good source gives its text', () => {
  it('reads a file of the work tree, by an absolute path and by a path from the working folder', async () => {
    const made = make({ files: { [`${TREE}/docs/task.md`]: TEXT } });
    expect(valueOf(await read(made.deps, `${TREE}/docs/task.md`))).toBe(TEXT);
    expect(valueOf(await read(made.deps, 'docs/task.md'))).toBe(TEXT);
  });

  it('reads a file of the work tree from a folder below its top', async () => {
    const made = make({ files: { [`${TREE}/docs/task.md`]: TEXT, [`${TREE}/src/a.ts`]: '' }, cwd: `${TREE}/src` });
    made.deps.seedDir(`${TREE}/src`);
    expect(valueOf(await read(made.deps, '../docs/task.md'))).toBe(TEXT);
  });

  it('reads a file of the orders folder of the factory folder', async () => {
    const made = make({ files: { [`${HOME}/.factory/orders/task.md`]: TEXT } });
    expect(valueOf(await read(made.deps, `${HOME}/.factory/orders/task.md`))).toBe(TEXT);
  });

  it('reads a path that starts with the orders folder from the factory folder, also from a folder below it', async () => {
    const made = make({ files: { [`${HOME}/.factory/orders/task.md`]: TEXT }, cwd: `${HOME}/coordinator` });
    made.deps.seedDir(`${HOME}/coordinator`);
    expect(valueOf(await read(made.deps, '.factory/orders/task.md'))).toBe(TEXT);
    expect(valueOf(await read(made.deps, './.factory/orders/task.md'))).toBe(TEXT);
  });

  it('reads a path that starts with the orders folder from the factory folder when the working folder is a work tree', async () => {
    const made = make({ files: { [`${HOME}/.factory/orders/task.md`]: TEXT } });
    expect(valueOf(await read(made.deps, '.factory/orders/task.md'))).toBe(TEXT);
  });

  it('a path that only looks like the orders folder after a climb resolves from the working folder', async () => {
    const made = make({ files: { [`${HOME}/.factory/orders/task.md`]: TEXT }, cwd: `${HOME}/coordinator` });
    made.deps.seedDir(`${HOME}/coordinator`);
    for (const path of ['x/../.factory/orders/task.md', '.factory/orders/../orders/task.md']) {
      const result = await read(made.deps, path);
      expect(codeOf(result)).toBe(2);
      expect(errorOf(result).message).toContain(`${HOME}/coordinator/.factory/orders/task.md`);
    }
  });

  it('reads a file below a folder of the orders folder', async () => {
    const made = make({ files: { [`${HOME}/.factory/orders/web/task.md`]: TEXT } });
    expect(valueOf(await read(made.deps, `${HOME}/.factory/orders/web/task.md`))).toBe(TEXT);
  });

  it.each([
    ['outside the factory folder and outside the work tree', '/w/other/task.md'],
    ['with a name that starts with a dot', `${TREE}/.env`],
    ['below a folder that starts with a dot', `${TREE}/src/.cache/task.md`],
    ['in the state folder of the factory folder', `${HOME}/.factory/backups/a.md`],
    ['in the orders folder of another folder', `${TREE}/.factory/orders/task.md`],
    ['that is the local config of the factory folder', `${HOME}/factory.local.yaml`],
  ])('reads a file %s', async (_name, path) => {
    const made = make({ files: { [path]: TEXT } });
    expect(valueOf(await read(made.deps, path))).toBe(TEXT);
  });

  it.each([
    ['the file is a link', `${TREE}/task.md`, '/w/elsewhere/real.md'],
    ['a folder above the file is a link', `${TREE}/dir`, '/w/elsewhere'],
  ])('reads a file when %s', async (_name, from, to) => {
    const path = from.endsWith('.md') ? from : `${from}/task.md`;
    const made = make({ files: { [path]: TEXT }, links: { [from]: to } });
    expect(valueOf(await read(made.deps, path))).toBe(TEXT);
  });

  it('reads the file once and no other file', async () => {
    const made = make({ files: { [`${TREE}/task.md`]: TEXT } });
    const reads: string[] = [];
    const watched = withFsWatch(made.deps, (method, path) => {
      if (method === 'readTextLimited' || method === 'readText') reads.push(path);
    });
    expect(valueOf(await read(watched, `${TREE}/task.md`))).toBe(TEXT);
    expect(reads).toEqual([`${TREE}/task.md`]);
  });

});

describe('a fault of the file system is exit 1', () => {
  it.each(['lstat', 'statInfo', 'readTextLimited'] as const)('gives the fault when %s fails', async (method) => {
    const { deps } = make({ files: { [`${TREE}/task.md`]: TEXT } });
    const failing: Deps = { ...deps, fs: { ...deps.fs, [method]: async () => failure('EIO: input/output error') } };
    const error = errorOf(await read(failing, `${TREE}/task.md`));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('EIO');
  });
});

describe('the user settings folder of Claude Code', () => {
  it.each(['/config', '/alias'])('reads no task from the configured folder %s', async (folder) => {
    const deps = createFakeDeps({ env: { HOME: '/user', CLAUDE_CONFIG_DIR: folder }, links: { '/alias': '/config' } });
    deps.seedDir('/alias');
    deps.seed('/config/task.md', TEXT);
    const opened: string[] = [];
    const watched = withFsWatch(deps, (method, path) => void (method.startsWith('read') && opened.push(path)));
    const error = errorOf(await read(watched, '/config/task.md'));
    expect(error.message).toContain('settings folder of Claude Code');
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(opened).toEqual([]);
  });

  it('reads no task when the configured folder is a relative path', async () => {
    const deps = createFakeDeps({ env: { HOME: '/user', CLAUDE_CONFIG_DIR: 'config' } });
    deps.seed('/config/task.md', TEXT);
    const error = errorOf(await read(deps, '/config/task.md'));
    expect(error.message).toContain('settings folder of Claude Code');
    expect(exitCodeOf[error.kind]).toBe(4);
  });

  it.each([
    ['the path names it', '/user/.claude/task.md'],
    ['a link leads there', `${TREE}/link/task.md`],
  ])('gives exit 4 and reads no file when %s', async (_case, path) => {
    const deps = createFakeDeps({ cwd: TREE, env: { HOME: '/user' }, links: { [`${TREE}/link`]: '/user/.claude' } });
    deps.seedDir(HOME);
    deps.seed('/user/.claude/task.md', TEXT);
    deps.seed(`${TREE}/link/task.md`, TEXT);
    const opened: string[] = [];
    const watched = withFsWatch(deps, (method, asked) => void (method.startsWith('read') && opened.push(asked)));
    expect(codeOf(await read(watched, path))).toBe(4);
    expect(opened).toEqual([]);
  });
});
