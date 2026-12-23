import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import type { Deps } from '../../src/core/deps.js';
import { checkRemoteVisibility, remoteVisibilityMessage } from '../../src/core/remote-visibility.js';
import { ok } from '../../src/core/result.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, exited } from '../helpers/fake-deps.js';
import { withoutStateWords } from '../helpers/git-fake.js';

const layout = layoutOf('/node');
const URL = 'https://example.test/team/store.git';
const PUSH = 'https://example.test/team/mirror.git';
const PROBE = '/info/refs?service=git-upload-pack';

type Addresses = string | readonly string[];
const setup = (remotes: Record<string, readonly [Addresses, Addresses]> = { origin: [URL, URL] },
  fetch: (url: string) => Awaited<ReturnType<Deps['fetch']>> = () => ok({ status: 403 })) => {
  const deps = createFakeDeps({ run: ({ args }) => {
    const [, , command, subcommand, ...words] = withoutStateWords(args);
    if (command !== 'remote') return exited(128);
    if (subcommand === undefined) return exited(0, Object.keys(remotes).map((name) => `${name}\n`).join(''));
    const pair = remotes[words.at(-1) ?? ''];
    if (pair === undefined) return exited(2);
    const entry = pair[words.includes('--push') ? 1 : 0];
    const addresses = typeof entry === 'string' ? [entry] : entry;
    return exited(0, (words.includes('--all') ? addresses : addresses.slice(0, 1)).map((url) => `${url}\n`).join(''));
  }, fetch });
  deps.seedDir(layout.runtimeDir);
  return deps;
};

const check = (deps: Deps, mode?: 'cached' | 'fresh') => checkRemoteVisibility(deps, layout, mode);

describe('check the remote of the state store', () => {
  it('passes when the state repo has no remote', async () => {
    const deps = setup({});
    expect(await check(deps)).toBe('no-remote');
    expect(deps.fetched).toEqual([]);
  });

  it('checks all fetch and push addresses and refuses the page if any returns 200', async () => {
    const deps = setup({ origin: ['https://sample-user:sample-pass@example.test/team/store.git?other=value#mark', [URL, PUSH]],
      backup: ['git@github.com:team/store.git', 'ssh://git@github.com/team/mirror.git'] },
    (url) => ok({ status: url === PUSH + PROBE ? 200 : 404 }));
    expect(await check(deps)).toBe('public');
    expect(deps.fetched.sort()).toEqual([PUSH + PROBE, URL + PROBE,
      'https://github.com/team/mirror.git' + PROBE, 'https://github.com/team/store.git' + PROBE]);
    expect(remoteVisibilityMessage('public')).toBe('The state remote can be read without a sign-in.');
  });

  it.each([[200, 'public'], [401, 'not-readable'], [403, 'not-readable'], [404, 'not-readable'],
    [301, 'not-checked'], [500, 'not-checked'], [null, 'not-checked']] as const)(
    'reports status %s as %s', async (status, expected) => {
      const deps = setup(undefined, () => status === null ? failure('no answer') : ok({ status }));
      expect(await check(deps)).toBe(expected);
      expect(deps.fetched).toEqual([URL + PROBE]);
    },
  );

  it.each(['git@example.test:team/store.git', 'https:example.test/team/store.git'])(
    'does not call an unsupported or malformed address: %s', async (address) => {
      const deps = setup({ origin: [address, PUSH] });
      expect(await check(deps)).toBe('not-checked');
      expect(deps.fetched).toEqual([PUSH + PROBE]);
      expect(remoteVisibilityMessage('not-checked')).toBe('The state remote could not be checked.');
    },
  );

  it('uses the saved check for one day, but always checks again in fresh mode', async () => {
    const deps = setup();
    expect(await check(deps)).toBe('not-readable');
    expect(await check(deps)).toBe('not-readable');
    expect(deps.fetched).toHaveLength(1);
    expect(await check(deps, 'fresh')).toBe('not-readable');
    expect(deps.fetched).toHaveLength(2);
    await deps.sleep(86_400_000);
    expect(await check(deps)).toBe('not-readable');
    expect(deps.fetched).toHaveLength(3);
  });

  it('makes a fresh check without a cache file write', async () => {
    const deps = setup();
    const files = [...deps.files];
    expect(await check(deps, 'fresh')).toBe('not-readable');
    expect(deps.fetched).toEqual([URL + PROBE]);
    expect([...deps.files]).toEqual(files);
  });

  it('checks again when only a push address changes', async () => {
    const remotes: Record<string, readonly [string, string]> = { origin: [URL, URL] };
    const deps = setup(remotes, (url) => ok({ status: url === PUSH + PROBE ? 200 : 403 }));
    expect(await check(deps)).toBe('not-readable');
    remotes.origin = [URL, PUSH];
    expect(await check(deps)).toBe('public');
  });

  it.each([[200, 'public'], [404, 'not-checked']] as const)(
    'ends both probes after two seconds and retains a public result: %s', async (status, expected) => {
      vi.useFakeTimers();
      try {
        const deps = setup({ origin: [URL, PUSH] }, () => ok({ status }));
        const done = check({ ...deps, fetch: async (url, timeoutMs) => {
          const result = await deps.fetch(url, timeoutMs);
          return url === PUSH + PROBE ? new Promise(() => {}) : result;
        } });
        let answer: Awaited<typeof done> | undefined = undefined;
        void done.then((value) => { answer = value; });
        await vi.advanceTimersByTimeAsync(1999);
        expect(deps.fetched).toEqual([URL + PROBE, PUSH + PROBE]);
        expect(answer).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(answer).toBe(expected);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
