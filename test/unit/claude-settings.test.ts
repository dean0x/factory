import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { failure, type CliResult } from '../../src/cli/errors.js';
import {
  ensureHookSettings,
  holdsOwnHook,
  applySettingsReturn,
  missingHookEvents,
  ownSettingsEntries,
  ownSettingsEntriesFor,
  requireHookTarget,
  planGiveBack,
  planSettingsReturn,
  textAfterUserChange,
  withoutOwnEntries,
  writeGiveBack,
  type HookSettingsOutcome,
  type BeforeFactory,
  type HookSettingsRequest,
  type ReturnPlan,
} from '../../src/core/claude-settings.js';
import { sha256Hex } from '../../src/blocks/managed.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import { commands, hookNames, maxFileBytes } from '../../src/names.js';
import { settleSessionSettings } from '../../src/state/session-settings.js';
import { createFakeDeps, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';

const FOLDER = '/h/factory/coordinator';
const CLAUDE = `${FOLDER}/.claude`;
const FILE = `${CLAUDE}/settings.local.json`;
const USER_HOME = '/u';

/** The entries as they stand in a settings file. The names and the command texts are written out: they are the contract. */
const EXPECTED_ENTRIES = {
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'factory hook SessionStart' }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'factory hook UserPromptSubmit' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'factory hook Stop' }] }],
    PreCompact: [{ hooks: [{ type: 'command', command: 'factory hook PreCompact' }] }],
    Notification: [{ matcher: 'permission_prompt|elicitation_dialog', hooks: [{ type: 'command', command: 'factory hook Notification' }] }],
    PreToolUse: [{ hooks: [{ type: 'command', command: 'factory hook PreToolUse' }] }],
  },
  statusLine: { type: 'command', command: 'factory hook statusline' },
  idleCompaction: false,
};

/** The two events that a settings file of the first release lacks. */
const NEW_EVENTS = ['Notification', 'PreToolUse'];

/** The expected entries without the two new events: the hook settings that an earlier version wrote. */
const FOUR_EVENT_ENTRIES = {
  ...EXPECTED_ENTRIES,
  hooks: Object.fromEntries(Object.entries(EXPECTED_ENTRIES.hooks).filter(([event]) => !NEW_EVENTS.includes(event))),
};

const WRITE_CALLS = ['writeText', 'writeTextExclusive', 'writeTextAtomic', 'rename', 'remove', 'mkdir', 'chmod', 'copyTree', 'removeEmptyDir'];

interface Setup {
  /** The user home of the environment. Null: not set. */
  readonly home?: string | null;
}

const makeDeps = ({ home = USER_HOME }: Setup = {}): FakeDeps => {
  const deps = createFakeDeps({ env: home === null ? {} : { HOME: home } });
  deps.seedDir(FOLDER);
  return deps;
};

/** The same deps, with each call that changes the file system logged as `write:<call>` and each warning as `warn`. */
const logged = <T extends Deps>(deps: T, log: string[]): T => ({
  ...withFsWatch(deps, (method) => {
    if (WRITE_CALLS.includes(method)) log.push(`write:${method}`);
  }),
  warn: (message) => {
    log.push('warn');
    deps.warn(message);
  },
});

const KEPT = '/h/factory/backups/old-settings.json';

const request = (overrides: Partial<HookSettingsRequest> = {}): HookSettingsRequest => ({
  folder: FOLDER,
  home: FOLDER,
  dryRun: false,
  command: commands.start,
  idleCompaction: false,
  keepOld: async () => ok(KEPT),
  ...overrides,
});

const errorOf = <T>(result: CliResult<T>): { kind: string; message: string; hint?: string } => {
  if (result.ok) throw new Error('the call should have failed');
  return result.error;
};

const outcomeOf = (result: CliResult<HookSettingsOutcome>): HookSettingsOutcome => {
  if (!result.ok) throw new Error(`the call failed: ${result.error.message}`);
  return result.value;
};

const snapshot = (deps: FakeDeps): string =>
  JSON.stringify([...deps.files.entries()].sort()) + [...deps.dirs].sort().join(',');

const stored = (deps: FakeDeps): Record<string, unknown> => JSON.parse(deps.files.get(FILE) ?? 'null') as Record<string, unknown>;

const groupsOf = (settings: Record<string, unknown>, event: string): unknown[] =>
  ((settings['hooks'] as Record<string, unknown[]>)[event] ?? []);

describe('the own entries', () => {
  it('are the six hooks, the status line and the idle compaction value false, with the command text written out', () => {
    expect(ownSettingsEntries).toEqual(EXPECTED_ENTRIES);
  });

  it('hold 6 events, and only the Notification group has a matcher: the two dialog types, never idle_prompt', () => {
    expect(Object.keys(ownSettingsEntries.hooks).sort()).toEqual([...hookNames.events].sort());
    expect(hookNames.events).toHaveLength(6);
    const matchers = Object.entries(ownSettingsEntries.hooks).flatMap(([event, groups]) => groups.map((group) => [event, group.matcher] as const));
    expect(matchers.filter(([, matcher]) => matcher !== undefined)).toEqual([['Notification', 'permission_prompt|elicitation_dialog']]);
    expect(ownSettingsEntries.hooks['Notification']?.[0]?.matcher).not.toContain('idle_prompt');
  });

  it('hold the hooks and the status line first, and the idle compaction value last', () => {
    expect(Object.keys(ownSettingsEntries)).toEqual(['hooks', 'statusLine', 'idleCompaction']);
  });

  it('take the idle compaction value from the wanted setting, with the same hooks and status line', () => {
    expect(ownSettingsEntriesFor(true)).toEqual({ ...EXPECTED_ENTRIES, idleCompaction: true });
    expect(ownSettingsEntriesFor(false)).toEqual(EXPECTED_ENTRIES);
  });
});

describe('the events that a settings object lacks', () => {
  const withNotification = (group: unknown): unknown => ({ ...EXPECTED_ENTRIES, hooks: { ...EXPECTED_ENTRIES.hooks, Notification: [group] } });
  const ownNotification = { matcher: 'permission_prompt|elicitation_dialog', hooks: [{ type: 'command', command: 'factory hook Notification' }] };

  it('names the 2 new events for a file with the 4 first events', () => {
    expect(missingHookEvents(FOUR_EVENT_ENTRIES)).toEqual(NEW_EVENTS);
  });

  it('names no event for a current file, also when it holds other keys and other groups', () => {
    expect(missingHookEvents(EXPECTED_ENTRIES)).toEqual([]);
    const other = { model: 'opus', hooks: { ...EXPECTED_ENTRIES.hooks, Stop: [{ hooks: [{ type: 'command', command: 'echo a' }] }, ...EXPECTED_ENTRIES.hooks.Stop] } };
    expect(missingHookEvents(other)).toEqual([]);
  });

  it('counts a Notification group with another matcher, or with no matcher, as missing', () => {
    expect(missingHookEvents(withNotification(ownNotification))).toEqual([]);
    expect(missingHookEvents(withNotification({ ...ownNotification, matcher: 'idle_prompt' }))).toEqual(['Notification']);
    expect(missingHookEvents(withNotification({ ...ownNotification, matcher: 'permission_prompt|elicitation_dialog|idle_prompt' }))).toEqual(['Notification']);
    expect(missingHookEvents(withNotification({ hooks: ownNotification.hooks }))).toEqual(['Notification']);
  });

  it('a matcher on another own event does not make it missing', () => {
    const stop = { matcher: 'x', hooks: EXPECTED_ENTRIES.hooks.Stop[0]?.hooks };
    expect(missingHookEvents({ ...EXPECTED_ENTRIES, hooks: { ...EXPECTED_ENTRIES.hooks, Stop: [stop] } })).toEqual([]);
  });

  const withOwnGroup = (event: string, matcher: string | undefined): unknown => ({
    ...EXPECTED_ENTRIES,
    hooks: {
      ...EXPECTED_ENTRIES.hooks,
      [event]: [{ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command: `factory hook ${event}` }] }],
    },
  });

  it.each([
    ['PreToolUse', 'Bash'],
    ['SessionStart', 'startup'],
    ['PreCompact', 'manual'],
  ])('a %s group with the matcher %j is missing, because Claude Code calls it for some notices only', (event, matcher) => {
    expect(missingHookEvents(withOwnGroup(event, matcher))).toEqual([event]);
  });

  it.each(['PreToolUse', 'SessionStart', 'PreCompact'].flatMap((event) => [[event, ''], [event, '*']] as const))(
    'a %s group with the matcher %j covers every notice, so the event is not missing',
    (event, matcher) => {
      expect(missingHookEvents(withOwnGroup(event, matcher))).toEqual([]);
    },
  );

  it('a matcher on UserPromptSubmit, which Claude Code does not filter by matcher, does not make it missing', () => {
    expect(missingHookEvents(withOwnGroup('UserPromptSubmit', 'x'))).toEqual([]);
  });

  it.each([
    ['no value', undefined],
    ['null', null],
    ['a list', []],
    ['text', 'hooks'],
    ['an object with no hooks', { statusLine: EXPECTED_ENTRIES.statusLine }],
    ['hooks that is not an object', { hooks: [] }],
    ['an event whose value is not a list', { hooks: { ...EXPECTED_ENTRIES.hooks, Stop: 'x' } }],
  ])('fails closed for %s: every event is missing', (_name, settings) => {
    expect(missingHookEvents(settings)).toEqual(hookNames.events);
  });
});

