import { describe, expect, it } from 'vitest';
import type { FactoryConfig } from '../../src/config/schema.js';
import { notOwnLocalFile } from '../../src/core/own-local.js';
import { withOwnProxies } from '../../src/workers/launch.js';
import { createFakeDeps, exited, missingProgram, type RunHandler } from '../helpers/fake-deps.js';
import { sampleConfig } from '../helpers/sample-config.js';

const REPO = '/w/repo';
const HOME = `${REPO}/node`;
const FILE = 'factory.local.yaml';
const CHECK = `First check the values in ${FILE}, because they can come from a commit.`;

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
    expect(await notOwnLocalFile(deps, HOME)).toBeNull();
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]).toMatchObject({
      command: 'git', args: ['-C', HOME, '--no-literal-pathspecs', 'ls-files', '-z', '--', `:(top,icase,literal)${FILE}`], timeoutMs: 1000,
    });
  });

  it('does not count when git tracks it, and gives the exact command and the check of the values', async () => {
    expect(await notOwnLocalFile(make(tracked(FILE)), HOME)).toBe(
      `Git tracks ${FILE}. ${CHECK} Then run "git -C ${HOME} rm --cached -- ${FILE}".`,
    );
  });

  it('names the path as git writes it, for a folder inside a larger repo', async () => {
    const deps = make(tracked('node/Factory.Local.yaml'), REPO);
    expect(await notOwnLocalFile(deps, HOME)).toBe(
      `Git tracks ${FILE}. ${CHECK} Then run "git -C ${REPO} rm --cached -- node/Factory.Local.yaml".`,
    );
    expect(deps.calls[0]?.args.at(-1)).toBe(`:(top,icase,literal)node/${FILE}`);
  });

  it('counts in a folder with no git repo, and makes no git call', async () => {
    const deps = make(tracked(FILE), null);
    expect(await notOwnLocalFile(deps, HOME)).toBeNull();
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['is missing', () => missingProgram('git'), 'cannot run git: ENOENT'],
    ['fails', () => exited(128, '', 'fatal: detected dubious ownership'), 'git exited with 128'],
  ] as const)('does not count when git %s, and gives the reason', async (_case, run, reason) => {
    expect(await notOwnLocalFile(make(run), HOME)).toBe(
      `factory cannot check that git does not track ${FILE}: ${reason}. ${CHECK} Then make git work in the factory folder.`,
    );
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

  it.each([['the session', 'local', 'none'], ['a worker', 'none', 'local']])('are not used from a tracked file, for %s', async (_who, session, worker) => {
    const deps = make(tracked(FILE));
    const config = withProxies(session, worker);
    expect(await withOwnProxies(deps, HOME, config)).toEqual(withProxies('none', 'none'));
    expect(deps.warned).toEqual([`The sessions start without a proxy. Git tracks ${FILE}. ${CHECK} Then run "git -C ${HOME} rm --cached -- ${FILE}".`]);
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
