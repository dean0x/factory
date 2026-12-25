import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/cli/errors.js';
import { typeText } from '../../src/comms/typing.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { tmuxSocketOf } from './harness.js';
import { hasTmux, TYPING_AGENT, useLab } from './lifecycle-lab.js';

if (!hasTmux) console.warn('comms-typing.test.ts is skipped: tmux 3.0 or newer is not installed.');

const lab = useLab();
const AGAIN = 'Then try again.';

const start = async () => {
  const socket = ['-S', tmuxSocketOf(lab.box.root)];
  const tmux = (args: readonly string[]) => lab.tmux([...socket, ...args]);
  const started = await lab.tmux(['new-session', '-d', '-P', '-F', '#{pane_id}', '-c', lab.outDir,
    '-e', `FACTORY_TEST_OUT=${lab.outDir}`, '--', process.execPath, TYPING_AGENT, ';',
    'set-option', '-g', 'remain-on-exit', 'on']);
  expect(started.code, started.stderr).toBe(0);
  const pane = started.stdout.trim();
  await lab.waitForFile('agent-ready').catch(async (error: unknown) => {
    const screen = await tmux(['capture-pane', '-p', '-t', pane]);
    throw new Error(`The fake agent did not start. ${screen.stdout.trim() || screen.stderr}`, { cause: error });
  });
  const base = createNodeDeps();
  const deps: typeof base = { ...base, run: (command, args, options) => base.run(command, [...socket, ...args], options) };
  return { deps, pane, tmux };
};

const expectNoBuffers = async (tmux: Awaited<ReturnType<typeof start>>['tmux']) => {
  const listed = await tmux(['list-buffers']);
  expect(listed.code, listed.stderr).toBe(0);
  expect(listed.stdout).toBe('');
};

describe.skipIf(!hasTmux)('the typing entry in a real pane', () => {
  it.each([
    ['28 characters', 'a'.repeat(28)], ['64 characters', 'b'.repeat(64)], ['4,000 characters', 'c'.repeat(4_000)],
    ['non-ASCII text', 'Été à Montréal, 日本語 🌳'], ['a final semicolon', 'This text has a semicolon;'],
    ['text that names a tmux command', 'Keep this text as given ; kill-server'],
  ])('submits %s whole and once and leaves no buffer', async (_name, input) => {
    const { deps, pane, tmux } = await start();
    const typed = await typeText(deps, pane, input, AGAIN, { rebind: async () => ok(undefined) });
    expect(typed).toMatchObject({ kind: 'typed' });
    expect((await lab.waitForFile('typed')) === `${JSON.stringify(input)}\n`).toBe(true);
    await expectNoBuffers(tmux);
  });

  it('keeps the draft and the other buffer when the second check refuses', async () => {
    const { deps, pane, tmux } = await start();
    expect((await tmux(['set-buffer', '-b', 'other', 'Keep this buffer'])).code).toBe(0);
    const buffers = await tmux(['list-buffers']);
    expect(buffers.code, buffers.stderr).toBe(0);
    expect(buffers.stdout).not.toBe('');
    const draft = await tmux(['send-keys', '-t', pane, '-l', '--', 'Draft']);
    expect(draft.code, draft.stderr).toBe(0);
    const refused = await typeText(deps, pane, 'Do not type this', AGAIN, { rebind: async () => {
      expect(await tmux(['list-buffers'])).toMatchObject({ code: 0, stdout: buffers.stdout });
      return failure('target changed');
    } });
    const enter = await tmux(['send-keys', '-t', pane, 'Enter']);
    expect(enter.code, enter.stderr).toBe(0);
    expect(await lab.waitForFile('typed')).toBe('"Draft"\n');
    expect(await tmux(['list-buffers'])).toMatchObject({ code: 0, stdout: buffers.stdout });
    expect(refused).toMatchObject({ kind: 'not-typed', error: { message: 'target changed' } });
  });

  it('submits no text or Enter when the load fails', async () => {
    const { deps, pane, tmux } = await start();
    const run: typeof deps.run = async (command, args, options) => {
      if (args[0] === 'load-buffer') {
        return deps.run(command, [...args.slice(0, 3), join(lab.outDir, 'missing'), ...args.slice(4)], options);
      }
      if (args[0] === 'delete-buffer') {
        // Submit the draft before clean-up can erase it. The failed chain must leave it empty.
        expect(await tmux(['send-keys', '-t', pane, '-l', '--', 'Probe', ';', 'send-keys', '-t', pane, 'Enter']))
          .toMatchObject({ code: 0 });
      }
      return deps.run(command, args, options);
    };
    const typed = await typeText({ ...deps, run }, pane, 'Do not type this', AGAIN, { rebind: async () => ok(undefined) });
    expect(typed).toMatchObject({ kind: 'unconfirmed', error: { message: expect.stringContaining('was cleared, with any draft in it') } });
    expect(await lab.waitForFile('typed')).toBe('"Probe"\n');
    await expectNoBuffers(tmux);
  });
});