describe('hook settings: the change', () => {
  it('shows the change with the file, then writes it, and asks nothing', async () => {
    const log: string[] = [];
    const deps = makeDeps();
    expect(outcomeOf(await ensureHookSettings(logged(deps, log), request()))).toEqual({ kind: 'written', file: FILE });
    const shown = deps.warned.join('\n');
    expect(shown).toContain(FILE);
    for (const event of hookNames.events) expect(shown).toContain(`factory hook ${event}`);
    expect(shown).toContain('factory hook statusline');
    expect(log[0]).toBe('warn');
    expect(log.slice(1).every((line) => line.startsWith('write:'))).toBe(true);
    expect(log.length).toBeGreaterThan(1);
    expect(stored(deps)).toEqual(EXPECTED_ENTRIES);
    expect(deps.files.get(FILE)?.endsWith('\n')).toBe(true);
  });

  it('keeps every other key, every hook and every permission rule of the user', async () => {
    const deps = makeDeps();
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
    const permissions = { allow: ['Read'], deny: ['Bash(rm *)', 'Edit(//u/notes.md)'], defaultMode: 'plan' };
    deps.seed(
      FILE,
      JSON.stringify({
        model: 'opus',
        permissions,
        hooks: { Stop: [mine], Notification: [{ hooks: [{ type: 'command', command: 'notify' }] }] },
      }),
    );
    expect(outcomeOf(await ensureHookSettings(deps, request()))).toEqual({ kind: 'written', file: FILE });
    const result = stored(deps);
    expect(Object.keys(result).slice(0, 3)).toEqual(['model', 'permissions', 'hooks']);
    expect(result['model']).toBe('opus');
    expect(result['permissions']).toEqual(permissions);
    expect(groupsOf(result, 'Notification')).toEqual([{ hooks: [{ type: 'command', command: 'notify' }] }, EXPECTED_ENTRIES.hooks.Notification[0]]);
    expect(groupsOf(result, 'Stop')).toEqual([mine, EXPECTED_ENTRIES.hooks.Stop[0]]);
    expect(groupsOf(result, 'SessionStart')).toEqual(EXPECTED_ENTRIES.hooks.SessionStart);
    expect(result['statusLine']).toEqual(EXPECTED_ENTRIES.statusLine);
  });

  it('names a status line that it replaces, and the key that keeps the own command', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ statusLine: { type: 'command', command: 'my-line --short' } }));
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    expect(deps.warned.join('\n')).toContain('my-line --short');
    expect(deps.warned.join('\n')).toContain('set session.statusline in factory.local.yaml to its command');
    expect(stored(deps)['statusLine']).toEqual(EXPECTED_ENTRIES.statusLine);
  });

  it('names no replaced status line and no key when the file has no status line', async () => {
    const deps = makeDeps();
    await ensureHookSettings(deps, request());
    expect(deps.warned.join('\n')).not.toContain('session.statusline');
    expect(deps.warned.join('\n')).not.toContain('replace');
  });

  it('shows a status line that is not a command as JSON text, cut to a short length', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ statusLine: { type: 'static', text: 'x'.repeat(500) } }));
    await ensureHookSettings(deps, request());
    expect(deps.warned.join('\n')).toContain('"type":"static"');
    expect(deps.warned.join('\n')).not.toContain('x'.repeat(200));
  });

  it('a file with the 4 first events gets exactly 2 new lines, for Notification with its matcher and for PreToolUse', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify(FOUR_EVENT_ENTRIES));
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ dryRun: true })));
    if (outcome.kind !== 'would-write') throw new Error(`the kind is ${outcome.kind}`);
    expect(outcome.change.split('\n').slice(1)).toEqual([
      '  hooks.Notification: add the command "factory hook Notification" for the matcher "permission_prompt|elicitation_dialog"',
      '  hooks.PreToolUse: add the command "factory hook PreToolUse"',
    ]);
  });

  it('writes the 2 new groups after the 4 that are in place, and changes no other byte of the groups', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ model: 'opus', ...FOUR_EVENT_ENTRIES }));
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    expect(stored(deps)).toEqual({ model: 'opus', ...EXPECTED_ENTRIES });
  });

  it('lists only the entries that are missing, and keeps the groups that hold an own command', async () => {
    const deps = makeDeps();
    const stop = { matcher: 'x', hooks: [{ type: 'command', command: 'echo a' }, { type: 'command', command: 'factory hook Stop' }] };
    deps.seed(
      FILE,
      JSON.stringify({
        hooks: { Stop: [stop], PreCompact: EXPECTED_ENTRIES.hooks.PreCompact },
        statusLine: EXPECTED_ENTRIES.statusLine,
      }),
    );
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    const shown = deps.warned.join('\n');
    expect(shown).toContain('factory hook SessionStart');
    expect(shown).toContain('factory hook UserPromptSubmit');
    expect(shown).not.toContain('factory hook Stop');
    expect(shown).not.toContain('factory hook PreCompact');
    expect(shown).not.toContain('factory hook statusline');
    expect(groupsOf(stored(deps), 'Stop')).toEqual([stop]);
    expect(groupsOf(stored(deps), 'PreCompact')).toEqual(EXPECTED_ENTRIES.hooks.PreCompact);
  });
});

