import { describe, expect, it } from 'vitest';
import type { AttachedEnd } from '../../src/core/deps.js';
import { stripScript } from '../../src/launch/argv.js';
import { runHomeTrust } from '../../src/launch/home-trust.js';
import { STATE_GITIGNORE, ignoresLine } from '../../src/state/files.js';
import { createFakeDeps, withFailingWrites } from '../helpers/fake-deps.js';

const HOME = '/work/node path';
const STATE = `${HOME}/.factory`;
const RUNTIME = `${STATE}/state`;
const RECORD = `${RUNTIME}/home-trust-done`;
const AGENT = 'test-agent';
const REMEDY = `Run "${AGENT}" once in ${HOME} and answer yes there if you trust the folder.`;
const EXIT_OK = { kind: 'code', code: 0 } as const;

const make = (stdinIsTTY = true, stdoutIsTTY = true, end: AttachedEnd = EXIT_OK) => {
  const deps = createFakeDeps({ stdinIsTTY, stdoutIsTTY, runAttached: () => end });
  deps.seedDir(STATE);
  return deps;
};

describe('the home trust step', () => {
  it('does nothing when its record is present, even with no terminal', async () => {
    const deps = make(false, false);
    deps.seed(RECORD, '0\n');
    await runHomeTrust(deps, HOME, AGENT);
    expect(deps.attached).toEqual([]);
    expect(deps.written).toEqual([]);
    expect(deps.warned).toEqual([]);
  });

  it.each([[false, true], [true, false], [false, false]])(
    'warns without a run when stdin is a terminal: %s, stdout is a terminal: %s', async (stdin, stdout) => {
      const deps = make(stdin, stdout);
      await runHomeTrust(deps, HOME, AGENT);
      expect(deps.attached).toEqual([]);
      expect(deps.warned).toEqual([REMEDY]);
      expect(deps.files.has(RECORD)).toBe(false);
    },
  );

  it('prints the notice first and records an exit code of zero in a private local file', async () => {
    const deps = make();
    await runHomeTrust({ ...deps, runAttached: (command, args, options) => {
      expect(deps.written).toHaveLength(1);
      expect(deps.written[0]).toContain(HOME);
      expect(deps.written[0]).toContain('Answer in this terminal. Factory does not answer.');
      expect(deps.written[0]).toContain('Your SessionStart hooks and MCP servers run once.');
      expect(deps.files.has(RECORD)).toBe(false);
      return deps.runAttached(command, args, options);
    } }, HOME, AGENT);
    expect(deps.attached).toEqual([{
      command: '/bin/sh', args: ['-c', stripScript, 'factory-launch', 'env', '-u', 'ANTHROPIC_BASE_URL', AGENT, '/exit'], options: { cwd: HOME },
    }]);
    expect(deps.files.get(RECORD)).toBe('0\n');
    expect(deps.modes.get(RECORD)).toBe(0o600);
    expect(deps.warned).toEqual([]);
    expect(ignoresLine(STATE_GITIGNORE, `${RUNTIME.slice(STATE.length + 1)}/`)).toBe(true);
  });

  it.each([
    { kind: 'code', code: 1 },
    { kind: 'spawn', code: 'ENOENT' },
    { kind: 'signal', signal: 'SIGTERM', number: 15 },
  ] as const)('warns and leaves no record when the run ends with $kind', async (end) => {
    const deps = make(true, true, end);
    await runHomeTrust(deps, HOME, AGENT);
    expect(deps.attached).toHaveLength(1);
    expect(deps.files.has(RECORD)).toBe(false);
    expect(deps.warned).toEqual([REMEDY]);
  });

  it('warns if it cannot save the result', async () => {
    const deps = make();
    await runHomeTrust(withFailingWrites(deps, (path) => path === RECORD), HOME, AGENT);
    expect(deps.attached).toHaveLength(1);
    expect(deps.files.has(RECORD)).toBe(false);
    expect(deps.warned).toEqual([REMEDY]);
  });

  it('does not use a link to the folder that holds the record', async () => {
    const deps = createFakeDeps({ stdinIsTTY: true, stdoutIsTTY: true, links: { [RUNTIME]: '/elsewhere' } });
    deps.seedDir(STATE);
    deps.seed('/elsewhere/home-trust-done', '0\n');
    await runHomeTrust(deps, HOME, AGENT);
    expect(deps.attached).toEqual([]);
    expect(deps.warned).toEqual([REMEDY]);
  });
});
