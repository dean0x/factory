import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { checkProxyHealth, healthUrl, isLoopbackProxy, parseProxyUrl, proxyLabel } from '../../src/safety/proxy.js';
import { hideTokenKey, pathHasToken } from '../../src/safety/secrets.js';
import { FAKE_GITHUB_OAUTH_TOKEN, FAKE_GITHUB_TOKEN, FAKE_GOOGLE_API_KEY } from '../helpers/fake-secret.js';

describe('hideTokenKey', () => {
  it.each([
    ['an Anthropic key', 'sk-ant-api03-abcdefghijklmnop'],
    ['a GitHub personal token', FAKE_GITHUB_TOKEN],
    ['a GitHub OAuth token', FAKE_GITHUB_OAUTH_TOKEN],
    ['a GitHub fine-grained token', 'github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuv'],
    ['a Slack bot token', 'xoxb-1234567890-abcdefghij'],
    ['a Slack app token', 'xoxa-1234567890-abcdefghij'],
    ['a Slack user token', 'xoxp-1234567890-abcdefghij'],
    ['an AWS access key id', 'AKIAIOSFODNN7EXAMPLE'],
    ['a Google API key', FAKE_GOOGLE_API_KEY],
    ['a 40 character hex string', 'da39a3ee5e6b4b0d3255bfef95601890afd80709'],
    ['a long base64 string', 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY12'],
    ['a token inside a URL', `http://127.0.0.1:8787/${FAKE_GITHUB_TOKEN}`],
    ['a base64url string', 'Zm9vYmFyQmF6X3F1eC1URVNUMDEyMzQ1Njc4OWFiY2RlZg'],
  ])('hides %s', (_name, text) => {
    expect(hideTokenKey(text)).toBe('<key>');
  });

  it.each([
    ['a slug', 'acme-web'],
    ['a prefix alone', 'sk-ant-'],
    ['AKIA alone', 'AKIA'],
    ['AIza alone', 'AIza'],
    ['a Google key prefix with 34 characters', FAKE_GOOGLE_API_KEY.slice(0, -1)],
    ['a plain URL', 'http://127.0.0.1:8787/health'],
    ['a relative path', '../some/long/folder/name/with/many/parts/of/a/path'],
    ['a long lower case branch name with digits', 'fix-the-thing-that-broke-in-release-2024-10-04-again-and-again'],
    ['a sentence', 'The quick brown fox jumps over the lazy dog and keeps running'],
    ['a short hex string', 'da39a3ee'],
    ['a command', 'npm run lint && npm test -- --coverage'],
    ['a name', 'Test Owner'],
    ['an empty string', ''],
  ])('gives %s as it is', (_name, text) => {
    expect(hideTokenKey(text)).toBe(text);
  });

  it('gives the index of a list as text', () => {
    expect(hideTokenKey(3)).toBe('3');
  });
});

describe('pathHasToken', () => {
  const random = 'k7Qz2Lm9Xw4Rt8Vb3Nc6Hj1Pf5Gd0Ys7Ua2Ke9Wq4Zx1';

  it.each([
    ['a random part after a part with a hyphen', `team-share/links/${random}`],
    ['a random part with a hyphen and an underscore', `links/${random.slice(0, 20)}-${random.slice(20, 34)}_${random.slice(34)}/show`],
    ['a random part before the file type', `keys/${random}.txt`],
    ['a known prefix', `docs/${FAKE_GITHUB_TOKEN}/plan.md`],
    ['a hex run', `docs/${'a1b2c3d4e5'.repeat(4)}.md`],
  ])('is true for %s', (_name, path) => {
    expect(pathHasToken(path)).toBe(true);
  });

  it.each([
    ['a long path with mixed names', 'Documents/Reports/2025/Quarter4/FinalVersion/summary.md'],
    ['a long path with a hyphen', 'Work-Files/Project2024/DesignNotes2/PlanForReview.md'],
    ['a long title with hyphens', 'notes/Design-Notes-For-The-2025-Release-Of-The-Platform.md'],
    ['a long name of joined words', 'notes/QuarterlyFinancialReportForTheYear2025Final.md'],
    ['joined words between underscores', 'notes/MeetingNotes_ProductReview2025Q4Planning_Final.md'],
    ['a title with a page ID', 'Team-Meeting-Notes-0a1b2c3d4e5f60718293a4b5c6d7e8f9'],
    ['a random part below the length', `links/${random.slice(0, 39)}`],
  ])('is false for %s', (_name, path) => {
    expect(pathHasToken(path)).toBe(false);
  });
});

describe('proxy label and health URL', () => {
  const parse = (text: string): URL => {
    const parsed = parseProxyUrl(text);
    if (!parsed.ok) throw new Error('bad test URL');
    return parsed.value;
  };

  it('counts only 127.0.0.1, ::1 and localhost as loopback, after the URL parser makes the host plain', () => {
    expect(isLoopbackProxy('http://127.0.0.1:8787')).toBe(true);
    expect(isLoopbackProxy('http://127.1:8787')).toBe(true);
    expect(isLoopbackProxy('http://[::1]:8787')).toBe(true);
    expect(isLoopbackProxy('http://LocalHost:8787')).toBe(true);
    expect(isLoopbackProxy('http://localhost.example.com')).toBe(false);
    expect(isLoopbackProxy('http://10.0.0.5:8787')).toBe(false);
    expect(isLoopbackProxy('not a url')).toBe(false);
  });

  it('shows only the id, the host and the port', () => {
    expect(proxyLabel('local', parse('http://127.0.0.1:8787/v1'))).toBe('local (127.0.0.1:8787)');
    expect(proxyLabel('edge', parse('https://proxy.example.com/v1'))).toBe('edge (proxy.example.com:443)');
    expect(proxyLabel('plain', parse('http://proxy.example.com'))).toBe('plain (proxy.example.com:80)');
  });

  it('joins the path of the base URL and the health path', () => {
    expect(healthUrl(parse('http://127.0.0.1:8787'), '/health')).toBe('http://127.0.0.1:8787/health');
    expect(healthUrl(parse('http://127.0.0.1:8787/v1/'), '/health')).toBe('http://127.0.0.1:8787/v1/health');
  });
});

describe('checkProxyHealth', () => {
  const deps = createNodeDeps();
  let server: Server;
  let base = '';

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/slow') return;
      response.statusCode = request.url === '/broken' ? 500 : request.url === '/missing' ? 404 : 200;
      response.end('x');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const proxy = (health: string, baseUrl = base) => ({ id: 'local', base_url: baseUrl, health });

  it('is up for a 200 answer and for any answer below 500', async () => {
    expect((await checkProxyHealth(deps, proxy('/health'))).up).toBe(true);
    expect((await checkProxyHealth(deps, proxy('/missing'))).up).toBe(true);
  });

  it('is down for a 500 answer', async () => {
    expect((await checkProxyHealth(deps, proxy('/broken'))).up).toBe(false);
  });

  it('is down when nothing answers in time', async () => {
    expect((await checkProxyHealth(deps, proxy('/slow'), 150)).up).toBe(false);
  });

  it('is down when the port is closed', async () => {
    expect((await checkProxyHealth(deps, proxy('/health', 'http://127.0.0.1:1'), 1000)).up).toBe(false);
  });

  it('returns a label with the id, the host and the port only', async () => {
    const health = await checkProxyHealth(deps, proxy('/health'));
    expect(health.label).toBe(`local (127.0.0.1:${new URL(base).port})`);
  });

  it('is down, with the id as the label, for a base URL that is not valid', async () => {
    expect(await checkProxyHealth(deps, proxy('/health', 'http://user:pass@127.0.0.1:1'))).toEqual({
      up: false,
      label: 'local',
    });
  });
});