describe('hook settings: the old text before a write that replaces a value of the user', () => {
  const OLD = '{ "statusLine": { "type": "command", "command": "my-line" },\n  "model": "opus" }';

  it('gives the bytes of the file to the keeper before the first write, and names the path and the key', async () => {
    const log: string[] = [];
    const kept: string[] = [];
    const deps = makeDeps();
    deps.seed(FILE, OLD);
    const keepOld = async (text: string): Promise<CliResult<string>> => {
      log.push('keep');
      kept.push(text);
      return ok(KEPT);
    };
    expect(outcomeOf(await ensureHookSettings(logged(deps, log), request({ keepOld })))).toEqual({
      kind: 'written', file: FILE, kept: { path: KEPT, replaced: ['statusLine'] },
    });
    expect(kept).toEqual([OLD]);
    expect(log.slice(0, 2)).toEqual(['warn', 'keep']);
    expect(stored(deps)).toEqual({ model: 'opus', ...EXPECTED_ENTRIES });
  });

  it.each([true, false])('keeps an idle value of %s without a status line when the file has no own hook', async (idle) => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ idleCompaction: idle }));
    expect(outcomeOf(await ensureHookSettings(deps, request({ folderWorker: true, idleCompaction: !idle }))))
      .toMatchObject({ kept: { replaced: ['idleCompaction'] } });
  });

  it.each([true, false])('keeps the status line and idle value %s in the same old text', async (idle) => {
    const deps = makeDeps();
    const old = `${JSON.stringify({ statusLine: { type: 'command', command: 'my-line' }, idleCompaction: idle }, null, 2)}\n`;
    deps.seed(FILE, old);
    const saved: string[] = [];
    const keepOld = async (text: string) => {
      saved.push(text);
      return ok(KEPT);
    };
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ folderWorker: true, idleCompaction: !idle, keepOld })));
    expect(outcome).toMatchObject({ kept: { path: KEPT, replaced: ['statusLine', 'idleCompaction'] } });
    expect(saved).toEqual([old]);
  });

  it('keeps no backup for an idle boolean when the folder already has an own hook', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ ...EXPECTED_ENTRIES, idleCompaction: true }));
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ folderWorker: true })));
    expect(outcome).toEqual({ kind: 'written', file: FILE });
  });

  it('keeps the old text for an idle compaction value that is not a boolean', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ ...EXPECTED_ENTRIES, idleCompaction: 'later' }));
    expect(outcomeOf(await ensureHookSettings(deps, request()))).toMatchObject({ kept: { replaced: ['idleCompaction'] } });
  });

  it.each([
    ['there is no file', null],
    ['the file has another key only', { model: 'opus' }],
    ['the idle compaction value is the other boolean', { ...EXPECTED_ENTRIES, idleCompaction: true }],
  ])('keeps no old text when %s', async (_name, content) => {
    const deps = makeDeps();
    if (content !== null) deps.seed(FILE, JSON.stringify(content));
    let calls = 0;
    const keepOld = async (): Promise<CliResult<string>> => {
      calls += 1;
      return ok(KEPT);
    };
    expect(outcomeOf(await ensureHookSettings(deps, request({ keepOld })))).toEqual({ kind: 'written', file: FILE });
    expect(calls).toBe(0);
  });

  it('keeps a later edit if the file changes during the backup', async () => {
    const deps = makeDeps();
    deps.seed(FILE, OLD);
    const edit = '{"model":"other","permissions":{"deny":["Edit(/notes)"]}}';
    const keepOld = async () => {
      deps.seed(FILE, edit);
      return ok(KEPT);
    };
    const result = await ensureHookSettings(deps, request({ keepOld }));
    expect(errorOf(result).message).toContain('the file changed');
    expect(JSON.stringify(result)).toContain(`A copy of the file is in ${KEPT}.`);
    expect(deps.files.get(FILE)).toBe(edit);
  });

  it('keeps the original bytes when the status line is not UTF-8', async () => {
    const deps = makeDeps();
    deps.seed(FILE, OLD);
    deps.invalidUtf8.add(FILE);
    expect(errorOf(await ensureHookSettings(deps, request())).message).toContain('not valid UTF-8');
    expect(deps.files.get(FILE)).toBe(OLD);
  });

  it.each(['/h/factory/.factory', '/h/factory/.factory/backups'])('writes no backup through the link %s', async (link) => {
    const deps = createFakeDeps({ links: { [link]: '/outside' }, env: { HOME: USER_HOME } });
    deps.seedDir('/outside');
    deps.seedDir('/h/factory/.factory');
    deps.seed(FILE, OLD);
    const before = snapshot(deps);
    const result = await settleSessionSettings(deps, { ...request({ home: '/h/factory' }), workerId: null });
    expect(errorOf(result).message).toContain('is a link');
    expect(snapshot(deps)).toBe(before);
  });

  it('leaves the file as it was when the old text can not be kept', async () => {
    const log: string[] = [];
    const deps = makeDeps();
    deps.seed(FILE, OLD);
    const error = errorOf(await ensureHookSettings(logged(deps, log), request({ keepOld: async () => failure('no space for the backup') })));
    expect(error.message).toBe('no space for the backup');
    expect(deps.files.get(FILE)).toBe(OLD);
    expect(log).toEqual(['warn']);
  });

  it('names the kept text when the write fails after it', async () => {
    const deps = makeDeps();
    deps.seed(FILE, OLD);
    const broken: Deps = { ...deps, fs: { ...deps.fs, rename: async () => failure('disk full') } };
    const result = await ensureHookSettings(broken, request());
    expect(JSON.stringify(result)).toContain(`A copy of the file is in ${KEPT}.`);
    expect(errorOf(result).message).toContain('disk full');
    expect(deps.files.get(FILE)).toBe(OLD);
  });

  it('keeps nothing in a dry run', async () => {
    const deps = makeDeps();
    deps.seed(FILE, OLD);
    const keepOld = async (): Promise<CliResult<string>> => {
      throw new Error('a dry run must not keep a text');
    };
    expect(outcomeOf(await ensureHookSettings(deps, request({ keepOld, dryRun: true }))).kind).toBe('would-write');
  });
});

describe('hook settings: the Edit rules of an older version', () => {
  const HOME = '/srv/node';
  const SESSION = `${HOME}/coordinator`;
  const SESSION_FILE = `${SESSION}/.claude/settings.local.json`;
  const STATE = '/u/.local/state/factory';
  const STORES = ['owner-records.json', 'owner-decisions.json', 'guard-records.json', 'setup-acceptances.json', 'apply-records.json'];
  const OLD_RULES = [
    `Edit(/${HOME}/factory.yaml)`,
    `Edit(/${HOME}/factory.local.yaml)`,
    ...STORES.map((name) => `Edit(/${STATE}/${name})`),
    `Edit(/${SESSION_FILE})`,
  ];

  const settle = async (deps: FakeDeps, permissions: unknown): Promise<{ outcome: HookSettingsOutcome; settings: Record<string, unknown> }> => {
    deps.seedDir(SESSION);
    deps.seed(SESSION_FILE, JSON.stringify({ ...EXPECTED_ENTRIES, permissions }));
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ home: HOME, folder: SESSION })));
    return { outcome, settings: JSON.parse(deps.files.get(SESSION_FILE) ?? 'null') as Record<string, unknown> };
  };

  it('writes no permission rule into a new file', async () => {
    const deps = makeDeps();
    await ensureHookSettings(deps, request());
    expect(stored(deps)).not.toHaveProperty('permissions');
  });

  it('removes each old rule with one line for it, and drops the list and the object that this empties', async () => {
    const deps = makeDeps();
    const { outcome, settings } = await settle(deps, { deny: OLD_RULES });
    expect(outcome).toEqual({ kind: 'written', file: SESSION_FILE });
    expect(settings).toEqual(EXPECTED_ENTRIES);
    const lines = deps.warned.join('\n').split('\n').slice(1).map((line) => line.trim());
    expect(lines).toEqual(OLD_RULES.map((rule) => `permissions.deny: remove ${rule}`));
  });

  it('keeps every rule of the user, in its place, also a rule that differs from an old rule by one character', async () => {
    const near = OLD_RULES.flatMap((rule) => [`${rule.slice(0, -2)})`, rule.replace('Edit(//', 'Edit(/'), rule.replace('Edit', 'Read'), `${rule} `]);
    const mine = ['Bash(rm *)', ...near, 'Edit(//srv/other/factory.yaml)'];
    const { settings } = await settle(makeDeps(), { allow: ['Read'], deny: [mine[0], ...OLD_RULES, ...mine.slice(1)] });
    expect(settings['permissions']).toEqual({ allow: ['Read'], deny: mine });
  });

  it('keeps the permissions object that holds another key', async () => {
    const { settings } = await settle(makeDeps(), { allow: ['Read'], deny: OLD_RULES });
    expect(settings['permissions']).toEqual({ allow: ['Read'] });
  });

  it.each([null, [], 'allow', {}, { deny: [] }, { deny: OLD_RULES[0] }, { deny: [true, { rule: 'x' }] }])(
    'leaves a file with the permissions %j as it is', async (permissions) => {
      const deps = makeDeps();
      deps.seedDir(SESSION);
      const text = JSON.stringify({ ...EXPECTED_ENTRIES, permissions });
      deps.seed(SESSION_FILE, text);
      expect(outcomeOf(await ensureHookSettings(deps, request({ home: HOME, folder: SESSION }))).kind).toBe('in-place');
      expect(deps.files.get(SESSION_FILE)).toBe(text);
    },
  );

  it('removes the rules for the written path and for the real path of each file', async () => {
    const deps = createFakeDeps({ env: { HOME: '/u', XDG_STATE_HOME: '/state-link' }, links: { '/alias': '/real', '/state-link': '/state' } });
    for (const dir of ['/alias/node/coordinator', '/real/node/coordinator', '/state-link/factory', '/state/factory']) deps.seedDir(dir);
    const rulesOf = (home: string, state: string): string[] => [
      `Edit(/${home}/factory.yaml)`, `Edit(/${home}/factory.local.yaml)`, ...STORES.map((name) => `Edit(/${state}/${name})`),
      `Edit(/${home}/coordinator/.claude/settings.local.json)`,
    ];
    const file = '/real/node/coordinator/.claude/settings.local.json';
    const deny = [...rulesOf('/alias/node', '/state-link/factory'), ...rulesOf('/real/node', '/state/factory'), 'Bash(rm *)'];
    // The fake reads through the link, and it looks up the written path as it is: the file needs both paths.
    for (const path of [file, file.replace('/real/', '/alias/')]) deps.seed(path, JSON.stringify({ ...EXPECTED_ENTRIES, permissions: { deny } }));
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ home: '/alias/node', folder: '/alias/node/coordinator', dryRun: true })));
    if (outcome.kind !== 'would-write') throw new Error(`the kind is ${outcome.kind}`);
    expect(outcome.change.split('\n').slice(1).map((line) => line.trim())).toEqual(deny.slice(0, -1).map((rule) => `permissions.deny: remove ${rule}`));
  });

  it('makes no call on the user Claude folder when a store is there', async () => {
    const deps = createFakeDeps({ env: { HOME: '/u', XDG_STATE_HOME: '/u/.claude' } });
    deps.seedDir(SESSION);
    deps.seed(SESSION_FILE, JSON.stringify({ ...EXPECTED_ENTRIES, permissions: { deny: OLD_RULES } }));
    const calls: string[] = [];
    const watched = withFsWatch(deps, (_method, path) => { if (path.startsWith('/u/.claude')) calls.push(path); });
    expect(outcomeOf(await ensureHookSettings(watched, request({ home: HOME, folder: SESSION }))).kind).toBe('written');
    expect(calls).toEqual([]);
  });
});

