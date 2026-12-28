import { expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { createFakeDeps, exited } from '../helpers/fake-deps.js';
import { captureSink } from '../helpers/sink.js';

it.each([
  ['é'.repeat(524_289), 'cannot read stdin: larger than 1048576 bytes'],
  [' \t\n', 'the text to type is empty'],
])('refuses the whole input before it saves or types anything, case %#', async (stdin, reason) => {
  const deps = createFakeDeps({ stdin });
  const sink = captureSink();
  expect(await runCli(['send', 'session', '--file', '-', '--compact'], deps, sink)).toBe(2);
  expect(sink.out.join('')).toBe(`NOT SENT session: ${reason}\n`);
  expect(deps.calls).toEqual([]);
  expect([...deps.files]).toEqual([]);
});

it('keeps an old file on a name collision and saves each new task separately', async () => {
  const dir = '/placeholder/user/.local/state/factory/tasks';
  const old = `${dir}/task-00000000000000000000000000000001.txt`;
  const deps = createFakeDeps({ env: { HOME: '/placeholder/user' }, run: ({ command }) =>
    command === 'claude' ? exited(0, '[{"kind":"interactive","pid":4101,"cwd":"/placeholder/project","sessionId":"s","name":"outside","status":"idle"}]')
      : command === 'ps' ? exited(0, '4101 1 S+') : exited(0, '%1|4101|0|'),
  });
  deps.seed(old, 'Old task');
  for (const text of ['!New task one', '!New task two']) {
    await runCli(['send', 'outside', text], deps, captureSink());
  }
  expect(deps.files.get(old)).toBe('Old task');
  expect([...deps.files].filter(([name]) => name.startsWith(`${dir}/`) && name !== old).map(([, contents]) => contents))
    .toEqual(['!New task one', '!New task two']);
});
