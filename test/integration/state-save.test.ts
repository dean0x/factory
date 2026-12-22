import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNodeDeps } from '../../src/core/node-deps.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { stateLock } from '../../src/names.js';
import { withStateLock } from '../../src/state/state-lock.js';
import { makeSandbox, removeOpenSandboxes, type Sandbox } from './harness.js';

let box: Sandbox;
let deps: Deps;
let stateDir: string;
let locksDir: string;

beforeEach(async () => {
  box = await makeSandbox();
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']) {
    vi.stubEnv(name, box.env[name]);
  }
  stateDir = join(box.root, '.factory');
  locksDir = join(stateDir, 'locks');
  await mkdir(stateDir);
  deps = createNodeDeps();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await box.remove();
});
afterAll(removeOpenSandboxes);

it('proves the state lock until another command takes it', async () => {
  const lockPath = join(locksDir, stateLock.name + stateLock.lock.suffix);
  await withStateLock(deps, { stateDir, locksDir }, async (check) => {
    expect(await check()).toEqual(ok(undefined));
    await writeFile(lockPath, 'another token\n');
    expect(await check()).toMatchObject({ ok: false, error: { message: expect.stringContaining('Another factory command') } });
    return ok(undefined);
  });
  expect(await readFile(lockPath, 'utf8')).toBe('another token\n');
});