describe('hook settings: a group of the own command with a narrow matcher', () => {
  it('adds the own full group beside it, and keeps it', async () => {
    const deps = makeDeps();
    const narrow = { matcher: 'Bash', hooks: [{ type: 'command', command: 'factory hook PreToolUse' }] };
    deps.seed(FILE, JSON.stringify({ ...EXPECTED_ENTRIES, hooks: { ...EXPECTED_ENTRIES.hooks, PreToolUse: [narrow] } }));
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    expect(deps.warned.join('\n')).toContain('hooks.PreToolUse: add the command "factory hook PreToolUse"');
    expect(groupsOf(stored(deps), 'PreToolUse')).toEqual([narrow, EXPECTED_ENTRIES.hooks.PreToolUse[0]]);
  });
});

describe('hook settings: the file holds a hook of the program (holdsOwnHook)', () => {
  const holds = async (settings: unknown): Promise<boolean> => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify(settings));
    const result = await holdsOwnHook(deps, request());
    if (!result.ok) throw new Error(`the call failed: ${result.error.message}`);
    return result.value;
  };

  it('is true when a list holds the own command, also when another event is not a list', async () => {
    expect(await holds({ hooks: { SessionStart: EXPECTED_ENTRIES.hooks.SessionStart, Stop: 'x' } })).toBe(true);
  });

  it('is true when the only own command is in a group with a narrow matcher', async () => {
    const narrow = { matcher: 'Bash', hooks: [{ type: 'command', command: 'factory hook PreToolUse' }] };
    expect(await holds({ hooks: { PreToolUse: [narrow] } })).toBe(true);
  });

  it('is false when no group holds the own command, also when an event is not a list', async () => {
    const other = [{ hooks: [{ type: 'command', command: 'other-tool' }] }];
    expect(await holds({ hooks: { SessionStart: other, Stop: 'x' } })).toBe(false);
  });
});

describe('hook settings: entries in place', () => {
  it('shows nothing and writes nothing', async () => {
    const log: string[] = [];
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ model: 'opus', ...EXPECTED_ENTRIES }));
    const before = snapshot(deps);
    expect(outcomeOf(await ensureHookSettings(logged(deps, log), request()))).toEqual({ kind: 'in-place', file: FILE });
    expect(log).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('keeps the bytes of a file that is in place, also when it has a different layout', async () => {
    const deps = makeDeps();
    const compact = JSON.stringify(EXPECTED_ENTRIES);
    deps.seed(FILE, compact);
    await ensureHookSettings(deps, request());
    expect(deps.files.get(FILE)).toBe(compact);
  });
});

describe('hook settings: the dry run', () => {
  it('gives the change that a real run shows, and writes nothing', async () => {
    const log: string[] = [];
    const deps = makeDeps();
    const before = snapshot(deps);
    const outcome = outcomeOf(await ensureHookSettings(logged(deps, log), request({ dryRun: true })));
    if (outcome.kind !== 'would-write') throw new Error(`the kind is ${outcome.kind}`);
    expect(outcome.file).toBe(FILE);
    expect(log).toEqual([]);
    expect(snapshot(deps)).toBe(before);
    await ensureHookSettings(deps, request());
    expect(deps.warned).toEqual([outcome.change]);
  });

  it('finds the entries in place and shows nothing', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify(EXPECTED_ENTRIES));
    expect(outcomeOf(await ensureHookSettings(deps, request({ dryRun: true })))).toEqual({ kind: 'in-place', file: FILE });
  });

  it('stops on a link as a real run does, and on a file that is not a JSON object', async () => {
    const linked = createFakeDeps({ links: { [CLAUDE]: '/outside' }, env: { HOME: USER_HOME } });
    linked.seedDir(FOLDER);
    expect(errorOf(await ensureHookSettings(linked, request({ dryRun: true }))).kind).toBe('safety');
    const broken = makeDeps();
    broken.seed(FILE, '[]');
    expect(errorOf(await ensureHookSettings(broken, request({ dryRun: true }))).kind).toBe('failure');
  });
});

