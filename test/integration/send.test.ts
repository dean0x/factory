import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shellWord } from '../../src/core/shell-word.js';
import { tmuxSocketOf } from './harness.js';
import { hasTmux, SESSIONS, TYPING_AGENT, useLab } from './lifecycle-lab.js';

if (!hasTmux) console.warn('send.test.ts is skipped: tmux 3.0 or newer is not installed.');

const lab = useLab();
const oldId = SESSIONS.alpha;
const newId = SESSIONS.beta;
const inLab = (name: string) => join(lab.outDir, name);
const tmux = (args: readonly string[]) => lab.tmux(['-S', tmuxSocketOf(lab.box.root), ...args]);

const script = async (path: string, lines: readonly string[]) => {
  await writeFile(path, `${lines.join('\n')}\n`);
  await chmod(path, 0o755);
};

const start = async (endOnList = false, unsent = '') => {
  const out = shellWord(lab.outDir);
  const driver = `${shellWord(process.execPath)} ${shellWord(TYPING_AGENT)}`;
  const paneScript = inLab('pane.sh');
  await script(paneScript, [
    '#!/bin/bash', `cd ${out} || exit 1`, 'export FACTORY_TEST_OUT="$PWD"',
    `FACTORY_TEST_SEND_PID=1 FACTORY_TEST_DRAFT=${shellWord(unsent)} ${driver}`,
    'echo ready > shell-ready',
    'if IFS= read -r -t 2 line; then printf "%s\n" "$line" > shell-input; fi',
    'echo done > shell-done',
  ]);
  const bin = join(lab.box.root, 'bin');
  await script(join(bin, 'claude'), [
    '#!/bin/sh', 'test "$*" = "agents --json" || exit 1', `cd ${out} || exit 1`,
    ...(endOnList ? [
      'read -r pid < agent-pid || exit 1', 'kill -TERM "$pid" || exit 1',
      'for n in 1 2 3 4 5 6 7 8 9 10; do', '  if [ -s shell-ready ]; then break; fi', '  sleep 0.05', 'done',
    ] : []),
    'cat sessions.json',
  ]);
  const started = await lab.tmux(['new-session', '-d', '-P', '-F', '#{pane_id}', '-c', lab.outDir, '--', '/bin/bash', paneScript, ';',
    'set-option', '-g', 'remain-on-exit', 'on']);
  expect(started.code, started.stderr).toBe(0);
  await lab.waitForFile('agent-ready').catch(async (error: unknown) => {
    const screen = await tmux(['capture-pane', '-p', '-t', started.stdout.trim()]);
    throw new Error(`The fake agent did not start. ${screen.stdout.trim() || screen.stderr}`, { cause: error });
  });
  const pid = Number((await lab.waitForFile('agent-pid')).trim());
  const sessionList = (sessionId: string) => writeFile(inLab('sessions.json'), JSON.stringify([
    { kind: 'interactive', pid, cwd: lab.outDir, name: 'a1', status: 'idle', sessionId },
  ]));
  await sessionList(oldId);
  const send = (args: readonly string[]) => lab.box.run(['send', 'a1', ...args], {
    cwd: lab.outDir, env: { PATH: `${bin}:${lab.box.env.PATH ?? ''}` }, limits: { timeout: 15_000, killSignal: 'SIGKILL' },
  });
  return { sessionList, send };
};

const arrival = async (sessionId: string, content: string) => {
  const dir = join(lab.box.env.HOME ?? '', '.claude', 'projects', lab.outDir.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({
    type: 'user', sessionId, timestamp: new Date().toISOString(), message: { role: 'user', content },
  })}\n`);
};

const typed = () => lab.box.read(inLab('typed'));
const sent = { code: 0, stdout: 'SENT a1\n', stderr: '' };

describe.skipIf(!hasTmux)('factory send with a fake agent in a real pane', () => {
  it.each(['A long line. '.repeat(307) + '123456789', 'Keep the final semicolon;'])('submits the whole text once, case %#', async (text) => {
    const { send } = await start();
    const expected = `${JSON.stringify(text)}\n`;
    const writeProof = lab.waitForFile('typed').then(async (input) => {
      if (input === expected) await arrival(oldId, text);
      return input;
    });
    const [, input] = await Promise.all([send([text]).then((result) => expect(result).toEqual(sent)), writeProof]);
    expect(input === expected).toBe(true);
    expect(await typed() === expected).toBe(true);
  });

  it('clears once and submits the text once in the new session', async () => {
    const { send, sessionList } = await start();
    const text = 'Count the new boxes.';
    const output = send([text, '--clear']);
    expect(await lab.waitForFile('typed')).toBe('"/clear"\n');
    await sessionList(newId);
    // Observe a second submit before writing proof to the new transcript.
    const expected = '"/clear"\n"Count the new boxes."\n';
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await typed() === expected) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await typed()).toBe(expected);
    await arrival(newId, text);
    expect(await output).toEqual(sent);
  });

  it('names the draft that the keys delete, with the pane', async () => {
    const { send } = await start(false, 'half a thought');
    const text = 'Count the old boxes.';
    const writeProof = lab.waitForFile('typed').then(async () => arrival(oldId, text));
    const [result] = await Promise.all([send([text]), writeProof]);
    expect(result).toEqual({ ...sent, stdout: expect.stringMatching(/^SENT a1\nDeleted the draft in the input box of %\d+: half a thought\n$/) });
    expect(await typed()).toBe(`${JSON.stringify(text)}\n`);
  });

  it('names a draft that wraps to a second row, whole, as maybe deleted', async () => {
    // 153 characters in a pane of 80 columns: the row ends after a space.
    const unsent = `${'ab '.repeat(51).trim()}c`;
    const { send } = await start(false, unsent);
    const text = 'Count the old boxes.';
    const writeProof = lab.waitForFile('typed').then(async () => arrival(oldId, text));
    const [result] = await Promise.all([send([text]), writeProof]);
    expect(result).toEqual({ ...sent, stdout: expect.stringMatching(/^SENT a1\nThe draft in the input box of %\d+ may be deleted: /) });
    expect(result.stdout.endsWith(`: ${unsent}\n`)).toBe(true);
  });

  it('types nothing when the agent ended and only its shell is in the pane', async () => {
    const { send } = await start(true);
    expect(await send(['echo this must not reach the shell'])).toEqual({
      code: 2, stdout: 'NOT SENT a1: the session has no pane\n', stderr: '',
    });
    await lab.waitForFile('shell-done');
    await expect(lab.box.read(inLab('shell-input'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
