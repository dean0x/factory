import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shellWord } from '../../src/core/shell-word.js';
import { hasTmux, SESSIONS, useLab } from './lifecycle-lab.js';

const lab = useLab();

const start = async (status: 'idle' | 'waiting' | 'ended') => {
  const started = await lab.tmux(['new-session', '-d', '-P', '-F', '#{pane_id}|#{pane_pid}', '-c', lab.outDir, '--', '/bin/sleep', '90']);
  expect(started.code, started.stderr).toBe(0);
  const [pane, pid] = started.stdout.trim().split('|');
  const dir = join(lab.box.env['HOME'] ?? '', '.claude', 'projects', lab.outDir.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${SESSIONS.alpha}.jsonl`), `${JSON.stringify({
    type: 'assistant', sessionId: SESSIONS.alpha, timestamp: new Date().toISOString(),
    message: { role: 'assistant', stop_reason: status === 'idle' ? 'end_turn' : 'tool_use', content: [{ type: 'text', text: 'First line.\nSecond line.' }] },
  })}\n`);
  const rows = join(lab.outDir, 'sessions.json');
  await writeFile(rows, JSON.stringify([{
    kind: 'interactive', pid: Number(pid), cwd: lab.outDir, name: 'alpha', sessionId: SESSIONS.alpha,
    status: status === 'ended' ? 'busy' : status, waitingFor: 'approval',
  }]));
  const bin = join(lab.box.root, 'bin');
  const fake = join(bin, 'claude');
  const seen = shellWord(join(lab.outDir, 'listed-once'));
  await writeFile(fake, [
    '#!/bin/sh', 'test "$*" = "agents --json" || exit 1',
    ...(status === 'ended' ? [`if [ -e ${seen} ]; then echo '[]'; exit 0; fi`, `: >${seen}`] : []),
    `cat ${shellWord(rows)}`, '',
  ].join('\n'));
  await chmod(fake, 0o755);
  return { pane, run: (args: readonly string[]) => lab.box.run(args, {
    cwd: lab.outDir, env: { PATH: `${bin}:${lab.box.env['PATH'] ?? ''}` }, limits: { timeout: 28_000, killSignal: 'SIGKILL' },
  }) };
};

describe.skipIf(!hasTmux)('factory watch with a pane in its own server', () => {
  it.each([['idle', 'done'], ['waiting', 'waits'], ['ended', 'ended']] as const)('reports %s with the last answer', async (status, state) => {
    const { pane, run } = await start(status);
    const report = await run(['watch', 'alpha', '--json']);
    expect(report.code, report.stderr).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({ schema: 'factory.watch/v1', result: 'changed', sessions: [
      { name: 'alpha', pane, state, text: 'First line.\nSecond line.', cut: false },
    ] });
  }, 35_000);
});