describe('hook settings: the check before the first write of a command', () => {
  it('goes on for a folder that does not exist yet, and for a file that needs a change, and writes and shows nothing', async () => {
    const absent = createFakeDeps({ env: { HOME: USER_HOME } });
    expect(await requireHookTarget(absent, request())).toEqual(ok(undefined));
    const log: string[] = [];
    const deps = makeDeps();
    deps.seed(FILE, '{"statusLine":"mine"}');
    const before = snapshot(deps);
    expect(await requireHookTarget(logged(deps, log), request())).toEqual(ok(undefined));
    expect(log).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('stops on a link (exit 4)', async () => {
    const linked = createFakeDeps({ links: { [CLAUDE]: '/outside' }, env: { HOME: USER_HOME } });
    linked.seedDir(FOLDER);
    expect(errorOf(await requireHookTarget(linked, request())).kind).toBe('safety');
  });

  it.each(['[]', '{bad', '{"hooks":[]}', '{"hooks":{"Stop":"x"}}'])('stops on the file %s (exit 1), and keeps its bytes', async (text) => {
    const deps = makeDeps();
    deps.seed(FILE, text);
    expect(errorOf(await requireHookTarget(deps, request())).kind).toBe('failure');
    expect(deps.files.get(FILE)).toBe(text);
  });
});

describe('hook settings: the target', () => {
  it.each([
    { name: 'the .claude folder is a link', links: { [CLAUDE]: '/outside' }, seed: (d: FakeDeps) => d.seed('/outside/settings.local.json', 'victim') },
    { name: 'the file is a link', links: { [FILE]: '/outside/file' }, seed: (d: FakeDeps) => { d.seedDir(CLAUDE); d.seed('/outside/file', 'victim'); } },
    { name: 'the session folder is a link', links: { [FOLDER]: '/outside' }, seed: (d: FakeDeps) => d.seedDir('/outside/.claude') },
  ])('refuses with exit 4 and writes nothing when $name', async ({ links, seed }) => {
    const log: string[] = [];
    const base = createFakeDeps({ links, env: { HOME: USER_HOME } });
    base.seedDir(FOLDER);
    seed(base);
    const before = snapshot(base);
    const error = errorOf(await ensureHookSettings(logged(base, log), request()));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('link');
    expect(log).toEqual([]);
    expect(snapshot(base)).toBe(before);
  });

  it('leaves a work copy alone when the project folder above it is a link', async () => {
    const parent = '/node/work-copies/project';
    const folder = `${parent}/alpha`;
    const deps = createFakeDeps({ links: { [parent]: '/outside' } });
    deps.seedDir(folder);
    const before = snapshot(deps);
    const result = await ensureHookSettings(deps, request({ home: '/node', folder }));
    expect(errorOf(result).message).toContain('work-copies/project is a link');
    expect(snapshot(deps)).toBe(before);
  });

  it('refuses with exit 4 when the real path of the file is outside the session folder', async () => {
    const deps = makeDeps();
    deps.seedDir(CLAUDE);
    const outside: Deps = {
      ...deps,
      fs: { ...deps.fs, realpath: async (path) => (path === CLAUDE ? ok('/outside/.claude') : deps.fs.realpath(path)) },
    };
    const before = snapshot(deps);
    const error = errorOf(await ensureHookSettings(outside, request()));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('outside');
    expect(snapshot(deps)).toBe(before);
  });

  it('fails with exit 1 when the session folder does not exist', async () => {
    const deps = createFakeDeps({ env: { HOME: USER_HOME } });
    const error = errorOf(await ensureHookSettings(deps, request()));
    expect(error.kind).toBe('failure');
    expect(deps.dirs.has(CLAUDE)).toBe(false);
  });

  it('fails with exit 1 when the .claude entry is a file, or the settings entry is a folder', async () => {
    const asFile = makeDeps();
    asFile.seed(CLAUDE, 'text');
    expect(errorOf(await ensureHookSettings(asFile, request())).kind).toBe('failure');
    const asFolder = makeDeps();
    asFolder.seedDir(FILE);
    expect(errorOf(await ensureHookSettings(asFolder, request())).kind).toBe('failure');
  });

  it.each([
    { name: 'the session folder is in the user Claude folder', folder: `${USER_HOME}/.claude/proj` },
    { name: 'the session folder is the user home, so the .claude folder is the user Claude folder', folder: USER_HOME },
    { name: 'the session folder is the user Claude folder', folder: `${USER_HOME}/.claude` },
  ])('refuses with exit 4 when $name', async ({ folder }) => {
    const deps = makeDeps();
    deps.seedDir(folder);
    const before = snapshot(deps);
    const error = errorOf(await ensureHookSettings(deps, request({ folder })));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('settings folder of Claude Code');
    expect(snapshot(deps)).toBe(before);
  });

  it.each([CLAUDE, '/alias', 'relative'])('does not write in a configured user folder: %s', async (configured) => {
    const deps = createFakeDeps({ links: { '/alias': CLAUDE }, env: { HOME: USER_HOME, CLAUDE_CONFIG_DIR: configured } });
    deps.seedDir('/alias');
    deps.seedDir(CLAUDE);
    const result = await ensureHookSettings(deps, request());
    expect(errorOf(result).kind).toBe('safety');
    expect(errorOf(result).message).toContain(configured === 'relative' ? 'not an absolute path' : 'settings folder of Claude Code');
    expect(deps.files.has(FILE)).toBe(false);
  });

  it('names the command to run again when the configured user folder is a relative path', async () => {
    const deps = createFakeDeps({ env: { HOME: USER_HOME, CLAUDE_CONFIG_DIR: 'relative' } });
    expect(errorOf(await ensureHookSettings(deps, request())).hint).toMatch(
      /^Set CLAUDE_CONFIG_DIR to an absolute path\. Then run "factory [^"]+" again\.$/,
    );
  });

  it('keeps the old settings if the user folder is the backup folder', async () => {
    const deps = createFakeDeps({ env: { HOME: USER_HOME, CLAUDE_CONFIG_DIR: '/h/factory/.factory/backups' } });
    const old = '{"statusLine":{"type":"command","command":"other"}}';
    deps.seed(FILE, old);
    const result = await settleSessionSettings(deps, { ...request({ home: '/h/factory' }), workerId: null });
    expect(errorOf(result).message).toContain('settings folder of Claude Code');
    expect(deps.files.get(FILE)).toBe(old);
  });

  it('does not check the user Claude folder when the user home is not set', async () => {
    const deps = makeDeps({ home: null });
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
  });
});

describe('hook settings: no file system call on the user Claude folder', () => {
  interface Call {
    readonly method: string;
    readonly path: string;
  }

  const inUserFolder = (path: string): boolean => path === `${USER_HOME}/.claude` || path.startsWith(`${USER_HOME}/.claude/`);

  const folders = [
    { name: 'inside the user Claude folder', folder: `${USER_HOME}/.claude/proj` },
    { name: 'the user home, so the .claude folder is the user Claude folder', folder: USER_HOME },
    { name: 'the user Claude folder', folder: `${USER_HOME}/.claude` },
  ];

  it.each(folders)('refuses a session folder written as $name before any call on the file system', async ({ folder }) => {
    const deps = makeDeps();
    deps.seedDir(folder);
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    const error = errorOf(await ensureHookSettings(watched, request({ folder })));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('settings folder of Claude Code');
    expect(calls).toEqual([]);
  });

  it.each(folders)('stops the check before the first write of a command at a session folder written as $name, before any call', async ({ folder }) => {
    const deps = makeDeps();
    deps.seedDir(folder);
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    const error = errorOf(await requireHookTarget(watched, request({ folder, command: commands.init })));
    expect(error.kind).toBe('safety');
    expect(calls).toEqual([]);
  });

  it('stops the check of a session folder that does not exist yet, when it is written inside the user Claude folder', async () => {
    const deps = createFakeDeps({ env: { HOME: USER_HOME } });
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    const error = errorOf(await requireHookTarget(watched, request({ folder: `${USER_HOME}/.claude/new`, command: commands.init })));
    expect(error.kind).toBe('safety');
    expect(calls).toEqual([]);
  });

  it('refuses a .claude folder that is a link to the user Claude folder, before a read or write', async () => {
    const deps = createFakeDeps({ links: { [CLAUDE]: `${USER_HOME}/.claude` }, env: { HOME: USER_HOME } });
    deps.seed(FILE, '{}');
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    const result = await ensureHookSettings(watched, request());
    expect(calls.filter(({ method, path }) => method.startsWith('read') || inUserFolder(path) || WRITE_CALLS.includes(method))).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining(`${CLAUDE} is a link`) } });
  });

  it('refuses a linked settings file in the precheck, before a read', async () => {
    const deps = createFakeDeps({ links: { [FILE]: '/other/settings.json' }, env: { HOME: USER_HOME } });
    deps.seed(FILE, '{}');
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    const result = await requireHookTarget(watched, request());
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining(`the settings file ${FILE} is a link`) } });
    expect(calls.filter(({ method }) => method.startsWith('read') || WRITE_CALLS.includes(method))).toEqual([]);
  });

  it('refuses a session folder that reaches the user Claude folder through a link, with no call on the user Claude folder and no write', async () => {
    const deps = createFakeDeps({
      links: { '/via': `${USER_HOME}/.claude` },
      env: { HOME: USER_HOME },
    });
    deps.seedDir('/via/proj');
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    const result = await ensureHookSettings(watched, request({ folder: '/via/proj' }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining('settings folder of Claude Code') } });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(({ path }) => inUserFolder(path))).toEqual([]);
    expect(calls.filter(({ method }) => WRITE_CALLS.includes(method))).toEqual([]);
  });

  it('makes no call on the user Claude folder when the session folder is outside it', async () => {
    const deps = makeDeps();
    const calls: Call[] = [];
    const watched = withFsWatch(deps, (method, path) => calls.push({ method, path }));
    expect(outcomeOf(await ensureHookSettings(watched, request())).kind).toBe('written');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(({ path }) => inUserFolder(path))).toEqual([]);
  });
});

describe('hook settings: the file that is there', () => {
  it.each([
    ['an array', '[]'],
    ['null', 'null'],
    ['a string', '"text"'],
    ['a number', '42'],
    ['text that is not JSON', '{bad'],
    ['an empty file', ''],
  ])('stops with exit 1 for %s, keeps its bytes, and asks nothing', async (_name, text) => {
    const log: string[] = [];
    const deps = makeDeps();
    deps.seed(FILE, text);
    const before = snapshot(deps);
    const error = errorOf(await ensureHookSettings(logged(deps, log), request()));
    expect(error.kind).toBe('failure');
    expect(error.message).toContain(FILE);
    expect(error.hint).toContain('factory start');
    expect(deps.files.get(FILE)).toBe(text);
    expect(snapshot(deps)).toBe(before);
    expect(log).toEqual([]);
  });

  it('stops with exit 1 for a file over the byte cap, and keeps its bytes', async () => {
    const deps = makeDeps();
    const big = JSON.stringify({ note: 'x'.repeat(maxFileBytes) });
    deps.seed(FILE, big);
    expect(errorOf(await ensureHookSettings(deps, request())).kind).toBe('failure');
    expect(deps.files.get(FILE)).toBe(big);
  });

  it.each([
    ['hooks is a list', { hooks: [] }],
    ['hooks is a string', { hooks: 'x' }],
    ['the groups of an event are not a list', { hooks: { Stop: 'x' } }],
  ])('stops with exit 1 when %s, and keeps its bytes', async (_name, content) => {
    const deps = makeDeps();
    const text = JSON.stringify(content);
    deps.seed(FILE, text);
    const error = errorOf(await ensureHookSettings(deps, request()));
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('hooks');
    expect(deps.files.get(FILE)).toBe(text);
  });

  it('stops with exit 1 when the read of the file fails', async () => {
    const deps = makeDeps();
    deps.seed(FILE, '{}');
    const broken: Deps = { ...deps, fs: { ...deps.fs, readTextLimited: async () => failure('cannot read: EIO') } };
    expect(errorOf(await ensureHookSettings(broken, request())).message).toContain('EIO');
  });

  it('leaves the old text when the write fails', async () => {
    const deps = makeDeps();
    deps.seed(FILE, '{"model":"opus"}');
    const broken: Deps = { ...deps, fs: { ...deps.fs, rename: async () => failure('disk full') } };
    expect(errorOf(await ensureHookSettings(broken, request())).message).toContain('disk full');
    expect(deps.files.get(FILE)).toBe('{"model":"opus"}');
    expect([...deps.files.keys()]).toEqual([FILE]);
  });
});

