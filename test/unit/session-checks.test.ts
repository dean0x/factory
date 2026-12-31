import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, type CliError, type CliResult } from '../../src/cli/errors.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import { dirs, hookNames, localSettingsFile, maxFileBytes } from '../../src/names.js';
import {
  readHookSettings,
  readLiveCoordinator,
  requireOwnHooks,
} from '../../src/workers/session-checks.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';
import { psPanes } from '../helpers/ps-fake.js';
import { seedOwnHooks } from '../helpers/role-delivery.js';

const NOW = new Date('2030-01-02T03:04:05.678Z');

const errorOf = <T>(result: CliResult<T>): CliError => {
  if (result.ok) throw new Error('expected a refusal, but the check passed');
  return result.error;
};

const codeOf = <T>(result: CliResult<T>): number => exitCodeOf[errorOf(result).kind];

const valueOf = <T>(result: CliResult<T>): T => {
  if (!result.ok) throw new Error(`the check failed: ${result.error.message}`);
  return result.value;
};

describe('the hook settings of a session folder', () => {
  const FOLDER = '/h/node/work-copies/web/alpha';
  const FILE = join(FOLDER, dirs.claude, localSettingsFile);
  const request = { folder: FOLDER, then: 'restart alpha' };
  const make = (more: Parameters<typeof createFakeDeps>[0] = {}): FakeDeps => createFakeDeps({ now: NOW, ...more });

  const withoutEvent = (event: string): string =>
    JSON.stringify({ hooks: Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== event)) });

  it('passes settings that hold the command of every event', async () => {
    const deps = make();
    deps.seed(FILE, JSON.stringify(ownSettingsEntries));
    expect((await requireOwnHooks(deps, request)).ok).toBe(true);
  });

  it('settings that turn every hook off are exit 3 before the missing events, and name the file, the key and the step for the worker', async () => {
    const deps = make();
    for (const settings of [{ ...ownSettingsEntries, disableAllHooks: true }, { disableAllHooks: true }]) {
      deps.seed(FILE, JSON.stringify(settings));
      const error = errorOf(await requireOwnHooks(deps, { ...request, worker: 'alpha' }));
      expect(exitCodeOf[error.kind]).toBe(3);
      expect(error.message).toBe(`cannot tell what the session does: disableAllHooks is true in ${FILE}, so Claude Code runs no hook`);
      expect(error.hint).toBe(
        `Remove disableAllHooks from ${FILE}. When the worker waits at its prompt, end its pane. Then run "factory worker resume alpha".`);
    }
  });

  it('names factory reboot for settings of the coordinator that turn every hook off', async () => {
    const deps = make();
    deps.seed(FILE, JSON.stringify({ ...ownSettingsEntries, disableAllHooks: true }));
    expect(errorOf(await requireOwnHooks(deps, request)).hint).toBe(
      `Remove disableAllHooks from ${FILE}. Then run "factory reboot" outside the tmux session.`);
  });

  it.each(hookNames.events)('settings without the event %s are exit 3, and the refusal names the event', async (event) => {
    const deps = make();
    deps.seed(FILE, withoutEvent(event));
    const error = errorOf(await requireOwnHooks(deps, request));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(event);
  });

  it('the remedy is factory upgrade, then the command that starts the session again', async () => {
    const deps = make();
    deps.seed(FILE, withoutEvent('Notification'));
    const error = errorOf(await requireOwnHooks(deps, request));
    expect(error.hint).toContain('factory upgrade');
    expect(error.hint).toContain('factory restart alpha');
  });

  it('a Notification group with another matcher counts as missing', async () => {
    const deps = make();
    const hooks = { ...ownSettingsEntries.hooks, Notification: [{ matcher: 'idle_prompt', hooks: ownSettingsEntries.hooks['Notification']?.[0]?.hooks ?? [] }] };
    deps.seed(FILE, JSON.stringify({ hooks }));
    expect(errorOf(await requireOwnHooks(deps, request)).message).toContain('Notification');
  });

  it.each([
    ['a file that is not JSON', 'not json'],
    ['a file that is a list', '[]'],
    ['an object with no hooks', '{}'],
    ['a hooks value that is a list', '{"hooks": []}'],
    ['an event whose value is not a list', '{"hooks": {"Stop": "x"}}'],
  ])('%s is exit 3', async (_name, text) => {
    const deps = make();
    deps.seed(FILE, text);
    expect(codeOf(await requireOwnHooks(deps, request))).toBe(3);
  });

  it('a missing settings file is exit 3', async () => {
    expect(codeOf(await requireOwnHooks(make(), request))).toBe(3);
  });

  it('a settings file above 1 MiB is exit 3', async () => {
    const deps = make();
    deps.seed(FILE, ' '.repeat(maxFileBytes + 1));
    expect(codeOf(await requireOwnHooks(deps, request))).toBe(3);
  });

  it.each([false, true])('reads the explicit idle compaction value %s without a write', async (idleCompaction) => {
    const deps = make();
    deps.seed(FILE, JSON.stringify({ ...ownSettingsEntries, idleCompaction }));
    const before = new Map(deps.files);
    expect(valueOf(await readHookSettings(deps, FOLDER))).toMatchObject({ state: 'plain', idleCompaction, hasOwnHook: true, missing: [] });
    expect(deps.files).toEqual(before);
  });

  it.each([undefined, 'false', 0, null, {}, []])('reads an absent or non-boolean idle value as null: %s', async (idleCompaction) => {
    const deps = make();
    deps.seed(FILE, JSON.stringify({ ...ownSettingsEntries, idleCompaction }));
    expect(valueOf(await readHookSettings(deps, FOLDER))).toMatchObject({ state: 'plain', idleCompaction: null, hasOwnHook: true });
  });

  it.each([
    'not json',
    '[]',
    'null',
    '{"hooks": []}',
    '{"hooks": {"Stop": "x"}}',
    ' '.repeat(maxFileBytes + 1),
  ])('keeps an unreadable shape separate from parsed settings (case %#)', async (text) => {
    const deps = make();
    deps.seed(FILE, text);
    expect(valueOf(await readHookSettings(deps, FOLDER))).toEqual({ state: 'not-parsed', file: FILE });
    const refusal = errorOf(await requireOwnHooks(deps, request));
    expect(exitCodeOf[refusal.kind]).toBe(3);
    expect(refusal.message).toContain(`lack the events: ${hookNames.events.join(', ')}`);
  });

  it.each(['{}', '{"hooks": {}}'])('reads settings with no own hook as plain: %s', async (text) => {
    const deps = make();
    deps.seed(FILE, text);
    expect(valueOf(await readHookSettings(deps, FOLDER))).toMatchObject({ state: 'plain', idleCompaction: null, hasOwnHook: false });
  });

  it('reads an absent file as plain with no own hook', async () => {
    expect(valueOf(await readHookSettings(make(), FOLDER))).toMatchObject({ state: 'plain', idleCompaction: null, hasOwnHook: false });
  });
});

describe('the live check of a session whose line is lost', () => {
  const HOME = '/h/node';
  const SESSION = '0b6c1f9e-2d3a-4b5c-8d7e-9f0a1b2c3d4e';

  it('gives an unknown state for an empty line, also when the pointer is good', async () => {
    const deps = createFakeDeps({ run: psPanes() });
    seedOwnHooks(deps, layoutOf(HOME).coordinatorDir);
    deps.seed(layoutOf(HOME).coordinatorLastSessionFile, `${SESSION}\n`);
    deps.seed(`${layoutOf(HOME).heartbeatDir}/${SESSION}`, '');
    expect(valueOf(await readLiveCoordinator(deps, HOME, 4242))).toEqual({
      state: 'unknown',
      reason: expect.stringContaining('the last-seen line is not valid'),
    });
  });
});
