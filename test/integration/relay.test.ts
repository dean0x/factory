import { readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInTerminal, scriptGate } from './fake-terminal.js';
import { DIST, tmuxSocketOf } from './harness.js';
import { hasTmux, LIFECYCLE_CASE_MS, SESSIONS, useLab } from './lifecycle-lab.js';

const gate = scriptGate();
if (!hasTmux) console.warn('relay.test.ts is skipped: tmux 3.0 or newer is not installed.');
if (gate === 'skip') console.warn('relay.test.ts is skipped: the program script is not installed.');

const lab = useLab();
const board = ['board:', '  states: [open, doing, done]', '  in_progress: doing', '  closed: done', ''].join('\n');
const typed = (id: 'alpha' | 'beta'): string => join(lab.outDir, `typed-${id}`);

const prepareRequest = async () => {
  for (const id of ['alpha', 'beta'] as const) {
    await writeFile(join(lab.outDir, `relay-input-${id}`), `${SESSIONS[id]}\n`);
  }
  await lab.node({ sessions: ['demo'] });
  // The pane start time has whole seconds. Give the lab settings a clearly earlier time.
  await utimes(join(lab.box.node, 'work-copies', 'web', 'alpha', '.claude', 'settings.local.json'), 1, 1);
  const config = join(lab.box.node, 'factory.yaml');
  await writeFile(config, `${(await readFile(config, 'utf8')).trimEnd()}\n${board}`);

  const caller = { TMUX_PANE: await lab.coordinatorPane(), FACTORY_SESSION: 'demo' };
  expect(caller.TMUX_PANE).toMatch(/^%\d+$/);
  const asked = await lab.factory('request', [
    'add', '--title', 'Pick', '--question', 'Which?', '--option', 'a=Yes', '--option', 'b=No',
  ], caller);
  expect(asked.code, asked.stderr).toBe(0);
  return caller;
};

const relayArgs = ['relay', 'alpha', '--decision', 'D-1'] as const;

describe.skipIf(!hasTmux)('factory worker relay (built binary, separate tmux server)', () => {
  it.runIf(gate === 'fail')('needs the program script in CI', () => {
    throw new Error('the program script is not installed, and the tests run with CI set');
  });

  it.skipIf(gate !== 'run')('replaces the draft with one exact line in the target worker only', async () => {
    const caller = await prepareRequest();
    const answered = await runInTerminal(lab.box, [process.execPath, DIST, 'decide', 'D-1', 'a', '--home', lab.box.node], {
      exchanges: [{ prompt: /Record the answer a for D-1\? \[y\/N\] $/, answer: 'y' }],
    });
    expect(answered.code, answered.screen).toBe(0);
    // Use an idle event after startup, outside the whole-second resolution of the process age.
    const idle = await lab.event('alpha', 'Stop');
    expect(idle.code, idle.stderr).toBe(0);

    const alpha = await lab.livePaneOf('alpha');
    expect(alpha).toBeDefined();
    const socket = ['-S', tmuxSocketOf(lab.box.root)];
    const sync = [...socket, 'set-window-option', '-t', alpha?.pane ?? '', 'synchronize-panes'];
    expect((await lab.tmux([...sync, 'on'])).code).toBe(0);
    const shared = await lab.factory('worker', relayArgs, caller);
    expect(shared.code, shared.stderr).toBe(4);
    expect(shared.stderr).toContain('synchronize-panes');
    for (const id of ['alpha', 'beta'] as const) {
      await expect(readFile(typed(id), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect((await lab.tmux([...sync, 'off'])).code).toBe(0);
    const draft = await lab.tmux([...socket, 'send-keys', '-t', alpha?.pane ?? '', '-l', '--', 'Draft']);
    expect(draft.code, draft.stderr).toBe(0);

    const relayed = await lab.factory('worker', relayArgs);

    expect(relayed.code, relayed.stderr).toBe(0);
    expect(await readFile(typed('alpha'), 'utf8')).toBe('The request D-1 is closed. Read the answer: factory decide read D-1\n');
    await expect(readFile(typed('beta'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  }, LIFECYCLE_CASE_MS);

  it.skipIf(gate !== 'run')('refuses an open request and sends no line to the target worker', async () => {
    const caller = await prepareRequest();
    await writeFile(typed('alpha'), '');
    const relayed = await lab.factory('worker', relayArgs, caller);

    expect(relayed.code, relayed.stderr).toBe(1);
    expect(relayed.stderr).toContain('request D-1 is still open');
    expect(await readFile(typed('alpha'), 'utf8')).toBe('');
  }, LIFECYCLE_CASE_MS);
});
