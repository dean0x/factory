import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import {
  entryProblemOf,
  locateHome,
  locateHomeFolder,
  markerProblemOf,
  reasonOf,
  type NodeIdReader,
} from '../../src/core/home.js';
import { err, ok } from '../../src/core/result.js';
import { actionTreeWords, commands, treeReasons } from '../../src/names.js';
import { createFakeDeps, registerRoot, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler, type GitFixture, type GitLog } from '../helpers/git-fake.js';

const HOME = '/w/node';
const INDEX = '/state/factory/homes.json';
const MARKER = `${HOME}/.factory/node.json`;

/** A reader that gives one node id for every folder, as the command layer gives the id of the shared config. */
const idOf = (id: string, schema = 2): NodeIdReader => async () => ok({ id, schema });
const reader = idOf('demo');
const unreadable: NodeIdReader = async () => err('factory.yaml does not parse');

/** A folder with a config file. It is a registered root when `registered` is true. */
const nodeAt = (cwd: string, env: Record<string, string | undefined> = {}, registered = true): FakeDeps => {
  const deps = createFakeDeps({ cwd, env: { XDG_STATE_HOME: '/state', ...env } });
  deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
  deps.seedDir(cwd);
  if (registered) registerRoot(deps, HOME, 'demo');
  return deps;
};