describe('hook settings: with the real file system', () => {
  let base = '';
  let counter = 0;

  interface Place {
    readonly session: string;
    readonly home: string;
    readonly userClaude: string;
    readonly deps: Deps;
  }

  /** A session folder and a test user home with a Claude folder, in a new folder. The environment names the test home only. */
  const fresh = async (): Promise<Place> => {
    const dir = join(base, `case-${(counter += 1)}`);
    const session = join(dir, 'session');
    const home = join(dir, 'home');
    const userClaude = join(home, '.claude');
    await mkdir(session, { recursive: true });
    await mkdir(userClaude, { recursive: true });
    await writeFile(join(userClaude, 'settings.json'), '{"user":true}', 'utf8');
    return { session, home, userClaude, deps: { ...createNodeDeps(), env: { HOME: home }, warn: () => undefined } };
  };

  const userFolderState = async (userClaude: string): Promise<string[]> =>
    Promise.all((await readdir(userClaude)).map(async (name) => `${name}=${await readFile(join(userClaude, name), 'utf8')}`));

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'factory-claude-settings-')));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('writes a new file with the own entries and the private mode, and leaves no temporary file', async () => {
    const { session, deps } = await fresh();
    expect(outcomeOf(await ensureHookSettings(deps, request({ folder: session }))).kind).toBe('written');
    const folder = join(session, '.claude');
    expect(await readdir(folder)).toEqual(['settings.local.json']);
    expect(JSON.parse(await readFile(join(folder, 'settings.local.json'), 'utf8'))).toEqual(EXPECTED_ENTRIES);
    expect((await lstat(join(folder, 'settings.local.json'))).mode & 0o777).toBe(0o600);
  });

  it('keeps the mode of a file that exists, and its other keys', async () => {
    const { session, deps } = await fresh();
    const folder = join(session, '.claude');
    await mkdir(folder);
    const file = join(folder, 'settings.local.json');
    await writeFile(file, '{"model":"opus"}', 'utf8');
    await chmod(file, 0o640);
    expect(outcomeOf(await ensureHookSettings(deps, request({ folder: session }))).kind).toBe('written');
    expect((await lstat(file)).mode & 0o777).toBe(0o640);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ model: 'opus', ...EXPECTED_ENTRIES });
  });

  it('writes once, and a second call finds the entries in place', async () => {
    const { session, deps } = await fresh();
    await ensureHookSettings(deps, request({ folder: session }));
    const file = join(session, '.claude', 'settings.local.json');
    const first = await readFile(file, 'utf8');
    const mtime = (await lstat(file)).mtimeMs;
    expect(outcomeOf(await ensureHookSettings(deps, request({ folder: session }))).kind).toBe('in-place');
    expect(await readFile(file, 'utf8')).toBe(first);
    expect((await lstat(file)).mtimeMs).toBe(mtime);
  });

  it('refuses a .claude folder that is a link to the Claude folder of the test home, and leaves that folder as it was', async () => {
    const { session, userClaude, deps } = await fresh();
    await symlink(userClaude, join(session, '.claude'));
    const before = await userFolderState(userClaude);
    const error = errorOf(await ensureHookSettings(deps, request({ folder: session })));
    expect(error.kind).toBe('safety');
    expect(await userFolderState(userClaude)).toEqual(before);
    expect((await lstat(join(session, '.claude'))).isSymbolicLink()).toBe(true);
  });

  it('refuses a session folder that is inside the Claude folder of the test home', async () => {
    const { userClaude, deps } = await fresh();
    const session = join(userClaude, 'proj');
    await mkdir(session);
    const error = errorOf(await ensureHookSettings(deps, request({ folder: session })));
    expect(error.kind).toBe('safety');
    expect(await readdir(session)).toEqual([]);
  });

  it('refuses a session folder that reaches the Claude folder of the test home through a link above it', async () => {
    const { home, userClaude, deps } = await fresh();
    const real = join(userClaude, 'proj');
    await mkdir(real);
    const via = join(home, '..', 'via');
    await symlink(home, via);
    const error = errorOf(await ensureHookSettings(deps, request({ folder: join(via, '.claude', 'proj') })));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('settings folder of Claude Code');
    expect(await readdir(real)).toEqual([]);
  });

  it('refuses a file that is a link, and keeps the target of the link', async () => {
    const { session, home, deps } = await fresh();
    const folder = join(session, '.claude');
    await mkdir(folder);
    const victim = join(home, 'victim.json');
    await writeFile(victim, '{"victim":true}', 'utf8');
    await symlink(victim, join(folder, 'settings.local.json'));
    const error = errorOf(await ensureHookSettings(deps, request({ folder: session })));
    expect(error.kind).toBe('safety');
    expect(await readFile(victim, 'utf8')).toBe('{"victim":true}');
    expect((await lstat(join(folder, 'settings.local.json'))).isSymbolicLink()).toBe(true);
  });

  it('keeps the bytes of a file that is not a JSON object', async () => {
    const { session, deps } = await fresh();
    const folder = join(session, '.claude');
    await mkdir(folder);
    const file = join(folder, 'settings.local.json');
    await writeFile(file, '[1, 2]\n', 'utf8');
    expect(errorOf(await ensureHookSettings(deps, request({ folder: session }))).kind).toBe('failure');
    expect(await readFile(file, 'utf8')).toBe('[1, 2]\n');
    expect(await readdir(folder)).toEqual(['settings.local.json']);
  });
});

/** The own entries without the idle compaction key: the file that an earlier version wrote. */

/** The own entries without the idle compaction key: the file that an earlier version wrote. */
const { idleCompaction: _wanted, ...OWN_WITHOUT_VALUE } = EXPECTED_ENTRIES;

describe('hook settings: the idle compaction value', () => {
  const NO_KEY = JSON.stringify(OWN_WITHOUT_VALUE);
  const LINE = 'idleCompaction: set to false (session.idle_compaction in factory.yaml)';

  const dryChange = async (seed: string, overrides: Partial<HookSettingsRequest> = {}): Promise<{ lines: string[]; outcome: HookSettingsOutcome }> => {
    const deps = makeDeps();
    deps.seed(FILE, seed);
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ dryRun: true, ...overrides })));
    if (outcome.kind !== 'would-write') throw new Error(`the kind is ${outcome.kind}`);
    return { lines: outcome.change.split('\n').slice(1).map((line) => line.trim()), outcome };
  };

  it('writes a new file with the wanted value true after the status line', async () => {
    const deps = makeDeps();
    expect(outcomeOf(await ensureHookSettings(deps, request({ idleCompaction: true }))).kind).toBe('written');
    const text = deps.files.get(FILE) ?? '';
    expect(JSON.parse(text)).toEqual({ ...EXPECTED_ENTRIES, idleCompaction: true });
    expect(Object.keys(JSON.parse(text) as object)).toEqual(['hooks', 'statusLine', 'idleCompaction']);
  });

  it('finds a file that holds the wanted value true in place, with no question and no write', async () => {
    const log: string[] = [];
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ ...EXPECTED_ENTRIES, idleCompaction: true }));
    const before = snapshot(deps);
    expect(outcomeOf(await ensureHookSettings(logged(deps, log), request({ idleCompaction: true })))).toEqual({ kind: 'in-place', file: FILE });
    expect(log).toEqual([]);
    expect(snapshot(deps)).toBe(before);
  });

  it('shows one line that sets the value for a file with every other own entry and no key', async () => {
    const { lines, outcome } = await dryChange(NO_KEY);
    expect(lines).toEqual([LINE]);
    expect(outcome.file).toBe(FILE);
  });

  it('shows one line that names the old value, the config key and the config file for another boolean', async () => {
    const { lines } = await dryChange(JSON.stringify({ ...EXPECTED_ENTRIES, idleCompaction: true }));
    expect(lines).toEqual([`${LINE}, and replace the value true`]);
  });

  it.each([
    ['the string "false"', 'false'],
    ['0', 0],
    ['null', null],
    ['an object', { secret: 'x' }],
    ['a string with a format character and a control character', '%s%d\u001b[31mSECRET'],
  ])('shows a fixed line with no file text for the value %s', async (_name, value) => {
    const { lines, outcome } = await dryChange(JSON.stringify({ ...EXPECTED_ENTRIES, idleCompaction: value }));
    expect(lines).toEqual([`${LINE}, and replace a value that is not true or false`]);
    expect(outcome.kind === 'would-write' && outcome.change).not.toMatch(/SECRET|secret|\u001b|%s/);
  });

  it('shows a hook line or a status line beside the line of the value', async () => {
    const hooks = await dryChange(JSON.stringify({ ...EXPECTED_ENTRIES, hooks: { Stop: EXPECTED_ENTRIES.hooks.Stop }, idleCompaction: true }));
    expect(hooks.lines).toHaveLength(6);
    const status = await dryChange(JSON.stringify({ hooks: EXPECTED_ENTRIES.hooks, idleCompaction: true }));
    expect(status.lines).toHaveLength(2);
  });

  it('adds the key after the other keys of a file that has none, and keeps every other key', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ model: 'opus', ...OWN_WITHOUT_VALUE }));
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    expect(Object.keys(stored(deps))).toEqual(['model', 'hooks', 'statusLine', 'idleCompaction']);
    expect(stored(deps)).toEqual({ model: 'opus', ...EXPECTED_ENTRIES });
  });

  it('replaces the value where the key stands, and keeps every other key', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ idleCompaction: true, model: 'opus', ...OWN_WITHOUT_VALUE }));
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    expect(Object.keys(stored(deps))).toEqual(['idleCompaction', 'model', 'hooks', 'statusLine']);
    expect(stored(deps)).toEqual({ model: 'opus', ...EXPECTED_ENTRIES });
  });

  it('replaces a value that is not a boolean with the wanted boolean', async () => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ ...OWN_WITHOUT_VALUE, idleCompaction: 'no' }));
    expect(outcomeOf(await ensureHookSettings(deps, request({ idleCompaction: true }))).kind).toBe('written');
    expect(stored(deps)).toEqual({ ...EXPECTED_ENTRIES, idleCompaction: true });
  });

  it('shows the line, then writes the value', async () => {
    const deps = makeDeps();
    deps.seed(FILE, NO_KEY);
    expect(outcomeOf(await ensureHookSettings(deps, request())).kind).toBe('written');
    expect(deps.warned.join('\n')).toContain(LINE);
    expect(stored(deps)).toEqual(EXPECTED_ENTRIES);
  });
});

