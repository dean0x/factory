import { describe, expect, it } from 'vitest';
import type { FactoryConfig } from '../../src/config/schema.js';
import { isOwnLocalFile } from '../../src/core/own-local.js';
import { withOwnProxies } from '../../src/workers/launch.js';
import { createFakeDeps, exited, missingProgram, type RunHandler } from '../helpers/fake-deps.js';
import { sampleConfig } from '../helpers/sample-config.js';

const REPO = '/w/repo';
const HOME = `${REPO}/node`;
const FILE = 'factory.local.yaml';
const NO_PROXY = 'The sessions start without a proxy. A proxy counts only when git does not track factory.local.yaml.';

const make = (run: RunHandler, repo: string | null = HOME) => {
  const deps = createFakeDeps({ cwd: '/w', run });
  deps.seedDir(HOME);
  if (repo !== null) deps.seedDir(`${repo}/.git`);
  return deps;
};
const tracked = (...paths: readonly string[]): RunHandler => () => exited(0, paths.map((path) => `${path}\0`).join(''));

describe('the own local file', () => {
  it('counts when git does not track it, after one git call with a limit of one second', async () => {
    const deps = make(tracked());
    expect(await isOwnLocalFile(deps, HOME)).toBe(true);
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({
      command: 'git', args: ['-C', HOME, '--no-literal-pathspecs', 'ls-files', '-z', '--', `:(top,icase,literal)${FILE}`], timeoutMs: 1000,
    });
  });

  it('does not count when git tracks it', async () => {
    expect(await isOwnLocalFile(make(tracked(FILE)), HOME)).toBe(false);
  });

  it('is asked by its path in a larger repo, and does not count when git tracks it in another letter case', async () => {
    const deps = make(tracked('node/Factory.Local.yaml'), REPO);
    expect(await isOwnLocalFile(deps, HOME)).toBe(false);
    expect(deps.calls[0]?.args.at(-1)).toBe(`:(top,icase,literal)node/${FILE}`);
  });

  it('counts in a folder with no git repo, and makes no git call', async () => {
    const deps = make(tracked(FILE), null);
    expect(await isOwnLocalFile(deps, HOME)).toBe(true);
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['is missing', () => missingProgram('git')],
    ['fails', () => exited(128, '', 'fatal: detected dubious ownership')],
  ] as const)('does not count when git %s', async (_case, run) => {
    expect(await isOwnLocalFile(make(run), HOME)).toBe(false);
  });
});

describe('the proxies of the launches', () => {
  const base = sampleConfig();
  const withProxies = (session: string, worker: string): FactoryConfig => ({
    ...base,
    core: {
      ...base.core,
      session: { ...base.core.session, proxy: session },
      workers: { alpha: { proxy: worker } },
      proxies: [{ id: 'local', base_url: 'http://127.0.0.1:8080', health: '/health', on_fail: 'stop' }],
    },
  });

  const noAnswer: RunHandler = () => exited(128, '', 'fatal: not a git repository');
  it.each([
    ['the session', 'a tracked file', 'local', 'none', tracked(FILE)],
    ['a worker', 'a tracked file', 'none', 'local', tracked(FILE)],
    ['the session', 'a file that git can not answer for', 'local', 'none', noAnswer],
    ['a worker', 'a file that git can not answer for', 'none', 'local', noAnswer],
  ])('of %s are not used from %s', async (_who, _file, session, worker, run) => {
    const deps = make(run);
    const config = withProxies(session, worker);
    expect(await withOwnProxies(deps, HOME, config)).toEqual(withProxies('none', 'none'));
    expect(deps.warned).toEqual([NO_PROXY]);
    expect(deps.calls).toHaveLength(1);
  });

  it('are used from an own file, with no warning', async () => {
    const deps = make(tracked());
    const config = withProxies('local', 'local');
    expect(await withOwnProxies(deps, HOME, config)).toBe(config);
    expect(deps.warned).toEqual([]);
  });

  it('ask git nothing when no session uses a proxy', async () => {
    const deps = make(tracked(FILE));
    const config = withProxies('none', 'none');
    expect(await withOwnProxies(deps, HOME, config)).toBe(config);
    expect([deps.calls, deps.warned]).toEqual([[], []]);
  });
});
