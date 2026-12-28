import { describe, expect, it } from 'vitest';
import { failure, type CliResult } from '../../src/cli/errors.js';
import type { RunOutput } from '../../src/core/deps.js';
import { isMissingHome, locateHome, locateHomeFolder, locateTreeRoot } from '../../src/core/home.js';
import { commands } from '../../src/names.js';
import { createFakeDeps, exited, registerRoot, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler, type GitFixture, type GitLog } from '../helpers/git-fake.js';

const HOME = '/w/node';
const INDEX = '/state/factory/homes.json';

/** A folder with a config file. It is a registered root when `registered` is true. */
const nodeAt = (cwd: string, env: Record<string, string | undefined> = {}, registered = true): FakeDeps => {
  const deps = createFakeDeps({ cwd, env: { XDG_STATE_HOME: '/state', ...env } });
  deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
  deps.seedDir(cwd);
  if (registered) registerRoot(deps, HOME, 'demo');
  return deps;
};

const located = async (deps: FakeDeps, homeFlag?: string) => {
  const result = await locateHome(deps, homeFlag, commands.node);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const stopped = async (deps: FakeDeps, homeFlag?: string) => {
  const result = await locateHome(deps, homeFlag, commands.node);
  if (result.ok) throw new Error(`expected a stop, got ${result.value}`);
  return result.error;
};

describe('home: the order', () => {
  it('takes the home flag first, also when the environment and the current folder name a home', async () => {
    const deps = nodeAt(HOME, { FACTORY_HOME: '/other' });
    expect(await located(deps, '/flag')).toBe('/flag');
  });

  it('takes FACTORY_HOME second, when no factory folder is above the current folder', async () => {
    const deps = nodeAt('/w/plain', { FACTORY_HOME: '/elsewhere' });
    expect(await located(deps)).toBe('/elsewhere');
  });

  it('takes FACTORY_HOME when the current folder is inside that factory folder', async () => {
    const deps = nodeAt(`${HOME}/work-copies/alpha`, { FACTORY_HOME: HOME });
    expect(await located(deps)).toBe(HOME);
  });

  it('stops with exit 1 when the current folder is inside another factory folder, and names both folders and the remedy', async () => {
    const deps = nodeAt(`${HOME}/deep`, { FACTORY_HOME: '/w/parent' });
    deps.seed('/w/parent/factory.yaml', 'schema: 2\n');
    const error = await stopped(deps);
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('FACTORY_HOME');
    expect(error.message).toContain('/w/parent');
    expect(error.message).toContain(HOME);
    expect(error.hint).toContain(`--home ${HOME}`);
  });

  it('takes FACTORY_HOME in a project clone that holds a factory.yaml of its own, which the factory list does not list', async () => {
    const deps = nodeAt(`${HOME}/web/src`, { FACTORY_HOME: HOME });
    deps.seed(`${HOME}/web/factory.yaml`, 'schema: 2\n');
    expect(await located(deps)).toBe(HOME);
  });

  it('stops in the deepest listed factory folder: a child folder inside the folder of FACTORY_HOME', async () => {
    const deps = nodeAt(`${HOME}/child/deep`, { FACTORY_HOME: HOME });
    deps.seed(`${HOME}/child/factory.yaml`, 'schema: 2\n');
    registerRoot(deps, `${HOME}/child`, 'child');
    const error = await stopped(deps);
    expect(error.kind).toBe('failure');
    expect(error.hint).toContain(`--home ${HOME}/child`);
  });

  it('takes the home flag with no stop when FACTORY_HOME and the current folder name different factory folders', async () => {
    const deps = nodeAt(`${HOME}/deep`, { FACTORY_HOME: '/w/parent' });
    expect(await located(deps, HOME)).toBe(HOME);
  });

  it('compares real paths: a FACTORY_HOME through a link to the factory folder of the current folder passes', async () => {
    const deps = createFakeDeps({ cwd: `${HOME}/deep`, env: { XDG_STATE_HOME: '/state', FACTORY_HOME: '/link/node' }, links: { '/link/node': HOME } });
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    deps.seedDir(`${HOME}/deep`);
    registerRoot(deps, '/link/node', 'demo');
    expect(await located(deps)).toBe('/link/node');
  });

  it('resolves a relative FACTORY_HOME against the current folder', async () => {
    const deps = nodeAt('/w', { FACTORY_HOME: 'node' });
    expect(await located(deps)).toBe(HOME);
  });

  it('takes a FACTORY_HOME that is the current folder', async () => {
    const deps = nodeAt(HOME, { FACTORY_HOME: HOME });
    expect(await located(deps)).toBe(HOME);
  });

  it('ignores an empty FACTORY_HOME and walks up from the current folder', async () => {
    const deps = nodeAt(`${HOME}/deep`, { FACTORY_HOME: '' });
    expect(await located(deps)).toBe(HOME);
  });

  it('finds the home in the current folder when the environment names none', async () => {
    expect(await located(nodeAt(HOME))).toBe(HOME);
  });

  it('fails with a hint when no source names a home', async () => {
    const result = await locateHome(createFakeDeps({ cwd: '/empty' }), undefined, commands.node);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('usage');
      expect(result.error.message).toContain('no factory.yaml found');
      expect(result.error.hint).toContain('--home DIR');
    }
  });

  it('does not walk more than 64 levels', async () => {
    const deep = `${HOME}${'/d'.repeat(70)}`;
    const result = await locateHome(nodeAt(deep), undefined, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
  });
});

describe('home: the index', () => {
  const INDEX_HOME = '/w/web-factory';
  const indexed = (cwd: string, env: Record<string, string | undefined> = {}): FakeDeps => {
    const deps = createFakeDeps({ cwd, env: { XDG_STATE_HOME: '/state', ...env } });
    deps.seed(`${INDEX_HOME}/factory.yaml`, 'schema: 2\n');
    registerRoot(deps, INDEX_HOME, 'demo', ['/w/web']);
    deps.seedDir(cwd);
    return deps;
  };

  it('takes the home from the index when no flag, variable or config file names one', async () => {
    expect(await located(indexed('/w/web/src'))).toBe(INDEX_HOME);
  });

  it('asks the index last: the flag, the variable and a config file above the folder come first', async () => {
    expect(await located(indexed('/w/web'), '/flag')).toBe('/flag');
    expect(await located(indexed('/w/web', { FACTORY_HOME: '/elsewhere' }))).toBe('/elsewhere');
  });

  it('fails with exit 2 and the hint when the index has no entry for the folder', async () => {
    const result = await locateHome(indexed('/w/other'), undefined, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    if (result.ok) return;
    expect(result.error.hint).toContain('Run "factory init" here, or use --home DIR');
  });

  it('fails with exit 2 when the index cannot be read, and names the file', async () => {
    const deps = indexed('/w/web');
    deps.seed(INDEX, 'broken');
    const result = await locateHome(deps, undefined, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    if (!result.ok) expect(result.error.message).toContain(INDEX);
  });

});

describe('home: a git work tree of a listed project', () => {
  const FACTORY = '/w/web-factory';
  const PROJECT = '/w/web';
  /** A separate git work tree of the project, outside the factory folder. */
  const TREE = '/elsewhere/web-fix';

  /** A factory folder that lists the project, and a current folder that is a linked work tree with the given git folder. */
  const treeDeps = (
    commonDir: string | null = `${PROJECT}/.git`,
    cwd = TREE,
    env: Record<string, string | undefined> = {},
  ): { readonly deps: FakeDeps; readonly git: GitLog } => {
    const fixture: GitFixture = { repos: commonDir === null ? {} : { [cwd]: { commonDir } } };
    const { handler, log } = gitHandler(fixture);
    const deps = createFakeDeps({ cwd, env: { XDG_STATE_HOME: '/state', ...env }, run: handler });
    deps.seed(`${FACTORY}/factory.yaml`, 'schema: 2\n');
    deps.seedDir(cwd);
    deps.seedDir(`${PROJECT}/.git`);
    registerRoot(deps, FACTORY, 'demo', [PROJECT]);
    return { deps, git: log };
  };

  it('finds the home through the common git folder of the work tree, with one git call', async () => {
    const { deps, git } = treeDeps();
    expect(await located(deps)).toBe(FACTORY);
    expect(git.commands()).toEqual(['rev-parse --git-common-dir']);
  });

  it('asks git only when no other source finds a home: a current folder in the project needs no git call', async () => {
    const { deps, git } = treeDeps(undefined, `${PROJECT}/src`);
    expect(await located(deps)).toBe(FACTORY);
    expect(git.commands()).toEqual([]);
  });

  it('keeps the home flag and FACTORY_HOME before the work tree', async () => {
    expect(await located(treeDeps().deps, '/flag')).toBe('/flag');
    expect(await located(treeDeps(undefined, TREE, { FACTORY_HOME: '/elsewhere-home' }).deps)).toBe('/elsewhere-home');
  });

  it('fails with exit 2 and the hint for a work tree of no listed project', async () => {
    const { deps } = treeDeps('/w/other/.git');
    const error = await stopped(deps);
    expect(error.kind).toBe('usage');
    expect(error.message).toContain('no factory.yaml found');
    expect(error.message).toContain('git repo');
    expect(error.hint).toContain('Run "factory init" here, or use --home DIR');
  });

  it('fails with exit 2 for a folder that is in no git work tree', async () => {
    const { deps } = treeDeps(null);
    expect(await stopped(deps)).toMatchObject({ kind: 'usage' });
  });

  it.each([`${PROJECT}.git`, `${PROJECT}/.git/worktrees/x`, `${PROJECT}/src/.git`, '/w/.git'])(
    'does not count the common git folder %s: it is not the .git folder of a listed project',
    async (commonDir) => {
      expect(await stopped(treeDeps(commonDir).deps)).toMatchObject({ kind: 'usage' });
    },
  );

  it('ignores a factory folder that holds no config file any more', async () => {
    const { deps } = treeDeps();
    deps.files.delete(`${FACTORY}/factory.yaml`);
    expect(await stopped(deps)).toMatchObject({ kind: 'usage' });
  });

  it('fails with exit 2 and names both folders when two factory folders list the project', async () => {
    const { deps } = treeDeps();
    deps.seed('/w/second/factory.yaml', 'schema: 2\n');
    registerRoot(deps, '/w/second', 'second', [PROJECT]);
    const error = await stopped(deps);
    expect(error.kind).toBe('usage');
    expect(error.message).toContain(FACTORY);
    expect(error.message).toContain('/w/second');
    expect(error.hint).toContain('--home DIR');
  });
});

describe('home: the folder that init cloned a project from', () => {
  const FACTORY = '/w/web-factory';
  const CLONE = `${FACTORY}/web`;
  /** The project folder of the person, beside the factory folder. */
  const FOLDER = '/w/web';
  const URL = 'https://github.com/acme/web.git';

  const cloneDeps = (
    origins: { readonly folder?: string; readonly clone?: string } = { folder: URL, clone: URL },
    repos: GitFixture['repos'] = {},
    cwd = FOLDER,
  ): { readonly deps: FakeDeps; readonly git: GitLog } => {
    const { handler, log } = gitHandler({
      repos: {
        [FOLDER]: origins.folder === undefined ? {} : { origin: origins.folder },
        [CLONE]: origins.clone === undefined ? {} : { origin: origins.clone },
        ...repos,
      },
    });
    const deps = createFakeDeps({ cwd, env: { XDG_STATE_HOME: '/state' }, run: handler });
    deps.seed(`${FACTORY}/factory.yaml`, 'schema: 2\n');
    for (const folder of [cwd, `${FOLDER}/.git`, `${CLONE}/.git`]) deps.seedDir(folder);
    registerRoot(deps, FACTORY, 'demo', [CLONE]);
    return { deps, git: log };
  };

  it('finds the one factory with a clone of the same origin, and names it in one line', async () => {
    const { deps } = cloneDeps();
    expect(await located(deps)).toBe(FACTORY);
    expect(await located(deps)).toBe(FACTORY);
    expect(deps.warned).toEqual([`This folder is a project of the factory folder ${FACTORY}. The command uses that factory.`]);
  });

  it('finds it from a clone of the folder itself, when the project has no origin', async () => {
    expect(await located(cloneDeps({ clone: FOLDER }).deps)).toBe(FACTORY);
  });

  it('does not compare the user part of the origin, and never shows it', async () => {
    const { deps } = cloneDeps({ folder: 'https://me:secret@github.com/acme/web.git', clone: URL });
    expect(await located(deps)).toBe(FACTORY);
    expect(deps.warned.join('\n')).not.toContain('secret');
  });

  it('finds it from a separate work tree of the folder', async () => {
    const tree = '/elsewhere/web-fix';
    expect(await located(cloneDeps(undefined, { [tree]: { commonDir: `${FOLDER}/.git` } }, tree).deps)).toBe(FACTORY);
  });

  it.each([
    ['another origin', { folder: 'https://github.com/acme/api.git', clone: URL }],
    ['no origin on both sides', {}],
    ['no origin in the folder', { clone: URL }],
    ['a clone of another folder', { clone: '/w/api' }],
  ])('stops for %s, and names the factory folder of the list', async (_name, origins) => {
    const { deps } = cloneDeps(origins);
    const error = await stopped(deps);
    expect(error.kind).toBe('usage');
    expect(error.hint).toContain('Run "factory init" here, or use --home DIR');
    expect(error.hint).toContain(`Your factory folders: ${FACTORY}.`);
    expect(deps.warned).toEqual([]);
  });

  it('stops with exit 2 and names both folders when two factories have a clone of it', async () => {
    const second = '/w/second/web';
    const { deps } = cloneDeps(undefined, { [second]: { origin: URL } });
    deps.seed('/w/second/factory.yaml', 'schema: 2\n');
    deps.seedDir(`${second}/.git`);
    registerRoot(deps, '/w/second', 'second', [second]);
    const error = await stopped(deps);
    expect(error.kind).toBe('usage');
    expect(error.message).toContain(FACTORY);
    expect(error.message).toContain('/w/second');
    expect(error.hint).toContain('--home DIR');
    expect(deps.warned).toEqual([]);
  });

  it('reads a relative origin from the folder of its own repo', async () => {
    const same = cloneDeps({ folder: '../up.git', clone: '../../up.git' });
    expect(await located(same.deps)).toBe(FACTORY);
    const other = cloneDeps({ folder: '../up.git', clone: '../up.git' });
    expect((await stopped(other.deps)).kind).toBe('usage');
    expect(other.deps.warned).toEqual([]);
  });

  describe('with a clone in a second factory that it cannot read', () => {
    const SECOND = '/w/second';
    const secondDeps = (clones: readonly string[], answer: (timeoutMs: number | undefined) => CliResult<RunOutput>): FakeDeps => {
      const { deps } = cloneDeps();
      deps.seed(`${SECOND}/factory.yaml`, 'schema: 2\n');
      for (const clone of clones) deps.seedDir(`${clone}/.git`);
      registerRoot(deps, SECOND, 'second', clones);
      return { ...deps, run: async (command, args, options) =>
        args[1]?.startsWith(SECOND) === true ? answer(options?.timeoutMs) : deps.run(command, args, options) };
    };

    it.each([
      ['a broken git config', () => exited(128, '', 'fatal: bad config line 1')],
      ['a read that does not end', () => failure('cannot run git: SIGKILL')],
      ['a read with no text', () => exited(0)],
    ])('stops and names that clone for %s', async (_name, answer) => {
      const deps = secondDeps([`${SECOND}/web`], answer);
      const error = await stopped(deps);
      expect(error.kind).toBe('usage');
      expect(error.message).toContain(FACTORY);
      expect(error.message).toContain(`${SECOND}/web`);
      expect(error.hint).toContain('--home DIR');
      expect(isMissingHome(error)).toBe(false);
      expect(deps.warned).toEqual([]);
    });

    it.each([
      ['the home', `${SECOND}/factory.yaml`],
      ['the git folder of the clone', `${SECOND}/web/.git`],
    ])('stops when it cannot check %s', async (_name, path) => {
      const deps = secondDeps([`${SECOND}/web`], () => exited(1));
      const blocked = { ...deps, fs: { ...deps.fs, stat: async (asked: string) =>
        asked.startsWith(path) || (path.endsWith('.yaml') && asked.startsWith(SECOND)) ? failure('EACCES') : deps.fs.stat(asked) } };
      expect((await stopped(blocked)).message).toContain(`${SECOND}/web`);
    });

    it('goes on when the clone that it cannot read is in the factory that fits', async () => {
      const { deps } = cloneDeps();
      deps.seedDir(`${FACTORY}/broken/.git`);
      registerRoot(deps, FACTORY, 'demo', [`${FACTORY}/broken`, CLONE]);
      const broken = { ...deps, run: async (command: string, args: readonly string[], options?: Parameters<FakeDeps['run']>[2]) =>
        args[1] === `${FACTORY}/broken` ? exited(128) : deps.run(command, args, options) };
      expect(await located(broken)).toBe(FACTORY);
    });

    it.each([['after 5 seconds', 5000], ['when the clock goes back', -60_000]])('reads no more clones %s, and does not choose', async (_name, passed) => {
      const limits: (number | undefined)[] = [];
      const clones = [`${SECOND}/a`, `${SECOND}/b`];
      const deps = secondDeps(clones, (timeoutMs) => {
        limits.push(timeoutMs);
        deps.advance(passed);
        return exited(1);
      });
      expect((await stopped(deps)).message).toContain(`${SECOND}/b`);
      expect(limits).toEqual([5000]);
    });

    it('does not count a clone that is gone, and stops when more than 100 are left', async () => {
      const gone = Array.from({ length: 120 }, (_, index) => `${SECOND}/gone${index}`);
      const { deps } = cloneDeps();
      deps.seed(`${SECOND}/factory.yaml`, 'schema: 2\n');
      registerRoot(deps, SECOND, 'second', gone);
      expect(await located(deps)).toBe(FACTORY);
      const many = Array.from({ length: 101 }, (_, index) => `${SECOND}/p${index}`);
      expect((await stopped(secondDeps(many, () => exited(1)))).message).toContain(`${SECOND}/p`);
    });
  });

  it.each([
    ['the ssh form', 'git@github.com:Acme/web'],
    ['a URL with the ssh scheme', 'ssh://git@github.com/acme/web.git'],
    ['a file URL of the folder', `file://${FOLDER}`],
    ['the git folder of the folder', `${FOLDER}/.git`],
  ])('finds a clone whose origin is %s, and counts it as a second fit', async (_name, origin) => {
    expect(await located(cloneDeps({ folder: URL, clone: origin }).deps)).toBe(FACTORY);
    const second = '/w/second/web';
    const { deps } = cloneDeps(undefined, { [second]: { origin } });
    deps.seed('/w/second/factory.yaml', 'schema: 2\n');
    deps.seedDir(`${second}/.git`);
    registerRoot(deps, '/w/second', 'second', [second]);
    const error = await stopped(deps);
    expect(error.message).toContain('/w/second');
    // A command that can work with no factory stops too: it could act in the wrong way.
    expect(isMissingHome(error)).toBe(false);
  });

  it('looks at no more than 100 clones', async () => {
    const { deps, git } = cloneDeps({ folder: 'https://github.com/acme/api.git', clone: URL });
    const clones = Array.from({ length: 120 }, (_, index) => `${FACTORY}/p${index}`);
    for (const clone of clones) deps.seedDir(`${clone}/.git`);
    registerRoot(deps, FACTORY, 'demo', clones);
    await stopped(deps);
    expect(git.commands().filter((line) => line.endsWith('config --local --includes remote.origin.url'))).toHaveLength(101);
  });

  it('names at most three factory folders in the hint, and counts the rest', async () => {
    const { deps } = cloneDeps({});
    for (const name of ['a', 'b', 'c', 'd']) {
      deps.seed(`/w/${name}/factory.yaml`, 'schema: 2\n');
      registerRoot(deps, `/w/${name}`, name, []);
    }
    expect((await stopped(deps)).hint).toContain('/w/b and 2 more.');
  });
});

describe('home: a folder with a config file', () => {
  it.each([
    ['the home flag', HOME, HOME, {}],
    ['FACTORY_HOME', undefined, '/elsewhere', { FACTORY_HOME: HOME }],
    ['the current folder', undefined, HOME, {}],
    ['a folder above the current folder', undefined, `${HOME}/deep`, {}],
  ])('counts for %s with no entry in the factory list and no state folder', async (_name, flag, cwd, env) => {
    expect(await located(nodeAt(cwd, env, false), flag)).toBe(HOME);
  });

  it('counts when the entry in the factory list has another node id', async () => {
    const deps = nodeAt(HOME);
    registerRoot(deps, HOME, 'other');
    expect(await located(deps)).toBe(HOME);
  });

  it('counts when the factory list cannot be read or has no place', async () => {
    const broken = nodeAt(HOME);
    broken.seed(INDEX, 'broken');
    expect(await located(broken)).toBe(HOME);
    const none = createFakeDeps({ cwd: HOME });
    none.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    expect(await located(none)).toBe(HOME);
  });

  it('takes the nearest config file, also in a project of another factory', async () => {
    const deps = createFakeDeps({ cwd: '/w/factory/web/src', env: { XDG_STATE_HOME: '/state' } });
    deps.seed('/w/factory/factory.yaml', 'schema: 2\n');
    deps.seed('/w/factory/web/factory.yaml', 'schema: 2\n');
    registerRoot(deps, '/w/factory', 'demo', ['/w/factory/web']);
    expect(await located(deps)).toBe('/w/factory/web');
  });
});

describe('home: the start of a tree walk', () => {
  it('gives the real path of the folder', async () => {
    const deps = createFakeDeps({ cwd: '/w', links: { '/link/node': HOME } });
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    expect(await locateTreeRoot(deps, '/link/node', commands.doctor)).toEqual({ ok: true, value: HOME });
  });

  it('stops when the real path is not known', async () => {
    const deps = nodeAt(HOME);
    const realpath: FakeDeps['fs']['realpath'] = (path) =>
      path === HOME ? Promise.resolve(failure('Could not resolve the folder.')) : deps.fs.realpath(path);
    const result = await locateTreeRoot({ ...deps, fs: { ...deps.fs, realpath } }, HOME, commands.doctor);
    expect(result).toMatchObject({
      ok: false, error: { kind: 'failure', message: 'the real path of the node folder is not known' },
    });
  });
});

describe('home: a folder', () => {
  it('gives the located home when it is a folder', async () => {
    const result = await locateHomeFolder(nodeAt(HOME), undefined, commands.node);
    expect(result).toEqual({ ok: true, value: HOME });
  });

  it('fails for a home that is a file or does not exist', async () => {
    const deps = nodeAt(HOME);
    deps.seed('/w/file', 'x');
    expect(await locateHomeFolder(deps, '/w/file', commands.node)).toMatchObject({
      ok: false,
      error: { message: '/w/file is not a folder' },
    });
    expect(await locateHomeFolder(deps, '/w/none', commands.node)).toMatchObject({
      ok: false,
      error: { message: '/w/none is not a folder' },
    });
  });

  it('passes on the failure of locateHome', async () => {
    const result = await locateHomeFolder(createFakeDeps({ cwd: '/empty' }), undefined, commands.node);
    expect(result.ok).toBe(false);
  });

});