describe('hook settings: the hooks that a dismiss leaves in a folder of the user', () => {
  it.each([true, false])('keeps an idle value of %s of the user when the hooks are left from a removed worker', async (idle) => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify({ ...EXPECTED_ENTRIES, idleCompaction: idle }));
    const outcome = outcomeOf(await ensureHookSettings(deps, request({ folderWorker: true, hooksLeftOver: true, idleCompaction: !idle })));
    expect(outcome).toMatchObject({ kept: { replaced: ['idleCompaction'] } });
  });
});

describe('the give back of the values of the user', () => {
  const OLD_FILE = '/h/factory/backups/old-settings.json';
  const MINE = { type: 'command', command: 'my-line' };
  const OWN = ownSettingsEntries.statusLine;
  const giveBack = { folder: FOLDER, home: '/h/factory', command: commands.dismiss, idleCompaction: false };
  const planFor = async (present: Record<string, unknown>, old: Record<string, unknown>) => {
    const deps = makeDeps();
    deps.seed(FILE, JSON.stringify(present));
    const planned = await planGiveBack(deps, giveBack, { text: JSON.stringify(old), file: OLD_FILE });
    if (!planned.ok) throw new Error(planned.error.message);
    return { deps, plan: planned.value };
  };

  it('gives back the two values that the program wrote, and keeps the order of every key', async () => {
    const present = { model: 'opus', statusLine: OWN, env: { A: '1' }, idleCompaction: false, later: true };
    const { deps, plan } = await planFor(present, { statusLine: MINE, idleCompaction: true, model: 'sonnet' });
    expect([plan.givenBack, plan.stays]).toEqual([['statusLine', 'idleCompaction'], []]);
    expect((await writeGiveBack(deps, giveBack, plan)).ok).toBe(true);
    expect(deps.files.get(FILE)).toBe(`${JSON.stringify({ ...present, statusLine: MINE, idleCompaction: true }, null, 2)}\n`);
  });

  it.each([
    { name: 'a later change of the user', present: { statusLine: { command: 'later' }, idleCompaction: 'never' }, old: { statusLine: MINE, idleCompaction: true }, why: 'changed' },
    { name: 'a key that the user removed', present: {}, old: { statusLine: MINE, idleCompaction: true }, why: 'changed' },
    { name: 'the old value in the file already', present: { statusLine: MINE, idleCompaction: true }, old: { statusLine: MINE, idleCompaction: true }, why: 'already' },
    { name: 'no value of the user in the old text', present: { statusLine: OWN, idleCompaction: false }, old: { statusLine: OWN }, why: 'no-old-value' },
  ])('gives nothing back and writes nothing for $name', async ({ present, old, why }) => {
    const { deps, plan } = await planFor(present, old);
    expect(plan.stays).toEqual([{ key: 'statusLine', why }, { key: 'idleCompaction', why }]);
    const before = snapshot(deps);
    expect((await writeGiveBack(deps, giveBack, plan)).ok).toBe(true);
    expect(snapshot(deps)).toBe(before);
  });

  it.each([
    { name: 'the settings file is gone', present: null, old: '{}', message: 'is gone' },
    { name: 'the settings file holds a list', present: '[]', old: '{}', message: 'is not a JSON object' },
    { name: 'the old text is not JSON', present: '{}', old: 'no JSON', message: 'is not a JSON object' },
  ])('plans nothing when $name', async ({ present, old, message }) => {
    const deps = makeDeps();
    if (present !== null) deps.seed(FILE, present);
    const planned = await planGiveBack(deps, giveBack, { text: old, file: OLD_FILE });
    expect(errorOf(planned).message).toContain(message);
  });
});

describe('the settings with no entry of factory', () => {
  const OWN = ownSettingsEntries.statusLine;
  const MINE = { type: 'command', command: 'my-line' };
  const ownHooks = ownSettingsEntries.hooks;
  const mineGroup = { hooks: [{ type: 'command', command: 'my-hook' }] };
  const written = (old: Record<string, unknown>): Record<string, unknown> =>
    ({ ...old, hooks: ownHooks, statusLine: OWN, idleCompaction: false });

  it('removes each entry that factory added, and keeps each other key in its order', () => {
    const old = { model: 'opus', env: { A: '1' } };
    const undone = withoutOwnEntries(written(old), old, false);
    expect(JSON.stringify(undone.settings)).toBe(JSON.stringify(old));
    expect([undone.givenBack, undone.stays]).toEqual([[], []]);
  });

  it('gives the old status line and idle value back in their places', () => {
    const old = { statusLine: MINE, model: 'opus', idleCompaction: true };
    const present = { statusLine: OWN, model: 'opus', idleCompaction: false, hooks: ownHooks };
    const undone = withoutOwnEntries(present, old, false);
    expect(JSON.stringify(undone.settings)).toBe(JSON.stringify(old));
    expect(undone.givenBack).toEqual(['statusLine', 'idleCompaction']);
  });

  it.each([
    ['a status line that the user changed', { statusLine: { command: 'later' } }, ['statusLine']],
    ['an idle value that the user changed', { idleCompaction: 'never' }, ['idleCompaction']],
  ])('keeps %s', (_name, change, stays) => {
    const old = { statusLine: MINE, idleCompaction: true };
    const present = { ...written(old), ...change };
    const undone = withoutOwnEntries(present, old, false);
    expect(undone.settings).toEqual({ ...old, ...change });
    expect(undone.stays).toEqual(stays);
  });

  it('takes the written idle value, not the value of another run, as the value of factory', () => {
    const undone = withoutOwnEntries({ idleCompaction: true }, { idleCompaction: false }, true);
    expect([undone.settings, undone.givenBack]).toEqual([{ idleCompaction: false }, ['idleCompaction']]);
  });

  it('keeps as many groups of its own shape as the old text held, and each group of the user', () => {
    const own = ownHooks['Stop']?.[0];
    const old = { hooks: { Stop: [own] } };
    const present = { hooks: { Stop: [own, mineGroup, own], PreCompact: [mineGroup, ...(ownHooks['PreCompact'] ?? [])] } };
    expect(withoutOwnEntries(present, old, false).settings).toEqual({ hooks: { Stop: [own, mineGroup], PreCompact: [mineGroup] } });
  });

  it('keeps an empty list and an empty hooks object that the old text held', () => {
    expect(withoutOwnEntries({ hooks: ownHooks }, { hooks: { Stop: [] } }, false).settings).toEqual({ hooks: { Stop: [] } });
    expect(withoutOwnEntries({ hooks: ownHooks }, { hooks: {} }, false).settings).toEqual({ hooks: {} });
  });

  it('keeps an empty list and an empty hooks object from which it removes nothing', () => {
    const present = { hooks: { Stop: [] } };
    expect(withoutOwnEntries(present, {}, false).settings).toEqual(present);
    expect(withoutOwnEntries({ hooks: {} }, {}, false).settings).toEqual({ hooks: {} });
  });

  it.each([
    ['a hooks value that is not an object', { hooks: 'all' }],
    ['a list that is not a list', { hooks: { Stop: 'all' } }],
    ['an own command under another matcher', { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: ownHooks['Stop']?.[0]?.hooks }] } }],
  ])('keeps %s', (_name, present) => {
    expect(withoutOwnEntries(present, {}, false).settings).toEqual(present);
  });
});

