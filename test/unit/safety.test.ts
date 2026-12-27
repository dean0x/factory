import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { checkProxyHealth, healthUrl, isLoopbackProxy, parseProxyUrl, proxyLabel } from '../../src/safety/proxy.js';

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