const located = async (deps: FakeDeps, homeFlag?: string, read: NodeIdReader = reader) => {
  const result = await locateHome(deps, homeFlag, read, commands.node);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const stopped = async (deps: FakeDeps, homeFlag?: string, read: NodeIdReader = reader) => {
  const result = await locateHome(deps, homeFlag, read, commands.node);
  if (result.ok) throw new Error(`expected a stop, got ${result.value.home}`);
  return result.error;
};

describe('home: the order', () => {
  it('takes the home flag first, also when the environment and the current folder name a home', async () => {
    const deps = nodeAt(HOME, { FACTORY_HOME: '/other' });
    expect(await located(deps, '/flag')).toEqual({ home: '/flag', source: 'flag', unregistered: false });
  });

  it('takes FACTORY_HOME second, when no factory folder is above the current folder', async () => {
    const deps = nodeAt('/w/plain', { FACTORY_HOME: '/elsewhere' });
    expect(await located(deps)).toEqual({ home: '/elsewhere', source: 'env', unregistered: false });
  });

  it('takes FACTORY_HOME when the current folder is inside that factory folder', async () => {
    const deps = nodeAt(`${HOME}/work-copies/alpha`, { FACTORY_HOME: HOME });
    expect(await located(deps)).toEqual({ home: HOME, source: 'env', unregistered: false });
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
    expect(await located(deps)).toEqual({ home: HOME, source: 'env', unregistered: false });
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
    expect(await located(deps, HOME)).toEqual({ home: HOME, source: 'flag', unregistered: false });
  });

  it('compares real paths: a FACTORY_HOME through a link to the factory folder of the current folder passes', async () => {
    const deps = createFakeDeps({ cwd: `${HOME}/deep`, env: { XDG_STATE_HOME: '/state', FACTORY_HOME: '/link/node' }, links: { '/link/node': HOME } });
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    deps.seedDir(`${HOME}/deep`);
    registerRoot(deps, '/link/node', 'demo');
    expect(await located(deps)).toMatchObject({ home: '/link/node', source: 'env' });
  });

  it('resolves a relative FACTORY_HOME against the current folder', async () => {
    const deps = nodeAt('/w', { FACTORY_HOME: 'node' });
    expect(await located(deps)).toEqual({ home: HOME, source: 'env', unregistered: false });
  });

  it('counts a FACTORY_HOME that is the current folder as the current folder', async () => {
    const deps = nodeAt(HOME, { FACTORY_HOME: HOME });
    expect(await located(deps)).toEqual({ home: HOME, source: 'cwd', unregistered: false });
  });

  it('ignores an empty FACTORY_HOME and walks up from the current folder', async () => {
    const deps = nodeAt(`${HOME}/deep`, { FACTORY_HOME: '' });
    expect(await located(deps)).toEqual({ home: HOME, source: 'ancestor', unregistered: false });
  });

  it('finds the home in the current folder when the environment names none', async () => {
    expect(await located(nodeAt(HOME))).toEqual({ home: HOME, source: 'cwd', unregistered: false });
  });

  it('fails with a hint when no source names a home', async () => {
    const result = await locateHome(createFakeDeps({ cwd: '/empty' }), undefined, reader, commands.node);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('usage');
      expect(result.error.message).toContain('no factory.yaml found');
      expect(result.error.hint).toContain('--home DIR');
    }
  });

  it('does not walk more than 64 levels', async () => {
    const deep = `${HOME}${'/d'.repeat(70)}`;
    const result = await locateHome(nodeAt(deep), undefined, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
  });
});

describe('home: a folder in the settings folder of Claude Code', () => {
  const USER = '/users/me';
  const CLAUDE = `${USER}/.claude`;
  const underClaude = (path: string): boolean => {
    const lower = path.toLowerCase();
    return lower === CLAUDE || lower.startsWith(`${CLAUDE}/`);
  };

  /** A registered factory folder with a config file, a test home at `/users/me`, and the current folder `cwd`. */
  const factoryIn = (
    folder: string,
    cwd = '/w',
    env: Record<string, string | undefined> = {},
    os = 'linux',
  ): { readonly deps: FakeDeps; readonly seen: string[] } => {
    const deps = createFakeDeps({ cwd, os, env: { XDG_STATE_HOME: '/state', HOME: USER, ...env } });
    deps.seed(`${folder}/factory.yaml`, 'schema: 2\n');
    deps.seedDir(cwd);
    registerRoot(deps, folder, 'demo');
    return { deps, seen: [] };
  };

  const expectStop = async (
    folder: string,
    homeFlag: string | undefined,
    cwd = '/w',
    env: Record<string, string | undefined> = {},
    os = 'linux',
  ): Promise<void> => {
    const { deps, seen } = factoryIn(folder, cwd, env, os);
    const result = await locateHome(withFsWatch(deps, (_method, path) => seen.push(path)), homeFlag, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
    if (result.ok) return;
    expect(result.error.message).toContain('the settings folder of Claude Code /users/me/.claude');
    expect(result.error.hint).toContain('Then run "factory doctor".');
    expect(seen.filter(underClaude)).toEqual([]);
  };

  it.each([CLAUDE, `${CLAUDE}/factory`, `${CLAUDE}/a/b`])('stops for the home flag %s', async (folder) => {
    await expectStop(folder, folder);
  });

  it('stops for a relative home flag that resolves into that folder', async () => {
    await expectStop(`${CLAUDE}/factory`, 'factory', CLAUDE);
  });

  it('stops for FACTORY_HOME in that folder', async () => {
    await expectStop(`${CLAUDE}/factory`, undefined, '/w', { FACTORY_HOME: `${CLAUDE}/factory` });
  });

  it('stops, and asks nothing about the folders, when the current folder is in that folder', async () => {
    await expectStop(`${CLAUDE}/factory`, undefined, `${CLAUDE}/factory`);
    await expectStop(`${CLAUDE}/factory`, undefined, `${CLAUDE}/factory/deep/er`);
    await expectStop(CLAUDE, undefined, CLAUDE);
  });

  it('stops for a home that the factory list gives, when it is in that folder, and makes no call at or under it', async () => {
    const { deps, seen } = factoryIn(`${CLAUDE}/factory`, '/w/web/src');
    registerRoot(deps, `${CLAUDE}/factory`, 'demo', ['/w/web']);
    const result = await locateHome(withFsWatch(deps, (_method, path) => seen.push(path)), undefined, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
    expect(seen.filter(underClaude)).toEqual([]);
  });

  it('stops for a folder that differs only in the case of letters on macOS', async () => {
    await expectStop('/users/me/.CLAUDE/factory', '/users/me/.CLAUDE/factory', '/w', {}, 'darwin');
  });

  it('does not stop for a folder with the same start in its name, or for the case of letters on Linux', async () => {
    expect(await located(factoryIn('/users/me/.claude-factory', '/w').deps, '/users/me/.claude-factory')).toMatchObject({
      source: 'flag',
    });
    expect(await located(factoryIn('/users/me/.CLAUDE/factory').deps, '/users/me/.CLAUDE/factory')).toMatchObject({
      source: 'flag',
    });
  });

  it('refuses a tree root alias into that folder without file access there', async () => {
    const home = `${CLAUDE}/factory`;
    const alias = '/alias/factory';
    const deps = createFakeDeps({ env: { XDG_STATE_HOME: '/state', HOME: USER }, links: { '/alias': CLAUDE } });
    deps.seedDir(alias);
    deps.seed(`${home}/factory.yaml`, 'schema: 2\n');
    registerRoot(deps, home, 'demo');
    const seen: string[] = [];

    const result = await locateHome(withFsWatch(deps, (_method, path) => seen.push(path)), alias, reader, commands.doctor, { tree: true });
    expect(result).toMatchObject({
      ok: false, error: { kind: 'safety', message: treeReasons.registrationRefused, hint: actionTreeWords.readableFolder },
    });
    expect(seen.filter(underClaude)).toEqual([]);
  });

  it('does not stop for a home flag outside that folder when the current folder is in it, and asks nothing about it', async () => {
    const { deps, seen } = factoryIn('/w/node', `${CLAUDE}/work`);
    const result = await locateHome(withFsWatch(deps, (_method, path) => seen.push(path)), '/w/node', reader, commands.node);
    expect(result).toMatchObject({ ok: true, value: { home: '/w/node', source: 'flag' } });
    expect(seen.filter(underClaude)).toEqual([]);
  });

  it('does not stop when the variable of the user home is not set', async () => {
    const { deps } = factoryIn(`${CLAUDE}/factory`, '/w', { HOME: undefined });
    expect(await located(deps, `${CLAUDE}/factory`)).toMatchObject({ source: 'flag' });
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
    expect(await located(indexed('/w/web/src'))).toEqual({ home: INDEX_HOME, source: 'index', unregistered: false });
  });

  it('asks the index last: the flag, the variable and a config file above the folder come first', async () => {
    expect(await located(indexed('/w/web'), '/flag')).toMatchObject({ home: '/flag', source: 'flag' });
    expect(await located(indexed('/w/web', { FACTORY_HOME: '/elsewhere' }))).toMatchObject({ home: '/elsewhere', source: 'env' });
  });

  it('fails with exit 2 and the hint when the index has no entry for the folder', async () => {
    const result = await locateHome(indexed('/w/other'), undefined, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    if (result.ok) return;
    expect(result.error.hint).toContain('Run "factory init" here, or use --home DIR');
  });

  it('fails with exit 2 when the index cannot be read, and names the file', async () => {
    const deps = indexed('/w/web');
    deps.seed(INDEX, 'broken');
    const result = await locateHome(deps, undefined, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    if (!result.ok) expect(result.error.message).toContain(INDEX);
  });

  it('applies the registration check to a home that the index gives', async () => {
    const deps = indexed('/w/web/src');
    deps.files.delete(`${INDEX_HOME}/.factory/node.json`);
    expect(await stopped(deps)).toMatchObject({ kind: 'safety', message: expect.stringContaining('factory marker') });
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
    expect(await located(deps)).toEqual({ home: FACTORY, source: 'index', unregistered: false });
    expect(git.commands()).toEqual(['rev-parse --git-common-dir']);
  });

  it('asks git only when no other source finds a home: a current folder in the project needs no git call', async () => {
    const { deps, git } = treeDeps(undefined, `${PROJECT}/src`);
    expect(await located(deps)).toMatchObject({ home: FACTORY, source: 'index' });
    expect(git.commands()).toEqual([]);
  });

  it('keeps the home flag and FACTORY_HOME before the work tree', async () => {
    expect(await located(treeDeps().deps, '/flag')).toMatchObject({ home: '/flag', source: 'flag' });
    expect(await located(treeDeps(undefined, TREE, { FACTORY_HOME: '/elsewhere-home' }).deps)).toMatchObject({
      home: '/elsewhere-home',
      source: 'env',
    });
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

  it('applies the registration check to the home that it finds', async () => {
    const { deps } = treeDeps();
    deps.files.delete(`${FACTORY}/.factory/node.json`);
    expect(await stopped(deps)).toMatchObject({ kind: 'safety', message: expect.stringContaining('factory marker') });
  });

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

  it('stops for a factory folder in the settings folder of Claude Code, and makes no call at or under it', async () => {
    const claude = '/users/me/.claude/factory';
    const { deps } = treeDeps(undefined, TREE, { HOME: '/users/me' });
    deps.seed(`${claude}/factory.yaml`, 'schema: 2\n');
    registerRoot(deps, claude, 'demo', [PROJECT]);
    deps.files.delete(`${FACTORY}/factory.yaml`);
    const seen: string[] = [];
    const result = await locateHome(withFsWatch(deps, (_method, path) => seen.push(path)), undefined, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
    expect(seen.filter((path) => path.startsWith('/users/me/.claude'))).toEqual([]);
  });
});

describe('home: the registration check', () => {
  describe.each([
    ['the home flag', HOME, {}],
    ['FACTORY_HOME', '/elsewhere', { FACTORY_HOME: HOME }],
    ['the current folder', HOME, {}],
    ['a folder above the current folder', `${HOME}/deep`, {}],
  ])('for %s', (name, cwd, env) => {
    const flag = name === 'the home flag' ? HOME : undefined;

    it('exits 4 and names the file when the factory list has no entry for the folder', async () => {
      const deps = nodeAt(cwd, env, false);
      const error = await stopped(deps, flag);
      expect(error.kind).toBe('safety');
      expect(error.message).toContain(`${HOME}/factory.yaml`);
      expect(error.message).toContain('no entry');
      expect(error.hint).toBe(`Run "factory init" in the factory folder ${HOME}.`);
    });

    it('exits 4 when the entry has another node id, and says to run init', async () => {
      const deps = nodeAt(cwd, env);
      registerRoot(deps, HOME, 'other');
      const error = await stopped(deps, flag);
      expect(error.kind).toBe('safety');
      expect(error.message).toContain(`${HOME}/factory.yaml`);
      expect(error.message).toContain('"other"');
      expect(error.hint).toContain('Run "factory init" in the factory folder');
    });

    it('exits 4 when the factory marker is missing', async () => {
      const deps = nodeAt(cwd, env);
      deps.files.delete(MARKER);
      const error = await stopped(deps, flag);
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('.factory/node.json');
      expect(error.hint).toContain('Run "factory init" in the factory folder');
    });

    it('passes a registered root', async () => {
      expect(await located(nodeAt(cwd, env), flag)).toMatchObject({ home: HOME, unregistered: false });
    });
  });

  it('exits 4 when the factory marker does not parse or is not valid', async () => {
    for (const text of ['not json', '[]', '{"schema_version": 2}', '{"schema_version": "x"}']) {
      const deps = nodeAt(HOME);
      deps.seed(MARKER, text);
      const error = await stopped(deps);
      expect(error).toMatchObject({ kind: 'safety', message: expect.stringContaining('.factory/node.json') });
    }
  });

  it('exits 4 when .factory is a file, and names the path to move away', async () => {
    const deps = createFakeDeps({ cwd: HOME, env: { XDG_STATE_HOME: '/state' } });
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    deps.seed(`${HOME}/.factory`, 'x');
    registerRoot(deps, HOME, 'demo');
    const error = await stopped(deps);
    expect(error.kind).toBe('safety');
    expect(error.message).toContain(`${HOME}/.factory is not a folder`);
    expect(error.hint).toContain(`Move ${HOME}/.factory away`);
    expect(error.hint).toContain('factory init');
  });

  it('passes a factory marker of an old state version, so that the state check can name upgrade', async () => {
    const deps = nodeAt(HOME);
    deps.seed(MARKER, '{"schema_version": 1}');
    expect(await located(deps)).toMatchObject({ home: HOME });
  });

  it('exits 4 for a factory marker of a newer state version, and says to upgrade the program', async () => {
    const deps = nodeAt(HOME);
    deps.seed(MARKER, '{"schema_version": 99}');
    const error = await stopped(deps);
    expect(error.kind).toBe('safety');
    expect(error.hint).toBe('Upgrade factory, then run "factory doctor".');
  });

  it('exits 4 with the remedy of a clone when the config file is in a clone of a registered factory', async () => {
    const deps = createFakeDeps({ cwd: '/w/factory/web/src', env: { XDG_STATE_HOME: '/state' } });
    deps.seed('/w/factory/factory.yaml', 'schema: 2\n');
    deps.seed('/w/factory/web/factory.yaml', 'schema: 2\n');
    registerRoot(deps, '/w/factory', 'demo', ['/w/factory/web']);
    const error = await stopped(deps);
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('/w/factory/web/factory.yaml');
    expect(error.message).toContain('clone');
    expect(error.hint).toBe('Go to the factory folder /w/factory, or name it with --home /w/factory. Then run "factory doctor".');
  });

  it('gives the same remedy of a clone for FACTORY_HOME and the home flag that name the clone', async () => {
    const deps = createFakeDeps({ cwd: '/w', env: { XDG_STATE_HOME: '/state', FACTORY_HOME: '/w/factory/web' } });
    deps.seed('/w/factory/factory.yaml', 'schema: 2\n');
    deps.seed('/w/factory/web/factory.yaml', 'schema: 2\n');
    registerRoot(deps, '/w/factory', 'demo', ['/w/factory/web']);
    expect(await stopped(deps)).toMatchObject({ kind: 'safety', hint: expect.stringContaining('--home /w/factory') });
    expect(await stopped(deps, '/w/factory/web')).toMatchObject({ kind: 'safety', hint: expect.stringContaining('--home /w/factory') });
  });

  it('exits 4 when the factory list cannot be used, and names the file', async () => {
    const deps = nodeAt(HOME);
    deps.seed(INDEX, 'broken');
    const error = await stopped(deps);
    expect(error.kind).toBe('safety');
    expect(error.message).toContain(INDEX);
    expect(error.hint).toContain('factory init');
  });

  it('exits 4 when no variable names a folder for the factory list', async () => {
    const deps = createFakeDeps({ cwd: HOME });
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    const error = await stopped(deps);
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('XDG_STATE_HOME');
  });

  it('exits 4 when another account can write the factory list', async () => {
    const deps = nodeAt(HOME);
    deps.modes.set(INDEX, 0o666);
    expect(await stopped(deps)).toMatchObject({ kind: 'safety', message: expect.stringContaining(INDEX) });
  });

  it('does not apply to a folder with no config file: the command reports the missing file', async () => {
    const deps = createFakeDeps({ cwd: '/w', env: { XDG_STATE_HOME: '/state' } });
    expect(await located(deps, '/w/empty')).toEqual({ home: '/w/empty', source: 'flag', unregistered: false });
  });

  it('lets the load report a config that does not parse when the entry and the marker are right', async () => {
    expect(await located(nodeAt(HOME), undefined, unreadable)).toMatchObject({ home: HOME });
  });

  it('keeps two roots on one machine apart', async () => {
    const deps = createFakeDeps({ cwd: '/w/a/deep', env: { XDG_STATE_HOME: '/state' } });
    for (const [folder, id] of [['/w/a', 'alpha'], ['/w/b', 'beta']] as const) {
      deps.seed(`${folder}/factory.yaml`, 'schema: 2\n');
      registerRoot(deps, folder, id);
    }
    const readOf: NodeIdReader = async (_deps, home) => ok({ id: home === '/w/a' ? 'alpha' : 'beta', schema: 2 });
    expect(await located(deps, undefined, readOf)).toMatchObject({ home: '/w/a' });
    deps.seedDir('/w/b/deep');
    expect(await located({ ...deps, cwd: '/w/b/deep' }, undefined, readOf)).toMatchObject({ home: '/w/b' });
    expect(await located(deps, '/w/b', readOf)).toMatchObject({ home: '/w/b' });
    expect(await stopped(deps, '/w/b', idOf('alpha'))).toMatchObject({ kind: 'safety' });
  });
});

describe('home: the exception of upgrade', () => {
  const unregisteredNode = (): FakeDeps => nodeAt(HOME, {}, false);
  const withException = (deps: FakeDeps, flag: string | undefined, read: NodeIdReader) =>
    locateHome(deps, flag, read, commands.upgrade, { allowUnregisteredSchema1: true });

  it('counts an unregistered folder with schema 1 that the home flag names, and marks it', async () => {
    const result = await withException(unregisteredNode(), HOME, idOf('demo', 1));
    expect(result).toEqual({ ok: true, value: { home: HOME, source: 'flag', unregistered: true } });
  });

  it.each([
    ['a folder with schema 2', idOf('demo', 2), HOME, {}, HOME],
    ['a folder that FACTORY_HOME names', idOf('demo', 1), undefined, { FACTORY_HOME: HOME }, '/elsewhere'],
    ['a folder that the walk finds', idOf('demo', 1), undefined, {}, `${HOME}/deep`],
  ])('exits 4 for %s', async (_name, read, flag, env, cwd) => {
    const deps = nodeAt(cwd, env, false);
    const result = await withException(deps, flag, read);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
  });

  it('exits 4 without the flag exception for a schema 1 folder that the home flag names', async () => {
    const result = await locateHome(unregisteredNode(), HOME, idOf('demo', 1), commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
  });

  it('refuses an unlisted schema 1 tree target and reads no local config', async () => {
    const touched: string[] = [];
    const deps = withFsWatch(unregisteredNode(), (_method, path) => void touched.push(path));
    const result = await locateHome(deps, HOME, idOf('demo', 1), commands.upgrade, {
      tree: true,
      allowUnregisteredSchema1: true,
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'safety',
        message: 'The node has no entry in the factory list.',
        hint: 'Run "factory upgrade --home <path>" in a terminal window.',
      },
    });
    expect(touched).not.toContain(`${HOME}/factory.local.yaml`);
  });

  it('does not accept a tree target when its id cannot be checked against the list', async () => {
    const result = await locateHome(nodeAt(HOME), HOME, unreadable, commands.upgrade, { tree: true });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failure', message: treeReasons.configInvalid } });
  });

  it('refuses a tree root when its real path cannot be resolved', async () => {
    const deps = nodeAt(HOME);
    const realpath: FakeDeps['fs']['realpath'] = (path) =>
      path === HOME ? Promise.resolve(failure('Could not resolve the folder.')) : deps.fs.realpath(path);

    const result = await locateHome({ ...deps, fs: { ...deps.fs, realpath } }, HOME, reader, commands.doctor, { tree: true });
    expect(result).toMatchObject({
      ok: false, error: { kind: 'safety', message: treeReasons.realpathFailed, hint: actionTreeWords.readableFolder },
    });
  });

  it('checks the entry of the real folder even when an alias has a valid entry', async () => {
    const deps = nodeAt(HOME);
    const realpath: FakeDeps['fs']['realpath'] = (path) => path === HOME ? Promise.resolve(ok('/elsewhere')) : deps.fs.realpath(path);
    const result = await locateHome({ ...deps, fs: { ...deps.fs, realpath } }, HOME, reader, commands.doctor, { tree: true });
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety', message: actionTreeWords.unregisteredReason } });
  });

  it('keeps the tree source for a registered target', async () => {
    const result = await locateHome(nodeAt('/w/elsewhere'), HOME, reader, commands.upgrade, { tree: true });
    expect(result).toEqual({ ok: true, value: { home: HOME, source: 'tree', unregistered: false } });
  });

  it('does not count a folder with an entry of another id, also with schema 1', async () => {
    const deps = nodeAt(HOME);
    registerRoot(deps, HOME, 'other');
    expect(await withException(deps, HOME, idOf('demo', 1))).toMatchObject({ ok: false, error: { kind: 'safety' } });
  });

  it('does not mark a registered folder', async () => {
    const result = await withException(nodeAt(HOME), HOME, idOf('demo', 1));
    expect(result).toMatchObject({ ok: true, value: { unregistered: false } });
  });
});

describe('home: the parts of the registration check', () => {
  const problem = async <T extends { ok: boolean }>(result: Promise<T>) => {
    const done = await result;
    if (!done.ok) throw new Error('the check failed');
    return (done as unknown as { value: unknown }).value;
  };

  it('finds no entry for a folder that the list does not hold, and does not look at the marker', async () => {
    const deps = nodeAt(HOME, {}, false);
    expect(await problem(entryProblemOf(deps, HOME, reader))).toEqual({ kind: 'no-entry' });
  });

  it('finds the other id of an entry, and gives none for an entry with the same id', async () => {
    const deps = nodeAt(HOME);
    expect(await problem(entryProblemOf(deps, HOME, reader))).toBeNull();
    registerRoot(deps, HOME, 'old');
    expect(await problem(entryProblemOf(deps, HOME, reader))).toEqual({ kind: 'other-id', listed: 'old' });
  });

  it('does not look at the marker when the entry is right', async () => {
    const deps = nodeAt(HOME);
    deps.files.delete(MARKER);
    expect(await problem(entryProblemOf(deps, HOME, reader))).toBeNull();
  });

  it.each([
    ['is missing', undefined, { kind: 'marker', reason: 'is missing' }],
    ['does not parse', '{', { kind: 'marker', reason: 'does not parse' }],
    ['is not valid', '{"schema_version": "x"}', { kind: 'marker', reason: 'is not valid' }],
  ])('names a marker that %s', async (_name, text, expected) => {
    const deps = nodeAt(HOME);
    deps.files.delete(MARKER);
    if (text !== undefined) deps.seed(MARKER, text);
    expect(await problem(markerProblemOf(deps, HOME))).toEqual(expected);
  });

  it('gives none for a valid marker, and names a state path that is not a folder', async () => {
    const deps = nodeAt(HOME);
    expect(await problem(markerProblemOf(deps, HOME))).toBeNull();
    const file = nodeAt(HOME, {}, false);
    file.seed(`${HOME}/.factory`, 'x');
    expect(await problem(markerProblemOf(file, HOME))).toEqual({ kind: 'state-not-folder' });
  });

  it('keeps the order of the check: the entry first, then the marker', async () => {
    const deps = nodeAt(HOME, {}, false);
    deps.files.delete(MARKER);
    expect(await stopped(deps, HOME)).toMatchObject({ message: expect.stringContaining('has no entry') });
    registerRoot(deps, HOME, 'demo');
    deps.files.delete(MARKER);
    expect(await stopped(deps, HOME)).toMatchObject({ message: expect.stringContaining('is missing') });
  });

  it.each([
    [{ kind: 'no-entry' }, 'the factory list has no entry for /w/node'],
    [{ kind: 'in-clone', factory: '/w/other' }, 'it is in a clone of the factory folder /w/other'],
    [{ kind: 'other-id', listed: 'old' }, 'the factory list has the node id "old" for /w/node, and the file has another id'],
    [{ kind: 'state-not-folder' }, '/w/node/.factory is not a folder'],
    [{ kind: 'marker', reason: 'is missing' }, 'the factory marker .factory/node.json is missing'],
    [{ kind: 'marker-newer', reason: 'is from a newer version' }, 'the factory marker .factory/node.json is from a newer version'],
    [{ kind: 'list', reason: 'the list is gone', remedy: 'x' }, 'the list is gone'],
  ] as const)('gives the reason of %j as a sentence', (found, reason) => {
    expect(reasonOf(HOME, found)).toBe(reason);
  });

  it('gives the same reason in the stop of a command', async () => {
    const stop = await stopped(nodeAt(HOME, {}, false), HOME);
    expect(stop.message).toBe(`/w/node/factory.yaml does not count: ${reasonOf(HOME, { kind: 'no-entry' })}`);
  });
});

describe('home: a folder', () => {
  it('gives the located home when it is a folder', async () => {
    const result = await locateHomeFolder(nodeAt(HOME), undefined, reader, commands.node);
    expect(result).toEqual({ ok: true, value: { home: HOME, source: 'cwd', unregistered: false } });
  });

  it('fails for a home that is a file or does not exist', async () => {
    const deps = nodeAt(HOME);
    deps.seed('/w/file', 'x');
    expect(await locateHomeFolder(deps, '/w/file', reader, commands.node)).toMatchObject({
      ok: false,
      error: { message: '/w/file is not a folder' },
    });
    expect(await locateHomeFolder(deps, '/w/none', reader, commands.node)).toMatchObject({
      ok: false,
      error: { message: '/w/none is not a folder' },
    });
  });

  it('passes on the failure of locateHome', async () => {
    const result = await locateHomeFolder(createFakeDeps({ cwd: '/empty' }), undefined, reader, commands.node);
    expect(result.ok).toBe(false);
  });

  it('exits 4 for a folder that is not registered', async () => {
    const result = await locateHomeFolder(nodeAt(HOME, {}, false), undefined, reader, commands.node);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
  });
});