describe('the text of the user after a change of the settings file', () => {
  const OWN = ownSettingsEntries.statusLine;
  const prior = '{"model":"opus"}';
  const textOf = (present: string, old = prior): string | null => {
    const result = textAfterUserChange({ text: present, file: FILE }, { text: old, file: '/h/old.json' }, false, commands.dismiss);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };

  it('gives null when only the entries of factory and the layout differ', () => {
    expect(textOf(`{ "model": "opus", "statusLine": ${JSON.stringify(OWN)}, "idleCompaction": false }`)).toBeNull();
  });

  it('keeps the bytes of a text that holds no entry of factory', () => {
    expect(textOf('{\r\n\t"model": "sonnet"}')).toBe('{\r\n\t"model": "sonnet"}');
  });

  it('writes the text again with no entry of factory', () => {
    expect(textOf(JSON.stringify({ model: 'sonnet', statusLine: OWN }))).toBe('{\n  "model": "sonnet"\n}\n');
  });

  it('fails for an old text that is no settings object', () => {
    expect(textAfterUserChange({ text: '{}', file: FILE }, { text: 'no JSON', file: '/h/old.json' }, false, commands.dismiss).ok).toBe(false);
  });
});

describe('the return of a settings file of a folder of the user', () => {
  const OWN = ownSettingsEntries.statusLine;
  const request = { folder: FOLDER, home: '/h/factory', command: commands.dismiss };
  const OLD = '{"model":"opus",\r\n\t"statusLine":{"type":"command","command":"my-line"},"n":9007199254740993,"s":"\\u00e9"}';
  const launched = (old: string): string => `${JSON.stringify(
    { ...(JSON.parse(old) as object), hooks: ownSettingsEntries.hooks, statusLine: OWN, idleCompaction: false }, null, 2)}\n`;
  const textBefore: BeforeFactory = { kind: 'text', text: OLD, file: '/h/factory/backups/old.json' };
  const noFile = (madeFolder: boolean): BeforeFactory => ({ kind: 'no-file', madeFolder });

  /** A folder whose file holds `present`, and the plan of its return. The written text is `wrote`. */
  const planFor = async (present: string | null, before: BeforeFactory, wrote = present ?? '') => {
    const deps = makeDeps();
    if (present !== null) deps.seed(FILE, present);
    const planned = await planSettingsReturn(deps, request, before, { sha256: sha256Hex(wrote), idle: false });
    if (!planned.ok) throw new Error(planned.error.message);
    return { deps, plan: planned.value };
  };
  const applied = async (deps: FakeDeps, plan: ReturnPlan) => {
    const done = await applySettingsReturn(deps, request, plan);
    if (!done.ok) throw new Error(done.error.message);
    return done.value;
  };

  it('writes the old bytes back over the text that factory wrote, with the mode of the file', async () => {
    const { deps, plan } = await planFor(launched(OLD), textBefore);
    await deps.fs.chmod(FILE, 0o640);
    expect(plan).toMatchObject({ state: 'as-before', givenBack: ['statusLine'], stays: [] });
    await applied(deps, plan);
    expect(deps.files.get(FILE)).toBe(OLD);
    expect(await deps.fs.statInfo(FILE)).toMatchObject({ value: { mode: 0o640 } });
  });

  it('writes the old bytes back when only factory entries and the layout differ', async () => {
    const { deps, plan } = await planFor(JSON.stringify(JSON.parse(launched(OLD))), textBefore, launched(OLD));
    await applied(deps, plan);
    expect([plan.state, deps.files.get(FILE)]).toEqual(['as-before', OLD]);
  });

  it.each([true, false])('removes the file that factory made, and the folder only when factory made it (%s)', async (madeFolder) => {
    const { deps, plan } = await planFor(launched('{}'), noFile(madeFolder));
    expect(plan.state).toBe('removed');
    expect(await applied(deps, plan)).toEqual({ folderRemoved: madeFolder, folderStays: null });
    expect(deps.files.has(FILE)).toBe(false);
    expect((await deps.fs.lstat(CLAUDE))).toEqual(ok(madeFolder ? null : 'dir'));
  });

  it('keeps the folder that factory made when another file is in it, and says why', async () => {
    const { deps, plan } = await planFor(launched('{}'), noFile(true));
    deps.seed(`${CLAUDE}/notes.md`, 'mine');
    const done = await applied(deps, plan);
    expect(done).toEqual({ folderRemoved: false, folderStays: expect.stringContaining('ENOTEMPTY') });
    expect([deps.files.has(FILE), deps.files.get(`${CLAUDE}/notes.md`)]).toEqual([false, 'mine']);
  });

  it('removes an empty folder that factory made when the file is gone already', async () => {
    const { deps, plan } = await planFor(null, noFile(true));
    deps.seedDir(CLAUDE);
    const again = await planSettingsReturn(deps, request, noFile(true), { sha256: sha256Hex(''), idle: false });
    expect(again).toMatchObject({ value: { state: 'as-before', remove: false, removeFolder: true } });
    expect(plan.removeFolder).toBe(false);
  });

  it('writes nothing and makes no file when the user removed the file', async () => {
    const { deps, plan } = await planFor(null, textBefore);
    const before = snapshot(deps);
    expect(plan.state).toBe('deleted');
    await applied(deps, plan);
    expect(snapshot(deps)).toBe(before);
  });

  it('keeps a later change of the user, and writes the rest with no entry of factory', async () => {
    const present = JSON.stringify({ ...(JSON.parse(launched(OLD)) as object), env: { A: '1' }, idleCompaction: 'never' });
    const { deps, plan } = await planFor(present, textBefore, launched(OLD));
    expect(plan).toMatchObject({ state: 'changed', givenBack: ['statusLine'], stays: ['idleCompaction'] });
    await applied(deps, plan);
    expect(stored(deps)).toEqual({ ...(JSON.parse(OLD) as object), env: { A: '1' }, idleCompaction: 'never' });
  });

  it('writes nothing over a file that holds no entry of factory', async () => {
    const present = JSON.stringify(JSON.parse(OLD), null, 4);
    const { deps, plan } = await planFor(present, textBefore, launched(OLD));
    const before = snapshot(deps);
    await applied(deps, plan);
    expect([plan.state, plan.write, snapshot(deps)]).toEqual(['changed', null, before]);
  });

  it('removes a file that factory made and that now holds no key', async () => {
    const { deps, plan } = await planFor('{}', noFile(false), launched('{}'));
    await applied(deps, plan);
    expect([plan.state, deps.files.has(FILE)]).toEqual(['removed', false]);
  });

  it.each([
    ['a write', launched(OLD), textBefore],
    ['a remove', launched('{}'), noFile(true)],
  ])('stops before %s when the file changed after the plan', async (_name, present, before) => {
    const { deps, plan } = await planFor(present, before);
    deps.seed(FILE, '{"later":true}');
    expect(errorOf(await applySettingsReturn(deps, request, plan)).message).toContain('the file changed');
    expect(deps.files.get(FILE)).toBe('{"later":true}');
  });

  it.each([
    ['the file is a link', { [FILE]: '/h/other.json' }, textBefore, 'is a link'],
    ['the old text is no settings object', {}, { kind: 'text', text: 'no JSON', file: '/h/old.json' } as const, 'is not a JSON object'],
  ])('plans nothing when %s', async (_name, links, before, message) => {
    const deps = createFakeDeps({ env: { HOME: USER_HOME }, links });
    deps.seedDir(FOLDER);
    deps.seed(FILE, launched(OLD));
    const planned = await planSettingsReturn(deps, request, before, { sha256: sha256Hex('x'), idle: false });
    expect(errorOf(planned).message).toContain(message);
  });
});
