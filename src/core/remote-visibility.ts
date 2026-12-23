import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { decisionRemote, privateFile } from '../names.js';
import type { Deps } from './deps.js';
import { stateRemoteUrls } from './git.js';
import { readPrivateFile } from './private-file.js';
import { requireNoLinks } from './root-paths.js';

export type RemoteVisibility = keyof typeof decisionRemote.messages;
type ProbeResult = Exclude<RemoteVisibility, 'no-remote'>;
const unchecked: ProbeResult = 'not-checked';
const outcomes = ['public', 'not-readable', unchecked] as const;
const CACHE_CAP = 96;

export const remoteVisibilityMessage = (result: RemoteVisibility): string => decisionRemote.messages[result];

const probeUrl = (address: string): string | null => {
  if (/[\s\u0000-\u001f\u007f\\]/u.test(address)) return null;
  const scp = /^(?:[^@/:]+@)?github\.com:([^?#]+)$/i.exec(address)?.[1];
  if (scp === undefined && !/^(?:https?|ssh):\/\/[^/]/i.test(address)) return null;
  let url: URL;
  try {
    url = new URL(scp === undefined ? address : `ssh://github.com/${scp}`);
  } catch {
    return null;
  }
  if (url.protocol === 'ssh:' && ((url.hostname === 'github.com' && ['', '22'].includes(url.port)) ||
    (url.hostname === 'ssh.github.com' && url.port === '443'))) {
    if (!/^\/[\w.-]+\/[\w.-]+\/?$/.test(url.pathname)) return null;
    return `https://github.com${url.pathname.replace(/\/+$/, '')}${decisionRemote.probePath}`;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${decisionRemote.probePath}`;
};

const probe = async (deps: Deps, url: string | null, left: number): Promise<ProbeResult> => {
  if (url === null || left <= 0) return unchecked;
  const result = await deps.fetch(url, left);
  if (!result.ok) return unchecked;
  const { status } = result.value;
  if (status === 200) return 'public';
  return [401, 403, 404].includes(status) ? 'not-readable' : unchecked;
};

interface RemoteLocation {
  readonly stateDir: string;
  readonly runtimeDir: string;
}

/** Call before the state lock. Use fresh mode for a report or repair that must not trust a saved result. */
export const checkRemoteVisibility = async (
  deps: Deps, { stateDir, runtimeDir }: RemoteLocation, mode: 'cached' | 'fresh' = 'cached',
): Promise<RemoteVisibility> => {
  const { timeoutMs, maxAgeMs, cacheFile } = decisionRemote;
  const limit = performance.now() + timeoutMs;
  const remaining = () => Math.max(0, Math.floor(limit - performance.now()));
  let observed: RemoteVisibility = unchecked;
  const work = async (): Promise<RemoteVisibility> => {
    const addresses = await stateRemoteUrls(deps, stateDir, remaining);
    if (addresses.length === 0) return 'no-remote';
    if (remaining() === 0) return unchecked;
    const home = dirname(stateDir);
    const path = join(runtimeDir, cacheFile);
    const key = createHash('sha256').update(JSON.stringify([...new Set(addresses)].sort())).digest('hex');
    if (mode === 'cached' && !addresses.includes(null) && (await requireNoLinks(deps, home, [path])).ok) {
      const saved = await readPrivateFile(deps, path, CACHE_CAP);
      if (saved.ok && saved.value !== null) {
        const age = deps.now().getTime() - saved.value.mtimeMs;
        const result = outcomes.find((outcome) => saved.value?.text === `${key}:${outcome}\n`);
        if (result !== undefined && age >= 0 && age < maxAgeMs && remaining() > 0) return result;
      }
    }
    const urls = new Set(addresses.map((address) => address === null ? null : probeUrl(address)));
    const results = await Promise.all([...urls].map(async (url) => {
      const result = await probe(deps, url, remaining());
      if (result === 'public') observed = result;
      return result;
    }));
    observed = results.includes('public') ? 'public' : results.includes(unchecked) ? unchecked : 'not-readable';
    if (!addresses.includes(null) && remaining() > 0 && (await requireNoLinks(deps, home, [path])).ok &&
      (await deps.fs.mkdirOne(runtimeDir, privateFile.folderMode)).ok && remaining() > 0) {
      await deps.fs.writeTextAtomic(path, `${key}:${observed}\n`, home, privateFile.fileMode);
    }
    return observed;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<RemoteVisibility>((resolve) => {
    timer = setTimeout(() => resolve(observed), timeoutMs);
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
};
