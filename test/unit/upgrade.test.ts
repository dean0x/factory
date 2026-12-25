import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { inspectBlocks, recordedBlockNames, type BlockStatus } from '../../src/blocks/status.js';
import { sha256Hex, parseBlocks, renderBlock, replaceBlock } from '../../src/blocks/managed.js';
import { exitCodeOf, failure, type CliError } from '../../src/cli/errors.js';
import type { CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import { checkNodeBlocks } from '../../src/commands/doctor.js';
import { parseYamlText } from '../../src/config/load.js';
import { CONFIG_SCHEMA_VERSION, mixConfigValue } from '../../src/config/schema.js';
import { isRecord } from '../../src/migrate/inspect.js';
import { ownDenyRulesOf, ownSettingsEntries } from '../../src/core/claude-settings.js';
import { setStateConfig, stateConfigValue, unsetStateConfig } from '../../src/core/git.js';
import {
  applyRecords, blockNames, boardKeys, commands, commandText, env, files, guardConfigWords, guardIds, guardRecordWords, hookNames, roleText, setupBlockNames, stateGuard,
  maxFileBytes, mergeLimits, stateLock,
} from '../../src/names.js';
import type { Deps } from '../../src/core/deps.js';
import { createNodeDeps } from '../../src/core/node-deps.js';
import { ok } from '../../src/core/result.js';
import type { Migration } from '../../src/migrate/runner.js';
import { jsonText, SHARE_LIST_BEGIN, SHARE_LIST_END, SHARE_LIST_PART } from '../../src/state/files.js';
import { guardHookText } from '../../src/state/guard.js';
import { parseJsonText } from '../../src/state/load.js';
import { STATE_SCHEMA_VERSION } from '../../src/state/schema.js';
import { backup, restoreWithOutcome, writeAll, type Written } from '../../src/upgrade/apply.js';
import { softwareQueueKey } from '../../src/recipes/software/words.js';
import { layoutOf } from '../../src/state/layout.js';
import { isChange, planBlock, planBoardQueueKey } from '../../src/upgrade/plan.js';
import { writeBlockPlans } from '../../src/upgrade/render.js';
import { finisher, localFinisher, type UpgradeFile, type UpgradeSpec } from '../../src/upgrade/spec.js';
import { localOf } from '../../src/config/schema.js';
import { allOn } from '../../src/guards/effective.js';
import { guardsFor } from '../../src/guards/registry.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { currentSpec, inspectConfig, parseConfigTexts, runInit, runUpgrade } from '../helpers/package-registry.js';
import { fileTemplates } from '../../src/templates/index.js';
import { ROADMAPS_README_V1 } from '../../src/templates/roadmaps.js';
import type { BlockTemplate } from '../../src/templates/types.js';
import { layer1Blocks, layer2Blocks } from '../helpers/blocks.js';
import {
  createFakeDeps,
  exited,
  FAKE_PROGRAM_ARGV,
  registerRoot,
  withFailingRemoves,
  withFailingWrites,
  type FakeDeps,
  type RunCall,
  type RunHandler,
} from '../helpers/fake-deps.js';
import {
  FOLDER_ORIGINS, GUARD_STORE, guardStatesOf, guardStoreText, OTHER_NODE_ID, withFirstConfigReadFault, withStoreReadFault,
} from '../helpers/guarded-node.js';
import { captureSink } from '../helpers/sink.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { composeRoleText } from '../../src/workers/role-text.js';
import { readGuardState, unprovedState } from '../../src/core/guard-records.js';
import { userFileLockPath } from '../../src/core/private-file.js';
import type { GuardValues } from '../../src/guards/types.js';
import { blockInputOf, blockTemplatesFor, workerFileTemplatesFor } from '../../src/templates/index.js';
import { loadConfig } from '../helpers/package-registry.js';
import { countReadsOf } from '../helpers/read-count.js';
import { ACCEPTANCES, acceptFiles } from '../helpers/setup-acceptance.js';
import { gitHandler, traceGitLimits, withoutStateWords, type GitFixture } from '../helpers/git-fake.js';
import { oldWordsIn } from '../helpers/old-words.js';
import { expectPartSaveOutput } from '../helpers/part-save-output.js';
import {
  OLD_ROADMAPS_README,
  schema1Doc,
  schema1DocWithProject,
  schema1Paths,
  seedSchema1Node,
} from '../helpers/schema1.js';

/** The schema versions that this factory reads. A test migration starts from them. */
const C = CONFIG_SCHEMA_VERSION;
const S = STATE_SCHEMA_VERSION;

const HOME = '/w/node';
const CLAUDE = `${HOME}/coordinator/CLAUDE.md`;
const WORKER = `${HOME}/.factory/roles/worker.md`;
const NODE_JSON = `${HOME}/.factory/node.json`;
const CONFIG = `${HOME}/factory.yaml`;
const LOCAL = `${HOME}/factory.local.yaml`;
const GITIGNORE = `${HOME}/.gitignore`;
const ROOT_GIT = `${HOME}/.git`;
const BACKUP = `${HOME}/.factory/backups/2030-01-02T03-04-05-678Z`;
const COORDINATOR_LINE = 'Coordinate. Do not produce.';
/** The variables that name the folder of the home index. */
const INDEX_ENV: Record<string, string | undefined> = { XDG_STATE_HOME: '/state', HOME: '/users/me' };
const INDEX = '/state/factory/homes.json';
const APPLY_RECORDS = `/state/factory/${files.applyRecords}`;

const seedPriorStores = (deps: FakeDeps) => {
  if (!deps.files.has(INDEX)) registerRoot(deps, '/w/other', 'other');
  const records = `${JSON.stringify({ schema: applyRecords.schema, records: [{
    id: 'f'.repeat(32), at: '2026-01-01T00:00:00.000Z', root: '/w/other', target: 'coordinator/CLAUDE.md',
    block: blockNames.coordinator, from: 1, to: 2, baseHash: null, writtenHash: sha256Hex('Other body.'),
  }] })}\n`;
  deps.seed(APPLY_RECORDS, records);
  return { records, list: text(deps, INDEX) };
};

interface Node {
  readonly deps: FakeDeps;
  /** The git command lines since the node was created. */
  readonly gitSince: () => string[];
}

/**
 * The `init` of a test node runs with the plain git fake, outside the `run` of the deps, so its calls are not in the list of the
 * calls. The `run` of the deps makes the folder `.git` for `git init`, as real git does; this wrapper does the same for the init.
 */
const makingGitFolders =
  (target: FakeDeps) =>
  (inner: RunHandler): RunHandler =>
  (call) => {
    if (call.command === 'git' && call.args[0] === '-C' && call.args[2] === 'init') target.seedDir(`${call.args[1]}/.git`);
    return inner(call);
  };

/**
 * The guard folder of the state repo of the test node. The fake git keeps a setting by the folder that it was written in, and `init`
 * writes the setting in the staging folder, so the fixture gives the setting that real git keeps after the rename.
 */
const NODE_GUARD_FOLDER = `${HOME}/.factory/.git/factory-guard`;

const makeNode = async (
  options: { repo?: boolean; run?: (inner: RunHandler) => RunHandler; links?: Record<string, string>; newLocalGuards?: true; stateFiles?: Readonly<Record<string, string>> | null } = {},
): Promise<Node> => {
  const git = (files?: Readonly<Record<string, string>>) => gitHandler({ repos: { [HOME]: {} }, hooksPath: { [`${HOME}/.factory`]: NODE_GUARD_FOLDER },
    saves: { [`${HOME}/.factory`]: files === undefined ? {} : { files } } }).handler;
  const handler = git();
  let run = handler;
  const deps = createFakeDeps({
    cwd: '/w',
    env: { PATH: '/bin', ...INDEX_ENV },
    run: (call) => run(call),
    ...(options.links === undefined ? {} : { links: options.links }),
  });
  const init = await runInit(
    { ...deps, run: async (command, args, runOptions) => makingGitFolders(deps)(handler)({ ...runOptions, command, args, cwd: runOptions?.cwd }) },
    {
      home: HOME,
      name: 'demo',
      ownerName: 'Test Owner',
      ownerGithub: undefined,
      projects: [],
      yes: true,
      recipe: undefined,
      layer: undefined,
      approval: [],
    },
  );
  expect(init.ok).toBe(true);
  const saved = git(options.stateFiles === null ? undefined : options.stateFiles ?? { 'node.json': text(deps, NODE_JSON) });
  run = options.run?.(saved) ?? saved;
  if (!options.newLocalGuards) {
    // Most cases start with the local file of an older node, with no guard keys.
    deps.seed(LOCAL, text(deps, LOCAL).split('\nguards:\n')[0] ?? '');
  }
  if (options.repo === false) expect((await deps.fs.remove(`${HOME}/.factory/.git`)).ok).toBe(true);
  const first = deps.calls.length;
  return { deps, gitSince: () => deps.calls.slice(first).map((call) => gitLine(call)) };
};

type UpgradeResult = Awaited<ReturnType<typeof runUpgrade>>;

const upgrade = (
  deps: FakeDeps,
  spec: UpgradeSpec = currentSpec,
  options: { dryRun?: boolean; overwrite?: readonly string[]; yes?: boolean } = {},
): Promise<UpgradeResult> => runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], yes: true, ...options }, spec);

const success = (result: UpgradeResult): CommandOutput => {
  if (!result.ok) throw new Error(`expected success, got: ${result.error.message}`);
  return result.value;
};

const refusal = (result: UpgradeResult): CliError => {
  if (result.ok) throw new Error('expected an error');
  return result.error;
};

const gitLine = (call: RunCall): string => {
  const words = withoutStateWords(call.args).slice(2);
  if (words[0] === '-c' && words[2] === 'commit-tree') return 'commit-tree';
  if (words[0] === 'update-ref') return `update-ref ${words[2]}`;
  if (words[0] === 'update-index') return call.stateRepo?.indexFile === undefined
    ? `update-index ${call.input?.split('\0').filter(Boolean).map((row) => row.split('\t')[1]).join(' ')}` : 'private-index';
  return words.join(' ');
};

const gitWrites = (commands: readonly string[]): string[] =>
  commands.filter((command) => !/^(?:config|rev-parse|status|check-attr|hash-object|cat-file|private-index|read-tree|write-tree|commit-tree|diff-tree|--literal-pathspecs (?:ls-tree|ls-files)|--no-literal-pathspecs ls-files)\b/.test(command));

/** The git commands that set or unset a setting. `gitWrites` leaves them out, and a read of the whole config (`config --list`) is no write. */
const settingWrites = (commands: readonly string[]): string[] =>
  commands.filter((command) => command.startsWith('config -- ') || command.startsWith('config --unset'));

/** A git command that is neither a read of a setting nor the read of the git folder, which the plan of the delete guard makes. */
const notAGuardRead = (command: string): boolean => !command.startsWith('config') && !command.startsWith('rev-parse --absolute-git-dir');

const text = (deps: FakeDeps, path: string): string => deps.files.get(path) ?? '';
const snapshot = (deps: FakeDeps): Map<string, string> => new Map(deps.files);
const filesAndFolders = (deps: FakeDeps) => ({ files: snapshot(deps), dirs: new Set(deps.dirs) });
const editAfterBackup = (deps: FakeDeps, path: string, late: string): FakeDeps => ({
  ...deps, fs: { ...deps.fs, copyTree: async (...args) => {
    const copied = await deps.fs.copyTree(...args);
    if (copied.ok && args[0] === `${HOME}/.factory`) deps.seed(path, late);
    return copied;
  } },
});
const lineTexts = (output: CommandOutput): string[] => output.lines.map((line) => line.text);

const edit = (deps: FakeDeps, path: string, from: string, to: string): void => {
  const before = text(deps, path);
  expect(before).toContain(from);
  deps.files.set(path, before.replace(from, to));
};

/** Cut a managed block and the blank lines after it from the file. Return the removed block. */
const cutBlock = (deps: FakeDeps, path: string, name: string): string => {
  const before = text(deps, path);
  const parsed = parseBlocks(before);
  const block = parsed.ok ? parsed.value.find((candidate) => candidate.name === name) : undefined;
  if (block === undefined) throw new Error(`expected block ${name}`);
  deps.files.set(path, `${before.slice(0, block.start)}${before.slice(block.end).replace(/^\n+/, '')}`);
  return before.slice(block.start, block.end);
};

const versionOf = (name: string): number => layer1Blocks.find((template) => template.name === name)?.version ?? 0;

/** The version of the manager block, on layer 2. */
const managerVersion = layer2Blocks.find((template) => template.name === 'manager')?.version ?? 0;

/** The templates of layer 1, with one block at its next version and a new text. */
const withBlock = (name: string, body: string): readonly BlockTemplate[] =>
  layer1Blocks.map((template) => (template.name === name ? { ...template, version: template.version + 1, body } : template));

/** Fixed templates use the sample node for the prefix check, also with test-only schema versions. */
const fixedBlocks = (templates: readonly BlockTemplate[]): Pick<UpgradeSpec, 'blocksOf'> => ({
  blocksOf: async (_config, _setup, _modesOf, guardsOf) => {
    await guardsOf(sampleConfig());
    return ok({ templates, renames: [], queueKey: softwareQueueKey, idleCompaction: false });
  },
});

const blocksSpec = (templates: readonly BlockTemplate[]): UpgradeSpec => ({ ...currentSpec, ...fixedBlocks(templates) });

/** A migration that sets the version key and adds the fields in `extra`. */
const step = (key: string, from: number, extra: Record<string, unknown> = {}): Migration => ({
  from,
  to: from + 1,
  apply: (raw) => ok({ ...(raw as Record<string, unknown>), [key]: from + 1, ...extra }),
});

const brokenStep = (from: number): Migration => ({ from, to: from + 1, apply: () => failure('boom') });

const configAt = (target: number, migrations: readonly Migration[]): UpgradeFile => {
  const schema = z.looseObject({ schema: z.literal(target) });
  return {
    spec: { file: 'factory.yaml', key: 'schema', supported: target, schema },
    parse: parseYamlText,
    migrations,
    finish: finisher(schema, (value) => `${JSON.stringify(value)}\n`),
  };
};

const stateAt = (target: number, migrations: readonly Migration[]): UpgradeFile => {
  const schema = z.looseObject({ schema_version: z.literal(target), blocks: z.record(z.string(), z.number()) });
  return {
    spec: { file: '.factory/node.json', key: 'schema_version', supported: target, schema },
    parse: parseJsonText,
    migrations,
    finish: finisher(schema, jsonText),
  };
};

describe('upgrade: guard config finishers', () => {
  const localRaw = () => ({ schema: 1, ...localOf(sampleConfig()) });

  it('keeps the value of every guard with a key through both config finishers', () => {
    const sample = sampleConfig();
    const ids = guardsFor(sample.entry).filter((guard) => !guard.fixed).map((guard) => guard.id);
    const raw = {
      schema: 2,
      ...sample.core,
      recipe: sample.recipe,
      guards: Object.fromEntries(ids.map((id, index) => [id, index % 2 === 0 ? 'on' : 'off'])),
      shared_guards: Object.fromEntries(ids.map((id) => [id, 'on'])),
    };
    const shared = currentSpec.config.finish(raw);
    const local = currentSpec.local.finish(currentSpec.localPartOf(raw));
    expect(shared.ok, shared.ok ? undefined : shared.error.message).toBe(true);
    expect(local.ok, local.ok ? undefined : local.error.message).toBe(true);
    expect(shared.ok && local.ok && parseConfigTexts(shared.value, local.value)).toMatchObject({
      ok: true,
      value: { core: { guards: raw.guards, shared_guards: raw.shared_guards } },
    });
  });

  it('drops only retired ids and gives one notice for all of them', () => {
    const raw = {
      ...localRaw(),
      guards: { 'retired-fixture-guard': 'off', 'another-retired-guard': 'on', 'install-rules': 'off' },
    };
    const file = localFinisher(['retired-fixture-guard', 'another-retired-guard']);
    const finished = file.finish(raw);
    expect(finished).toMatchObject({ ok: true });
    if (!finished.ok) return;
    expect(parseYamlText(finished.value)).toEqual({ ok: true, value: { ...raw, guards: { 'install-rules': 'off' } } });
    expect(finished.value).not.toContain('retired');
    expect(file.notices(raw)).toEqual(['Removed retired guard ids: retired-fixture-guard, another-retired-guard.']);
    expect(raw.guards).toHaveProperty('retired-fixture-guard', 'off');
  });

  it('gives no retired-id notice when the raw file has no retired entry', () => {
    const file = localFinisher(['retired-fixture-guard']);
    expect(file.notices({ ...localRaw(), guards: { 'install-rules': 'on' } })).toEqual([]);
    expect(file.notices(localRaw())).toEqual([]);
  });

  it.each([null, [], { ...localRaw(), guards: [] }, { ...localRaw(), guards: null }, { ...localRaw(), guards: { 'install-rules': 'invalid' } }])(
    'refuses malformed local config instead of a partial rewrite',
    (raw) => expect(localFinisher(['retired-fixture-guard']).finish(raw)).toMatchObject({ ok: false }),
  );
});

describe('upgrade: effective guard values', () => {
  const STORE = '/state/factory/guard-records.json';
  const OFF: GuardValues = { 'install-rules': 'off', 'resume-routines': 'off', 'approval-merge': 'off', 'approval-release': 'off' };

  const seedGuards = (deps: FakeDeps, values: GuardValues = OFF): void => {
    deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify(values)}\n`);
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, prefix: null,
      values: Object.fromEntries(Object.entries(values).map(([id, value]) => [id, { value, at: '2030-01-02T03:04:05.678Z' }])),
    }] }));
  };

  it.each(Object.keys(OFF))('renders the confirmed off value of %s and keeps every effective value with one store read', async (id) => {
    const { deps } = await makeNode();
    seedGuards(deps, { [id]: 'off' });
    const config = await loadConfig(deps, HOME);
    if (!config.ok) throw new Error(config.error.message);
    const before = await readGuardState(deps, HOME, config.value, 'always');
    const local = text(deps, LOCAL);
    const store = text(deps, STORE);
    const counted = countReadsOf(deps, STORE);
    success(await upgrade(counted.deps));
    const templates = blockTemplatesFor(blockInputOf(config.value, {
      coordinator: fileTemplates.setupCoordinator, worker: fileTemplates.setupWorker,
    }, config.value.core.approval, before.values));
    expect((await inspectBlocks(deps, HOME, templates)).every((block) => planBlock(block, false).action === 'current')).toBe(true);
    expect(counted.count()).toBe(1);
    expect(text(deps, LOCAL)).toBe(local);
    expect(text(deps, STORE)).toBe(store);
    expect((await readGuardState(deps, HOME, config.value, 'always')).values).toEqual(before.values);
  });

  it('plans confirmed off text in a dry run without a write', async () => {
    const { deps } = await makeNode();
    seedGuards(deps);
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(output.json).toMatchObject({ changed: true, blocks: expect.arrayContaining([
      expect.objectContaining({ name: 'worker', action: 'render' }),
      expect.objectContaining({ name: 'coordinator', action: 'render' }),
    ]) });
    expect(snapshot(deps)).toEqual(before);
  });

  it.each(['missing', 'on', 'other-node', 'other-root', 'invalid', 'link', 'shared'] as const)(
    'writes nothing when the off value has no matching record: %s', async (fault) => {
      const links: Record<string, string> = {};
      const { deps } = await makeNode({ links });
      seedGuards(deps, { 'install-rules': 'off' });
      if (fault === 'missing') deps.files.delete(STORE);
      if (fault === 'on') deps.seed(STORE, text(deps, STORE).replace('"value":"off"', '"value":"on"'));
      if (fault === 'other-node') deps.seed(STORE, text(deps, STORE).replace('"node":"demo"', '"node":"other"'));
      if (fault === 'other-root') deps.seed(STORE, text(deps, STORE).replace(HOME, '/w/other'));
      if (fault === 'invalid') deps.seed(STORE, '{invalid');
      if (fault === 'shared') deps.seed(CONFIG, `${text(deps, CONFIG)}\nshared_guards: {install-rules: on}\n`);
      if (fault === 'link') {
        deps.files.delete(STORE);
        links[STORE] = '/outside/store';
        const folder = layoutOf(HOME).coordinatorDir;
        const deny = await ownDenyRulesOf(deps, HOME, folder);
        if (!deny.ok) throw new Error(deny.error.message);
        deps.seed(`${folder}/.claude/settings.local.json`, JSON.stringify({ ...ownSettingsEntries, permissions: { deny: deny.value.rules } }));
      }
      const before = snapshot(deps);
      const result = await upgrade(deps, currentSpec, { dryRun: fault === 'invalid' || fault === 'link' });
      if (fault === 'invalid' || fault === 'link') expect(exitCodeOf[refusal(result).kind]).toBe(4);
      else expect(success(result).json).toMatchObject({ changed: false });
      expect(snapshot(deps)).toEqual(before);
    },
  );

  it.each(['mismatch', 'invalid'] as const)('refuses a real upgrade before any write on a prefix or store fault: %s', async (fault) => {
    const { deps } = await makeNode();
    if (fault === 'invalid') deps.seed(STORE, 'invalid');
    else deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: {},
      prefix: { hash: sha256Hex('another prefix'), at: '2030-01-02T03:04:05.678Z' },
    }] }));
    deps.modes.set(LOCAL, 0o644);
    const before = snapshot(deps);
    const counted = countReadsOf(deps, STORE);
    const result = await upgrade(counted.deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(exitCodeOf[result.error.kind]).toBe(4);
    expect(snapshot(deps)).toEqual(before);
    expect(deps.modes.get(LOCAL)).toBe(0o644);
    expect(counted.count()).toBe(1);
  });

  it.each([false, true])('names a prefix mismatch in a dry run and writes nothing (json: %s)', async (json) => {
    const { deps, gitSince } = await makeNode();
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: {},
      prefix: { hash: sha256Hex('another prefix'), at: '2030-01-02T03:04:05.678Z' },
    }] }));
    const before = snapshot(deps);
    const counted = countReadsOf(deps, STORE);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['upgrade', '--dry-run', '--home', HOME, ...(json ? ['--json'] : [])], counted.deps, {
      isTTY: false, stdout: async (text) => { stdout.push(text); }, stderr: async (text) => { stderr.push(text); },
    });
    expect(code).toBe(4);
    expect(stderr.join('')).toContain('the owner prefix differs from its record');
    expect(stderr.join('')).toContain('factory guard confirm');
    if (json) expect(JSON.parse(stdout.join(''))).toMatchObject({ schema: 'factory.error/v1', error: {
      kind: 'safety', message: 'the owner prefix differs from its record', hint: expect.stringContaining('factory guard confirm'),
    } });
    else expect(stdout).toEqual([]);
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
    expect(settingWrites(gitSince())).toEqual([]);
    expect(counted.count()).toBe(1);
  });

  it.each([false, true])('names an invalid guard store in a dry run and writes nothing (json: %s)', async (json) => {
    const { deps, gitSince } = await makeNode();
    deps.seed(STORE, 'invalid');
    const before = snapshot(deps);
    const counted = countReadsOf(deps, STORE);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['upgrade', '--dry-run', '--home', HOME, ...(json ? ['--json'] : [])], counted.deps, {
      isTTY: false, stdout: async (text) => { stdout.push(text); }, stderr: async (text) => { stderr.push(text); },
    });
    expect(code).toBe(4);
    expect(stderr.join('')).toContain(STORE);
    expect(stderr.join('')).toContain('factory doctor');
    if (json) expect(JSON.parse(stdout.join(''))).toMatchObject({ schema: 'factory.error/v1', error: {
      kind: 'safety', message: expect.stringContaining(STORE), hint: expect.stringContaining('factory doctor'),
    } });
    else expect(stdout).toEqual([]);
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
    expect(settingWrites(gitSince())).toEqual([]);
    expect(counted.count()).toBe(1);
  });

  it('refuses a prefix mismatch before consent can save a changed setup acceptance', async () => {
    const { deps } = await makeNode();
    const setupFile = `${HOME}/setup/coordinator.md`;
    deps.seed(setupFile, `${text(deps, setupFile)}\nA changed instruction.\n`);
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: {},
      prefix: { hash: sha256Hex('another prefix'), at: '2030-01-02T03:04:05.678Z' },
    }] }));
    const before = snapshot(deps);
    const asked: string[] = [];
    const result = await upgrade({ ...deps, stdinIsTTY: true, stdoutIsTTY: true, prompt: async (question) => {
      asked.push(question);
      return ok('y');
    } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toBe('the owner prefix differs from its record');
    expect(asked).toEqual([]);
    expect(snapshot(deps)).toEqual(before);
  });

  it.each([false, true])('requires the prefix check before consent or writes (dry run: %s)', async (dryRun) => {
    const { deps, gitSince } = await makeNode();
    const setupFile = `${HOME}/setup/coordinator.md`;
    deps.seed(setupFile, `${text(deps, setupFile)}\nA changed instruction.\n`);
    deps.modes.set(LOCAL, 0o644);
    const spec: UpgradeSpec = { ...currentSpec, blocksOf: async () => ok({
      templates: withBlock('worker', 'Updated worker text.'), renames: [], queueKey: softwareQueueKey, idleCompaction: false,
    }) };
    const before = snapshot(deps);
    const asked: string[] = [];
    const result = await upgrade({ ...deps, stdinIsTTY: true, stdoutIsTTY: true, prompt: async (question) => {
      asked.push(question);
      return ok('y');
    } }, spec, { dryRun });
    expect(result).toMatchObject({ ok: false, error: {
      kind: 'failure', message: 'The owner prefix check did not complete. Nothing changed.',
    } });
    expect(asked).toEqual([]);
    expect(snapshot(deps)).toEqual(before);
    expect(deps.modes.get(LOCAL)).toBe(0o644);
    expect(gitWrites(gitSince())).toEqual([]);
    expect(settingWrites(gitSince())).toEqual([]);
  });

  it('shows the no-key notice only in a dry run with no new json key', async () => {
    const { deps } = await makeNode();
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [] }));
    const before = snapshot(deps);
    const counted = countReadsOf(deps, STORE);
    const dry = success(await upgrade(counted.deps, currentSpec, { dryRun: true }));
    expect(dry.lines.filter((line) => line.text.includes('No guards key'))).toEqual([
      { level: 'ok', text: 'No guards key: every guard is on.' },
    ]);
    expect(counted.count()).toBe(1);
    expect(snapshot(deps)).toEqual(before);
    const real = success(await upgrade(deps));
    expect(real.lines.some((line) => line.text.includes('No guards key'))).toBe(false);
    expect(Object.keys(dry.json)).toEqual(Object.keys(real.json));
  });

  it('omits the no-key notice for an explicit guards key', async () => {
    const { deps } = await makeNode();
    seedGuards(deps, {});
    expect(success(await upgrade(deps, currentSpec, { dryRun: true })).lines.some((line) => line.text.includes('No guards key'))).toBe(false);
  });

  it('keeps the all-on setup allowance in the size warning when install text is off', async () => {
    const { deps } = await makeNode();
    seedGuards(deps, { 'install-rules': 'off' });
    const setup = 'x'.repeat(roleText.maxChars);
    deps.seed(`${HOME}/setup/roles/worker.md`, setup);
    await acceptFiles(deps, HOME, 'demo', ['setup/coordinator.md', 'setup/roles/worker.md']);
    const config = await loadConfig(deps, HOME);
    if (!config.ok) throw new Error(config.error.message);
    const free = roleText.maxChars - composeRoleText(workerFileTemplatesFor(config.value, null, allOn)).length - roleText.joiner.length;
    const size = composeRoleText(workerFileTemplatesFor(config.value, setup, { 'install-rules': 'off' })).length;
    const output = success(await upgrade(deps));
    expect(output.warnings).toEqual([
      `${roleText.tooLargeText(size, 'characters')}. ${roleText.remedies.shorten(free, 'factory upgrade')}`,
    ]);
  });

  it('keeps guard values and their effective state through a split config rewrite', async () => {
    const { handler } = gitHandler({ saves: { [`${HOME}/.factory`]: { files: { 'roadmaps/README.md': OLD_ROADMAPS_README } } } });
    const deps = createFakeDeps({ cwd: '/w', env: { PATH: '/bin', ...INDEX_ENV }, run: handler });
    seedSchema1Node(deps, HOME);
    const guards: GuardValues = { 'install-rules': 'off', 'resume-routines': 'on', 'approval-merge': 'off' };
    const shared = { 'approval-merge': 'on' };
    deps.seed(CONFIG, `${text(deps, CONFIG)}\nguards: ${JSON.stringify(guards)}\nshared_guards: ${JSON.stringify(shared)}\n`);
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, prefix: null,
      values: Object.fromEntries(Object.entries(guards).map(([id, value]) => [id, { value, at: '2030-01-02T03:04:05.678Z' }])),
    }] }));
    const counted = countReadsOf(deps, STORE);
    success(await upgrade(counted.deps));
    expect(counted.count()).toBe(1);
    const config = await loadConfig(deps, HOME);
    if (!config.ok) throw new Error(config.error.message);
    expect(config.value.core).toMatchObject({ guards, shared_guards: shared });
    const state = await readGuardState(deps, HOME, config.value, 'always');
    expect(state.values).toMatchObject({ 'install-rules': 'off', 'resume-routines': 'on', 'approval-merge': 'on' });
    // The migrated config is not on disk when the upgrade reads its guard values, so an off value has no proof yet: every guard is on.
    const templates = blockTemplatesFor(blockInputOf(config.value, { coordinator: null, worker: null }, config.value.core.approval, allOn));
    expect((await inspectBlocks(deps, HOME, templates)).every((block) => planBlock(block, false).action === 'current')).toBe(true);
  });

  it('keeps every new local guard value and comment through an upgrade rewrite, with no record change', async () => {
    const { deps } = await makeNode({ newLocalGuards: true });
    const config = await loadConfig(deps, HOME);
    if (!config.ok) throw new Error(config.error.message);
    const guards = guardsFor(config.value.entry).filter((guard) => !guard.fixed);
    const before = text(deps, LOCAL);
    for (const guard of guards) expect(before).toContain(`  ${guard.id}: "off"    # ${guard.harm ? 'H: ' : ''}${guard.keepsSafe}`);
    deps.seed(STORE, guardStoreText('demo', HOME, guards.map(({ id }) => id), deps.now()));
    const saved = text(deps, STORE);
    deps.seed(LOCAL, `${before}  ${guardIds.cloneRules}: off # remove this key\n`);
    success(await upgrade(deps));
    expect(text(deps, LOCAL)).toBe(before);
    expect(text(deps, STORE)).toBe(saved);
    expect(deps.atomicWrites).not.toContain(STORE);
  });

  it('prints one notice when the local rewrite drops retired guard ids and keeps other values', async () => {
    const { deps } = await makeNode();
    deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: {retired-fixture-guard: off, install-rules: off}\n`);
    const file = localFinisher(['retired-fixture-guard']);
    const spec: UpgradeSpec = { ...currentSpec, ...fixedBlocks(layer1Blocks), local: {
      ...currentSpec.local,
      spec: { ...currentSpec.local.spec, supported: 2, schema: z.looseObject({ schema: z.literal(2) }) },
      migrations: [step('schema', 1)],
      notices: file.notices,
      finish: (raw) => {
        const finished = file.finish(isRecord(raw) ? { ...raw, schema: 1 } : raw);
        return finished.ok ? ok(finished.value.replace('schema: 1', 'schema: 2')) : finished;
      },
    } };
    const dry = success(await upgrade(deps, spec, { dryRun: true }));
    const valueWarning = 'factory.local.yaml: The value rewrite does not keep comments or key order.';
    expect(dry.warnings.filter((line) => line.includes('key order'))).toEqual([valueWarning]);
    expect(deps.files.has(`${BACKUP}/factory.local.yaml`)).toBe(false);
    const output = success(await upgrade(deps, spec));
    expect(output.warnings.filter((line) => line.includes('key order'))).toEqual([
      `${valueWarning} The backup is in .factory/backups/2030-01-02T03-04-05-678Z.`,
    ]);
    expect(deps.files.has(`${BACKUP}/factory.local.yaml`)).toBe(true);
    expect(lineTexts(output).filter((line) => line.includes('Removed retired guard ids:'))).toEqual([
      'Removed retired guard ids: retired-fixture-guard.',
    ]);
    expect(parseYamlText(text(deps, LOCAL))).toMatchObject({ ok: true, value: { guards: { 'install-rules': 'off' } } });
    expect(text(deps, LOCAL)).not.toContain('retired-fixture-guard');
  });

  describe('a key of a fixed guard that the owner wrote by hand', () => {
    const id = guardIds.cloneRules;
    const note = '# a note of the owner    # with four spaces';
    const cases = [
      ['the local file', LOCAL, `guards: {${id}: off, install-rules: off}`, 'guards: { install-rules: off }',
        guardConfigWords.droppedFixed(files.localConfig, [`guards.${id}`])],
      ['the shared file', CONFIG, `shared_guards: {${id}: on, install-rules: on}`, 'shared_guards: { install-rules: on }',
        guardConfigWords.droppedFixed(files.config, [`shared_guards.${id}`])],
    ] as const;

    it.each(cases)('removes the key from %s with one notice, changes only the line of the key, and leaves nothing to upgrade', async (_name, path, line, kept, notice) => {
      const { deps } = await makeNode();
      const before = `${text(deps, path)}\n${note}\n`;
      deps.seed(path, `${before}${line}\n`);
      const output = success(await upgrade(deps));
      expect(lineTexts(output).filter((entry) => entry === notice)).toHaveLength(1);
      expect(output.warnings).not.toContainEqual(expect.stringContaining('key order'));
      expect(notice).toBe(path === LOCAL
        ? `factory.local.yaml: remove guards.${id}, because a fixed guard has no setting.`
        : `factory.yaml: remove shared_guards.${id}, because a fixed guard has no setting.`);
      // Every other line, with the comment that the owner wrote by hand, stays byte for byte.
      expect(text(deps, path)).toBe(`${before}${kept}\n`);
      expect(lineTexts(success(await upgrade(deps)))).toContain('Nothing to upgrade.');
    });

    it.each(cases)('keeps an edit of %s made after the backup', async (_name, path, line) => {
      const { deps, gitSince } = await makeNode();
      deps.seed(path, `${text(deps, path)}\n${line}\n`);
      const late = `${text(deps, path)}# Later owner note.\n`;
      const error = refusal(await upgrade(editAfterBackup(deps, path, late)));
      expect(error.message).toContain(`${relative(HOME, path)} (your edit stays)`);
      expect(error.hint).toMatch(/run "factory upgrade" again\./i);
      expect(text(deps, path)).toBe(late);
      expect(gitWrites(gitSince())).toEqual([]);
      expect(settingWrites(gitSince())).toEqual([]);
    });

    it.each(cases)('names the removal from %s in a dry run and changes no file', async (_name, path, line, _kept, notice) => {
      const { deps } = await makeNode();
      deps.seed(path, `${text(deps, path)}\n${line}\n`);
      const before = snapshot(deps);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(lineTexts(output)).toEqual(expect.arrayContaining([notice, 'Dry run: no file was changed.']));
      expect(snapshot(deps)).toEqual(before);
    });
  });

  describe('a guard record whose root differs from the factory folder only in letter case', () => {
    const FOLDED = '/w/Node';
    const TERMINAL = { stdinIsTTY: true, stdoutIsTTY: true } as const;
    /** A volume that ignores letter case: the real path and the entry of the factory folder in any letter case are those of the folder. */
    const caseBlind = (deps: FakeDeps): Deps => {
      const exact = (path: string): string => (path.toLowerCase() === HOME ? HOME : path);
      return { ...deps, fs: { ...deps.fs,
        realpath: async (path) => deps.fs.realpath(exact(path)),
        lstatInfo: async (path) => deps.fs.lstatInfo(exact(path)),
      } };
    };
    /** A node whose local file sets install rules off, with the record of that value under the root in other letter case. */
    const foldedNode = async (): Promise<FakeDeps> => {
      const { deps } = await makeNode();
      seedGuards(deps, { 'install-rules': 'off' });
      deps.seed(STORE, guardStoreText('demo', FOLDED, ['install-rules'], deps.now()));
      return deps;
    };
    const runOf = async (argv: readonly string[], deps: Deps) => {
      const sink = captureSink();
      const code = await runCli([...argv], deps, sink);
      return { code, out: sink.out.join(''), err: sink.errors.join('') };
    };

    it('writes the record again with the exact root in the owner channel, and its off value counts after that', async () => {
      const deps = await foldedNode();
      const result = await runOf(['upgrade', '--home', HOME], { ...caseBlind(deps), ...TERMINAL });
      expect(result.code, result.err).toBe(0);
      expect(result.out).toContain(guardRecordWords.caseRewritten);
      expect(JSON.parse(text(deps, STORE))).toMatchObject({ records: [{ node: 'demo', root: HOME, values: { 'install-rules': { value: 'off' } } }] });
      const config = await loadConfig(deps, HOME);
      if (!config.ok) throw new Error(config.error.message);
      expect((await readGuardState(deps, HOME, config.value, 'always')).values['install-rules']).toBe('off');
    });

    it.each([
      ['inside a factory session', [], (deps: Deps): Deps => ({ ...deps, ...TERMINAL, env: { ...deps.env, [env.session]: 'demo' } })],
      ['inside a Claude Code session', [], (deps: Deps): Deps => ({ ...deps, ...TERMINAL, env: { ...deps.env, [env.claudeCode]: '1' } })],
      ['with no terminal', [], (deps: Deps): Deps => deps],
      ['in a dry run', ['--dry-run'], (deps: Deps): Deps => ({ ...deps, ...TERMINAL })],
    ])('writes no record %s, and keeps the letter case stop with its remedy', async (_name, flags, channel) => {
      const deps = await foldedNode();
      const store = text(deps, STORE);
      const result = await runOf(['upgrade', '--home', HOME, ...flags], channel(caseBlind(deps)));
      expect(result.code).toBe(4);
      expect(result.err).toContain(guardRecordWords.caseMismatch);
      expect(result.err).toContain(guardRecordWords.caseRemedy);
      expect(guardRecordWords.caseRemedy).toContain(commandText(commands.upgrade));
      expect(text(deps, STORE)).toBe(store);
    });

    it('names the cause when the record cannot be written again, and keeps the letter case stop with its remedy', async () => {
      const deps = await foldedNode();
      deps.seed(userFileLockPath(STORE), 'other-holder\n');
      const store = text(deps, STORE);
      const result = await runOf(['upgrade', '--home', HOME], { ...caseBlind(deps), ...TERMINAL });
      expect(result.code).toBe(4);
      expect(result.err).toContain(guardRecordWords.caseMismatch);
      expect(result.err).toContain(guardRecordWords.lockBusy);
      expect(result.err).toContain(guardRecordWords.caseRemedy);
      expect(text(deps, STORE)).toBe(store);
    });

    it('keeps the record and the stop when the command cannot prove the local values', async () => {
      const deps = await foldedNode();
      const store = text(deps, STORE);
      const guarded = { ...caseBlind(deps), ...TERMINAL, guards: { read: async () => ({
        home: HOME, values: {}, state: unprovedState(guardRecordWords.unproved),
      }) } };
      const error = refusal(await runUpgrade(guarded, { home: HOME, dryRun: false, overwrite: [], yes: true }, currentSpec));
      expect(error.message).toBe(guardRecordWords.caseMismatch);
      expect(text(deps, STORE)).toBe(store);
    });

    it('writes no record when the real path of the stored root is another folder, and keeps the letter case stop', async () => {
      const deps = await foldedNode();
      deps.seedDir(FOLDED);
      const store = text(deps, STORE);
      const result = await runOf(['upgrade', '--home', HOME], { ...deps, ...TERMINAL });
      expect(result.code).toBe(4);
      expect(result.err).toContain(guardRecordWords.caseMismatch);
      expect(text(deps, STORE)).toBe(store);
    });
  });
});

describe('upgrade: file limits', () => {
  it.each([CONFIG, LOCAL])('refuses invalid UTF-8 in a comment of %s, even without migrations', async (path) => {
    const { deps, gitSince } = await makeNode({ newLocalGuards: true });
    deps.seed(path, `${text(deps, path)}\n# Owner note: \uFFFD\n`);
    deps.invalidUtf8.add(path);
    const before = snapshot(deps);
    const result = await upgrade(deps);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(`cannot read ${path}: the bytes are not valid UTF-8`) } });
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it.each([
    ['too many bytes', (deps: FakeDeps) => deps.seed(CLAUDE, `${text(deps, CLAUDE)}\n${'x'.repeat(maxFileBytes)}`), `larger than ${maxFileBytes} bytes`],
    ['invalid UTF-8', (deps: FakeDeps) => deps.invalidUtf8.add(CLAUDE), 'the bytes are not valid UTF-8'],
  ] as const)('refuses %s in the coordinator file before any write', async (_name, fault, reason) => {
    const { deps, gitSince } = await makeNode({ newLocalGuards: true });
    fault(deps);
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(error.message).toContain(`cannot read ${CLAUDE}: ${reason}`);
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
    expect(settingWrites(gitSince())).toEqual([]);
  });

  it.each([true, false])('refuses a block replacement that exceeds the file limit (dry run: %s)', async (dryRun) => {
    const { deps, gitSince } = await makeNode();
    const parsed = parseBlocks(text(deps, CLAUDE));
    expect(parsed.ok).toBe(true);
    const block = parsed.ok ? parsed.value.find((entry) => entry.name === 'coordinator') : undefined;
    expect(block).toBeDefined();
    if (block === undefined) return;
    const short = renderBlock({ name: block.name, version: 1, body: '' });
    if (!short.ok) throw new Error(short.error.message);
    const base = replaceBlock(text(deps, CLAUDE), block, short.value);
    deps.seed(CLAUDE, `${base}${'x'.repeat(maxFileBytes - Buffer.byteLength(base))}`);
    const before = snapshot(deps);
    const result = await upgrade(deps, currentSpec, { dryRun });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(`coordinator/CLAUDE.md would be larger than ${maxFileBytes} bytes`) } });
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });
});

describe('upgrade: local doc folders', () => {
  it('keeps a folder map when it updates the local config', async () => {
    const { deps } = await makeNode();
    deps.seed(LOCAL, `${text(deps, LOCAL)}\ndoc_folders:\n  guides: "/srv/Team Guides"\n`);
    expect((await upgrade(deps)).ok).toBe(true);
    expect(parseYamlText(text(deps, LOCAL))).toMatchObject({ ok: true, value: { doc_folders: { guides: '/srv/Team Guides' } } });
  });
});

describe('upgrade: when nothing changes', () => {
  it('changes no file and runs no git command when all is current', async () => {
    const { deps, gitSince } = await makeNode();
    const before = snapshot(deps);
    const output = success(await upgrade(deps));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(output.json).toMatchObject({
      schema: 'factory.upgrade/v1',
      home: HOME,
      changed: false,
      dryRun: false,
      backup: null,
      committed: false,
      config: { from: C, to: C },
      state: { from: S, to: S },
    });
    expect(output.failed).toBe(false);
    expect(snapshot(deps)).toEqual(before);
    expect(gitSince().filter(notAGuardRead)).toEqual([]);
  });

  it('skips a missing block with a warning, and does not create it', async () => {
    const { deps } = await makeNode();
    deps.files.delete(WORKER);
    const output = success(await upgrade(deps));
    expect(output.warnings).toEqual([
      'block worker is missing. Run "factory upgrade --overwrite worker" to add it.',
      'block worker-context is missing. Run "factory upgrade --overwrite worker-context" to add it.',
      'block setup-worker is missing. Run "factory upgrade --overwrite setup-worker" to add it.',
    ]);
    expect(output.json).toMatchObject({ changed: false });
    expect(deps.files.has(WORKER)).toBe(false);
  });
});

describe('upgrade: the root .gitignore', () => {
  const STATE_DIR = `${HOME}/.factory`;
  const OLD_PART = `${SHARE_LIST_BEGIN}\n/*\n!/.gitignore\n${SHARE_LIST_END}\n`;
  const MINE = '# mine\n!/notes.md\nnode_modules/\n';
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

  it('renders the factory part and keeps the exact old root file in the full backup', async () => {
    const { deps, gitSince } = await makeNode();
    const old = `# top\r\n${OLD_PART}${MINE}# café`;
    deps.files.set(GITIGNORE, old);
    const output = success(await upgrade(deps));
    expect(text(deps, GITIGNORE)).toBe(`# top\r\n${SHARE_LIST_PART}${MINE}# café`);
    expect(text(deps, `${BACKUP}/.gitignore`)).toBe(old);
    expect(text(deps, `${BACKUP}/.factory/.gitignore`)).toBe(text(deps, `${STATE_DIR}/.gitignore`));
    expect(output.json).toMatchObject({ changed: true, gitignore: 'render', rootRepo: false, committed: false });
    expect(output.lines.at(-1)?.text).toMatch(/^Changed 1 file\./);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it.each(['edit', 'create'] as const)('stops a root-only upgrade before backup when another writer makes an %s', async (change) => {
    const { deps, gitSince } = await makeNode();
    const lock = `${STATE_DIR}/locks/${stateLock.name}${stateLock.lock.suffix}`;
    if (change === 'edit') deps.seed(GITIGNORE, OLD_PART);
    else deps.files.delete(GITIGNORE);
    deps.seed(lock, '1\n');
    const before = snapshot(deps);
    before.delete(lock);
    before.set(GITIGNORE, MINE);
    const sleep = async (ms: number): Promise<void> => {
      await deps.sleep(ms);
      deps.seed(GITIGNORE, MINE);
      deps.files.delete(lock);
    };

    const result = await upgrade({ ...deps, sleep });

    expect(result).toMatchObject({ ok: false, error: { message: '.gitignore changed during the run. Run "factory upgrade" again' } });
    expect(deps.sleeps).toEqual([stateLock.lock.waitMs]);
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('keeps an edit made after the backup and before the write', async () => {
    const { deps } = await makeNode();
    deps.seed(GITIGNORE, OLD_PART);
    const fs = { ...deps.fs, copyTree: async (...args: Parameters<FakeDeps['fs']['copyTree']>) => {
      const copied = await deps.fs.copyTree(...args);
      if (args[0] === STATE_DIR) deps.seed(GITIGNORE, MINE);
      return copied;
    } };

    expect(await upgrade({ ...deps, fs })).toMatchObject({
      ok: false, error: { message: expect.stringContaining('.gitignore (your edit stays)') },
    });
    expect(text(deps, GITIGNORE)).toBe(MINE);
  });

  it('puts the factory part at the top of a file with no marker lines, and keeps the old lines below it', async () => {
    const { deps } = await makeNode();
    const old = 'node_modules/\n*.log\nlast line with no line break';
    deps.files.set(GITIGNORE, old);
    const output = success(await upgrade(deps));
    expect(text(deps, GITIGNORE)).toBe(`${SHARE_LIST_PART}\n${old}`);
    expect(output.json).toMatchObject({ gitignore: 'add' });
  });

  it('gives a file that holds only blanks the factory part alone', async () => {
    const { deps } = await makeNode();
    deps.files.set(GITIGNORE, '\n  \n');
    success(await upgrade(deps));
    expect(text(deps, GITIGNORE)).toBe(SHARE_LIST_PART);
  });

  it('makes the file when it is missing', async () => {
    const { deps } = await makeNode();
    deps.files.delete(GITIGNORE);
    const output = success(await upgrade(deps));
    expect(text(deps, GITIGNORE)).toBe(SHARE_LIST_PART);
    expect(output.json).toMatchObject({ changed: true, gitignore: 'create' });
  });

  it('changes nothing when the part is current, also when the person has lines of their own', async () => {
    const { deps } = await makeNode();
    deps.files.set(GITIGNORE, `${MINE}${SHARE_LIST_PART}!/more.md\n`);
    const writes = deps.atomicWrites.length;
    const output = success(await upgrade(deps));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(output.json).toMatchObject({ changed: false, gitignore: 'current', rootRepo: false });
    expect(deps.atomicWrites).toHaveLength(writes);
  });

  it('names the change in a dry run and writes nothing', async () => {
    const { deps } = await makeNode();
    deps.files.set(GITIGNORE, `${OLD_PART}${MINE}`);
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain('.gitignore: render the share list again. Your lines stay as they are.');
    expect(output.json).toMatchObject({ changed: true, dryRun: true, gitignore: 'render' });
    expect(snapshot(deps)).toEqual(before);
  });

  it.each([false, true])('warns once about escaped and clipped dropped lines (dry run: %s)', async (dryRun) => {
    const { deps } = await makeNode();
    const long = 'x'.repeat(200);
    const dropped = ['!local\t\x1b.md', long, 'extra-1', 'extra-2', 'extra-3', 'extra-4'];
    deps.seed(GITIGNORE, OLD_PART.replace(SHARE_LIST_END, `${dropped.join('\n')}\n${SHARE_LIST_END}`));

    const output = success(await upgrade(deps, currentSpec, { dryRun }));
    const warnings = output.lines.filter(({ level, text }) => level === 'warn' && text.startsWith('.gitignore:'));
    expect(warnings).toEqual([{ level: 'warn', text: expect.stringMatching(/drop 6 lines.*!local\\t\\x1b\.md.*x+….*1 more.*after the end marker/) }]);
    expect(warnings[0]?.text).not.toMatch(/[\t\x1b]|extra-4/);
    expect(warnings[0]?.text).not.toContain(long);
    expect(lineTexts(output).join('\n')).not.toContain('Your lines stay as they are');
    expect(output.json).toMatchObject({ schema: 'factory.upgrade/v1', droppedShareLines: 6 });
    expect(JSON.stringify(output.json)).not.toMatch(/!local|extra-4|xxx/);
  });

  it('exits 1 for a marker line with no pair, names the fix, and writes nothing, also in a dry run', async () => {
    const { deps } = await makeNode();
    deps.files.set(GITIGNORE, `${MINE}${SHARE_LIST_BEGIN}\n/*\n`);
    const before = snapshot(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(error.message).toContain('marker line');
      expect(error.hint).toContain('Remove the marker lines from .gitignore');
    }
    expect(snapshot(deps)).toEqual(before);
  });

  it('exits 1 for a .gitignore that is not a file, and writes nothing', async () => {
    const { deps } = await makeNode();
    deps.files.delete(GITIGNORE);
    deps.seedDir(GITIGNORE);
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toBe('.gitignore is not a file');
    expect(snapshot(deps)).toEqual(before);
  });

  it('puts the file back when a later write fails', async () => {
    const { deps } = await makeNode();
    deps.files.set(GITIGNORE, `${OLD_PART}${MINE}`);
    const before = snapshot(deps);
    const failing = withFailingWrites(deps, (path, attempt) => path === NODE_JSON && attempt === 1);
    expect(refusal(await upgrade(failing, newer)).message).toContain('The files covered by the undo are as they were.');
    expect(text(deps, GITIGNORE)).toBe(before.get(GITIGNORE));
  });

  it('removes a file that it made when a later write fails', async () => {
    const { deps } = await makeNode();
    deps.files.delete(GITIGNORE);
    const failing = withFailingWrites(deps, (path, attempt) => path === NODE_JSON && attempt === 1);
    refusal(await upgrade(failing, newer));
    expect(deps.files.has(GITIGNORE)).toBe(false);
  });
});

describe('upgrade: the delete guard of the state repo', () => {
  const GUARD = `${HOME}/.factory/.git/${stateGuard.folder}`;
  const HOOK = `${GUARD}/${stateGuard.hookFiles[0]}`;
  const HOOKS = stateGuard.hookFiles.map((name) => `${GUARD}/${name}`);
  const SETTING = `config -- core.hooksPath ${GUARD}`;
  const COMMIT = 'update-ref chore: upgrade the state';
  const GUARD_BACKUP = `${HOME}/.factory/backups/2030-01-02T03-04-05-678Z-delete-guard`;
  const KEPT_LINE = `Kept the old text of the delete guard in ${relative(HOME, GUARD_BACKUP)}.`;
  const GUARD_LINE = '.factory/.git/factory-guard: write the delete guard hook and point core.hooksPath at it';
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

  const hookText = (): string => {
    const made = guardHookText(FAKE_PROGRAM_ARGV);
    if (!made.ok) throw new Error(made.error.message);
    return made.value;
  };
  /** A node whose guard is off: its hook file is gone. */
  const unguarded = async (options: Parameters<typeof makeNode>[0] = {}): Promise<Node> => {
    const node = await makeNode(options);
    expect(node.deps.files.delete(HOOK)).toBe(true);
    return node;
  };
  const backupsOf = (deps: FakeDeps): string[] => [...deps.files.keys()].filter((path) => path.startsWith(`${HOME}/.factory/backups/`));

  it('plans no step and names no line when the guard is on', async () => {
    const { deps } = await makeNode();
    const output = success(await upgrade(deps));
    expect(output.json).toMatchObject({ changed: false, stateGuard: 'current' });
    expect(lineTexts(output).join('\n')).not.toContain('delete guard');
  });

  it('plans the install for a factory with no guard: the dry run names it, changes nothing and the JSON holds stateGuard', async () => {
    const { deps, gitSince } = await unguarded();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain(GUARD_LINE);
    expect(output.json).toMatchObject({ changed: true, dryRun: true, stateGuard: 'install', committed: false, backup: null });
    expect(snapshot(deps)).toEqual(before);
    expect(gitSince().filter((command) => command.startsWith('config --'))).toEqual([]);
  });

  it('plans the install for each way that the guard is off: other hook bytes, an extra file, another mode, a missing hook file', async () => {
    for (const change of [
      (deps: FakeDeps) => deps.files.set(HOOK, '#!/bin/sh\nexit 0\n'),
      (deps: FakeDeps) => deps.seed(`${GUARD}/post-commit`, 'x'),
      (deps: FakeDeps) => deps.modes.set(HOOK, 0o644),
      (deps: FakeDeps) => deps.files.delete(HOOKS[1] ?? ''),
      (deps: FakeDeps) => deps.files.delete(HOOKS[2] ?? ''),
    ]) {
      const { deps } = await makeNode();
      change(deps);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(output.json).toMatchObject({ stateGuard: 'install' });
    }
  });

  it('stops before the guard changes if the run loses its lock in the backup', async () => {
    const { deps, gitSince } = await unguarded();
    const lock = join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
    const list = text(deps, INDEX);
    const error = refusal(await upgrade(editAfterBackup(deps, lock, 'Other command\n'), newer));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('this run no longer holds it');
    expect(error.message).toContain(relative(HOME, BACKUP));
    expect(error.message).toContain('This run did not change the factory list.');
    expect(deps.files.has(HOOK)).toBe(false);
    expect(text(deps, INDEX)).toBe(list);
    expect(text(deps, lock)).toBe('Other command\n');
    expect(settingWrites(gitSince())).toEqual([]);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('writes the guard and makes no backup and no commit when the guard is the only change', async () => {
    const { deps, gitSince } = await unguarded();
    const output = success(await upgrade(deps));
    expect(output.json).toMatchObject({ changed: true, stateGuard: 'install', backup: null, committed: false, blockBackups: [] });
    for (const hook of HOOKS) {
      expect(text(deps, hook)).toBe(hookText());
      expect(deps.modes.get(hook)).toBe(0o755);
    }
    expect(gitSince()).toContain(SETTING);
    expect(gitSince().some((command) => command.startsWith('add') || command.includes('commit'))).toBe(false);
    expect(backupsOf(deps)).toEqual([]);
    expect(lineTexts(output)).toContain('Wrote the delete guard in .factory/.git/factory-guard.');
  });

  it('keeps each edited hook and each extra entry before it writes only the guard', async () => {
    const { deps } = await makeNode();
    const edited = `${hookText()}echo mine\n`;
    deps.seed(HOOK, edited);
    deps.seed(`${GUARD}/post-commit`, 'my hook');
    const output = success(await upgrade(deps));
    expect(output.json).toMatchObject({ stateGuard: 'install', backup: null, committed: false, stateGuardBackup: relative(HOME, GUARD_BACKUP) });
    expect(lineTexts(output)).toContain(KEPT_LINE);
    expect(text(deps, `${GUARD_BACKUP}/${stateGuard.hookFiles[0]}`)).toBe(edited);
    expect(text(deps, `${GUARD_BACKUP}/post-commit`)).toBe('my hook');
    expect(text(deps, HOOK)).toBe(hookText());
    expect([...deps.files.keys()].some((path) => path.includes(stateGuard.copyWord))).toBe(false);
  });

  it('keeps the edited hook also when the state changes in the same run', async () => {
    const { deps } = await makeNode();
    deps.seed(HOOK, 'my hook');
    const output = success(await upgrade(deps, newer));
    expect(output.json).toMatchObject({ committed: true, stateGuardBackup: relative(HOME, GUARD_BACKUP) });
    expect(lineTexts(output)).toContain(KEPT_LINE);
    expect(text(deps, `${GUARD_BACKUP}/${stateGuard.hookFiles[0]}`)).toBe('my hook');
  });

  it.each([
    ['a plain path', ['/old/bin/node', '/old/lib/cli.js']],
    ['a path with a space and a quote', ['/old bin/node', "/old/it's/cli.js"]],
  ])('makes no backup of the hooks of the package for another program: %s', async (_name, argv) => {
    const { deps } = await makeNode();
    const old = guardHookText(argv);
    if (!old.ok) throw new Error(old.error.message);
    for (const hook of HOOKS) deps.seed(hook, old.value);
    const output = success(await upgrade(deps));
    expect(output.json).toMatchObject({ stateGuard: 'install' });
    expect(output.json).not.toHaveProperty('stateGuardBackup');
    expect(backupsOf(deps)).toEqual([]);
    expect(text(deps, HOOK)).toBe(hookText());
  });

  it('stops with exit 4 and changes nothing when an entry stands at the backup path', async () => {
    const { deps } = await makeNode();
    deps.seed(HOOK, 'my hook');
    deps.seed(`${GUARD_BACKUP}/mine`, 'mine');
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(relative(HOME, GUARD_BACKUP));
    expect(snapshot(deps)).toEqual(before);
  });

  it('keeps the 10 newest guard backups and the one of this run, and leaves each entry that is not ours', async () => {
    const { deps } = await makeNode();
    deps.seed(HOOK, 'my hook');
    const folder = `${HOME}/.factory/backups`;
    // Each of these backups is newer than the one of this run, because the clock of the machine went back.
    const names = Array.from({ length: 10 }, (_unused, index) => `2031-01-${String(index + 1).padStart(2, '0')}T00-00-00-000Z-delete-guard`);
    for (const name of names) deps.seed(`${folder}/${name}/pre-commit`, 'old');
    const file = `${folder}/2028-01-01T00-00-00-000Z-delete-guard`;
    const foreign = [file, `${folder}/my-delete-guard/pre-commit`, `${file}.keep/pre-commit`];
    for (const path of foreign) deps.seed(path, 'mine');
    success(await upgrade(deps));
    expect(text(deps, `${GUARD_BACKUP}/${stateGuard.hookFiles[0]}`)).toBe('my hook');
    for (const path of foreign) expect(text(deps, path)).toBe('mine');
    const left = names.filter((name) => deps.files.has(`${folder}/${name}/pre-commit`));
    // The file with the name of a guard backup is not ours, so it does not count.
    expect(left).toEqual(names.slice(1));
  });

  it('finds nothing to upgrade the second time', async () => {
    const { deps } = await unguarded();
    success(await upgrade(deps));
    const again = success(await upgrade(deps));
    expect(again.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(again.json).toMatchObject({ changed: false, stateGuard: 'current' });
  });

  describe.each(FOLDER_ORIGINS)('in %s', (_folder, origin) => {
    it.each(guardStatesOf(guardIds.deleteGuard))('writes the missing hook only while the delete guard counts as on: %s', async (_state, setup, on) => {
      const { deps } = await unguarded();
      const off = setup.off ?? [];
      registerRoot(deps, HOME, 'demo', [], origin);
      if (off.length > 0) deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify(Object.fromEntries(off.map((id) => [id, 'off'])))}\n`);
      if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME, '--json'], deps, sink), sink.errors.join('')).toBe(0);
      expect(JSON.parse(sink.out.join(''))).toMatchObject({ stateGuard: on ? 'install' : 'current' });
      expect(deps.files.has(HOOK)).toBe(on);
    });

    it('acts on one read of the guard values, with no other read of the guard store that could fail', async () => {
      const { deps } = await unguarded();
      registerRoot(deps, HOME, 'demo', [], origin);
      deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify({ [guardIds.deleteGuard]: 'off' })}\n`);
      deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.deleteGuard], deps.now()));
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME, '--json'], withStoreReadFault(deps, 2), sink), sink.errors.join('')).toBe(0);
      expect(JSON.parse(sink.out.join(''))).toMatchObject({ stateGuard: 'current' });
      expect(deps.files.has(HOOK)).toBe(false);
    });

    it('writes the missing hook when only the proof finds that the factory list names another node id', async () => {
      const { deps } = await unguarded();
      registerRoot(deps, HOME, OTHER_NODE_ID, [], origin);
      deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify({ [guardIds.deleteGuard]: 'off' })}\n`);
      deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.deleteGuard], deps.now()));
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME, '--json'], withFirstConfigReadFault(deps, HOME), sink), sink.errors.join('')).toBe(0);
      expect(JSON.parse(sink.out.join(''))).toMatchObject({ stateGuard: 'install' });
      expect(deps.files.has(HOOK)).toBe(true);
    });
  });

  it('writes the guard after the ready check and before the commit of the state files, and the commit holds no guard path', async () => {
    const { deps, gitSince } = await unguarded();
    const output = success(await upgrade(deps, newer));
    const git = gitSince();
    const [setting, ready, commit] = [git.indexOf(SETTING), git.findIndex((command) => command.startsWith('status')), git.indexOf(COMMIT)];
    expect(output.json).toMatchObject({ stateGuard: 'install', committed: true });
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(setting).toBeGreaterThan(ready);
    expect(setting).toBeLessThan(commit);
    expect(git.filter((command) => command.startsWith('update-index')).join('\n')).not.toContain(stateGuard.folder);
    expect(text(deps, HOOK)).toBe(hookText());
  });

  describe('a refusal before the first change leaves the guard as it was', () => {
    const STATE_DIR = `${HOME}/.factory`;
    const OTHER = '/other/hooks';
    const localSetting = async (deps: FakeDeps): Promise<string | null> => {
      const value = await stateConfigValue(deps, STATE_DIR, stateGuard.hooksPathKey, 'local');
      if (!value.ok) throw new Error(value.error.message);
      return value.value;
    };
    /** A node whose guard is off in three ways: another setting, a missing hook file, and an extra entry in the guard folder. */
    const offThreeWays = async (options: Parameters<typeof makeNode>[0] = {}): Promise<Node & { readonly writes: number }> => {
      const node = await unguarded(options);
      expect((await setStateConfig(node.deps, STATE_DIR, stateGuard.hooksPathKey, OTHER)).ok).toBe(true);
      node.deps.seed(`${GUARD}/post-commit`, 'x');
      return { ...node, writes: settingWrites(node.gitSince()).length };
    };

    it('changes no file, no folder, no mode and no setting when the ready check of the state repo refuses', async () => {
      const staged = (inner: RunHandler): RunHandler => (call) => (call.args.includes('status') ? exited(0, 'M  board.md\0') : inner(call));
      const { deps, gitSince, writes } = await offThreeWays({ run: staged });
      const before = wholeState(deps);
      expect(refusal(await upgrade(deps, newer)).message).toContain('staged changes');
      expect(wholeState(deps)).toEqual(before);
      expect(await localSetting(deps)).toBe(OTHER);
      expect(settingWrites(gitSince())).toHaveLength(writes);
    });

    it('changes nothing when a link appears at a path of the factory folder after the plan, and names the link', async () => {
      const links: Record<string, string> = {};
      const appears = (inner: RunHandler): RunHandler => (call) => {
        // The ready check of the state repo runs `status`; the link check that follows it finds the link.
        if (call.args.includes('status')) links[WORKER] = '/outside/worker.md';
        return inner(call);
      };
      const { deps, gitSince, writes } = await offThreeWays({ links, run: appears });
      const before = wholeState(deps);
      const error = refusal(await upgrade(deps, newer));
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('is a link');
      expect(wholeState(deps)).toEqual(before);
      expect(await localSetting(deps)).toBe(OTHER);
      expect(settingWrites(gitSince())).toHaveLength(writes);
    });

    it('changes nothing when the local git config names a program, and the guard run alone is no exception', async () => {
      const withKey = (inner: RunHandler): RunHandler => (call) =>
        call.args.includes('--show-scope') ? exited(0, 'local\0filter.lfs.clean\ngit-lfs clean\0') : inner(call);
      for (const spec of [newer, currentSpec]) {
        const { deps, gitSince, writes } = await offThreeWays({ run: withKey });
        const before = wholeState(deps);
        const error = refusal(await upgrade(deps, spec));
        expect(exitCodeOf[error.kind]).toBe(4);
        expect(wholeState(deps)).toEqual(before);
        expect(await localSetting(deps)).toBe(OTHER);
        expect(settingWrites(gitSince())).toHaveLength(writes);
      }
    });
  });

  it.each([false, true])('puts the old guard back after a hook write fails (state changes: %s)', async (stateChanges) => {
    const { deps } = await makeNode();
    const extra = `${GUARD}/owner-hook`;
    deps.seed(extra, 'extra hook');
    deps.seed(HOOK, 'old hook');
    const before = HOOKS.map((path) => text(deps, path));
    const failing = withFailingWrites(deps, (path) => path === HOOKS[1]);
    const error = refusal(await upgrade(failing, stateChanges ? newer : currentSpec));
    expect(error.message).toContain('The old guard folder is back.');
    expect(error.message.includes('The backup is in .factory/backups/2030-01-02T03-04-05-678Z.')).toBe(stateChanges);
    expect(HOOKS.map((path) => text(deps, path))).toEqual(before);
    expect(text(deps, extra)).toBe('extra hook');
  });

  it('keeps the new guard and backup after a refused inner undo', async () => {
    const { deps, gitSince } = await makeNode();
    const lock = join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
    const before = text(deps, NODE_JSON);
    const { list, records } = seedPriorStores(deps);
    let atLoss: ReturnType<typeof filesAndFolders> | undefined;
    deps.seed(HOOK, 'old hook');
    const failing = withFailingWrites(deps, (path) => {
      if (path !== HOOKS[1]) return false;
      deps.seed(lock, 'Other command\n');
      atLoss = filesAndFolders(deps);
      return true;
    });
    const error = refusal(await upgrade(failing, newer));
    expect(error.message).toContain('A guard folder stays in place.');
    expect(error.message).toContain('This run did not change the factory list.');
    expect(text(deps, HOOK)).toBe(hookText());
    expect(text(deps, `${GUARD_BACKUP}/${stateGuard.hookFiles[0]}`)).toBe('old hook');
    expect(text(deps, NODE_JSON)).toBe(before);
    expect(deps.files).toEqual(atLoss?.files);
    expect(deps.dirs).toEqual(atLoss?.dirs);
    expect(deps.files.get(APPLY_RECORDS)).toBe(records);
    expect(deps.files.get(INDEX)).toBe(list);
    expect(gitSince().some((command) => command.startsWith('update-ref'))).toBe(false);
  });

  it('names both folders when an undo cannot move the old guard back', async () => {
    const { deps } = await makeNode();
    deps.seed(HOOK, 'old hook');
    const copy = GUARD_BACKUP;
    const broken = withFailingWrites(deps, (path) => path === HOOKS[1]);
    const rename: FakeDeps['fs']['rename'] = async (from, to) =>
      from === copy ? failure('cannot move the old guard back') : deps.fs.rename(from, to);
    const error = refusal(await upgrade({ ...broken, fs: { ...broken.fs, rename } }, currentSpec));
    expect(error.message).toContain(`Putting the guard back failed. The new guard folder is absent. The old guard folder stays in ${copy}.`);
    expect(deps.dirs.has(GUARD)).toBe(false);
    expect(text(deps, `${copy}/${stateGuard.hookFiles[0]}`)).toBe('old hook');
  });

  it('names the guard changes when a later state write fails, and keeps the guard', async () => {
    const { deps } = await makeNode();
    const extra = `${GUARD}/post-commit`;
    deps.seed(extra, 'old hook');
    const failing = withFailingWrites(deps, (path, attempt) => path === CLAUDE && attempt === 1);
    const error = refusal(await upgrade(failing, newer));
    expect(error.message).toContain('The files covered by the undo are as they were.');
    expect(error.message).toContain('Wrote the delete guard in .factory/.git/factory-guard. It stays.');
    expect(error.message).toContain(KEPT_LINE);
    expect(error.message).toContain('The delete guard replaces or stops 1 path.');
    expect(error.message).not.toContain('post-commit');
    expect(JSON.stringify(error)).not.toContain('post-commit');
    expect(deps.files.has(extra)).toBe(false);
    expect(text(deps, `${GUARD_BACKUP}/post-commit`)).toBe('old hook');
    for (const hook of HOOKS) expect(text(deps, hook)).toBe(hookText());
  });

  it('keeps working in a factory whose guard is off: the upgrade of the state files runs and commits', async () => {
    const { deps } = await unguarded();
    const output = success(await upgrade(deps, newer));
    expect(output.json).toMatchObject({ changed: true, committed: true });
    expect(text(deps, CLAUDE)).toContain('New coordinator text.');
  });

  it('plans no guard step for a state folder that is no repo, so a change of the config only still works', async () => {
    const { deps } = await makeNode({ repo: false });
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 1, [step('schema', C)]), ...fixedBlocks(layer1Blocks) };
    expect(success(await upgrade(deps, spec)).json).toMatchObject({ changed: true, stateGuard: 'current', committed: false });
  });

  describe('the hooks that stop running when the guard is written', () => {
    const STATE_DIR = `${HOME}/.factory`;
    const DEFAULT_HOOK = `${STATE_DIR}/.git/hooks/pre-push`;
    const stopWarnings = (output: CommandOutput): string[] => output.warnings.filter((line) => line.includes('stop running when'));

    /** A node with a hook file in the default hooks folder and no setting, so that git runs that hook until the guard is written. */
    const withDefaultHook = async (): Promise<Node> => {
      const node = await unguarded();
      expect((await unsetStateConfig(node.deps, STATE_DIR, stateGuard.hooksPathKey)).ok).toBe(true);
      node.deps.seed(DEFAULT_HOOK, '#!/bin/sh\n');
      node.deps.seed(`${STATE_DIR}/.git/hooks/pre-commit.sample`, 'x');
      return node;
    };

    it('names a hook file of the default hooks folder in the dry run, and changes nothing', async () => {
      const { deps } = await withDefaultHook();
      const before = snapshot(deps);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(stopWarnings(output)).toEqual([expect.stringContaining('.factory/.git/hooks/pre-push')]);
      expect(stopWarnings(output)[0]).not.toContain('pre-commit.sample');
      expect(output.lines.filter((line) => line.level === 'warn').map((line) => line.text)).toEqual(stopWarnings(output));
      expect(snapshot(deps)).toEqual(before);
    });

    it('names the same hook in the real run, writes the guard and leaves the hook file as it was', async () => {
      const { deps, gitSince } = await withDefaultHook();
      const output = success(await upgrade(deps));
      expect(stopWarnings(output)).toEqual([expect.stringContaining('.factory/.git/hooks/pre-push')]);
      expect(output.json).toMatchObject({ stateGuard: 'install' });
      expect(gitSince()).toContain(SETTING);
      expect(text(deps, DEFAULT_HOOK)).toBe('#!/bin/sh\n');
    });

    it.each(['new entry', 'changed hook'] as const)('does not install the guard after a late %s', async (change) => {
      let current: FakeDeps | undefined;
      const { deps, gitSince } = await makeNode({ run: (inner) => (call) => {
        if (call.args.includes('--show-scope')) {
          if (change === 'new entry') current?.seed(`${GUARD}/late`, 'new entry');
          else current?.files.set(HOOK, 'new hook body');
        }
        return inner(call);
      } });
      current = deps;
      deps.seed(`${GUARD}/old`, 'old entry');
      const output = success(await upgrade(deps));
      expect(output.warnings).toEqual([expect.stringMatching(/guard folder changed.*factory upgrade/)]);
      expect(output.json).toMatchObject({ changed: false, stateGuard: 'unsupported', committed: false });
      expect(lineTexts(output)).not.toContain(GUARD_LINE);
      expect(deps.files.get(`${GUARD}/old`)).toBe('old entry');
      const late = change === 'new entry' ? `${GUARD}/late` : HOOK;
      expect(deps.files.get(late)).toBe(change === 'new entry' ? 'new entry' : 'new hook body');
      expect(settingWrites(gitSince())).toEqual([]);
    });

    it('names the entry of the guard folder that the install removes, and the entry is gone after the run', async () => {
      const { deps } = await makeNode();
      deps.seed(`${GUARD}/post-commit`, 'x');
      const output = success(await upgrade(deps));
      expect(stopWarnings(output)).toEqual([expect.stringContaining('.factory/.git/factory-guard/post-commit')]);
      expect(deps.files.has(`${GUARD}/post-commit`)).toBe(false);
    });

    it('names the folder that a core.hooksPath of the state repo sets, which the install replaces', async () => {
      const { deps } = await makeNode();
      expect((await setStateConfig(deps, STATE_DIR, stateGuard.hooksPathKey, '/team/hooks')).ok).toBe(true);
      const output = success(await upgrade(deps));
      expect(stopWarnings(output)).toEqual([expect.stringContaining('the hooks in /team/hooks')]);
    });

    it('names the hooks once when the run also upgrades other files', async () => {
      const { deps } = await withDefaultHook();
      const output = success(await upgrade(deps, newer));
      expect(output.json).toMatchObject({ stateGuard: 'install', committed: true });
      expect(stopWarnings(output)).toHaveLength(1);
    });

    it('names no hook when the guard is the only change and no hook stops', async () => {
      const { deps } = await unguarded();
      const output = success(await upgrade(deps));
      expect(output.json).toMatchObject({ stateGuard: 'install' });
      expect(stopWarnings(output)).toEqual([]);
    });
  });

  describe('a guard that the install can not repair', () => {
    const GIT_DIR = `${HOME}/.factory/.git`;
    const unsupportedWarnings = (output: CommandOutput): string[] => output.warnings.filter((line) => line.includes('can not write it'));

    it('goes on with a warning that names the link, and writes nothing into the folder of the link, when the guard folder is a link', async () => {
      const links: Record<string, string> = {};
      const { deps } = await makeNode({ links });
      links[GUARD] = '/elsewhere/folder';
      deps.seed('/elsewhere/folder/keep.txt', 'keep');
      const output = success(await upgrade(deps, newer));
      expect(output.json).toMatchObject({ changed: true, stateGuard: 'unsupported', committed: true });
      expect(text(deps, CLAUDE)).toContain('New coordinator text.');
      expect(unsupportedWarnings(output)).toEqual([expect.stringContaining(`${GUARD} is a link`)]);
      expect([...deps.files.keys()].filter((path) => path.startsWith('/elsewhere/'))).toEqual(['/elsewhere/folder/keep.txt']);
    });

    it('goes on with a warning that names the program, and writes no hook, when the program path is not known', async () => {
      const { deps } = await makeNode();
      const hooksBefore = HOOKS.map((hook) => text(deps, hook));
      const output = success(await upgrade({ ...deps, programArgv: [] }, newer));
      expect(output.json).toMatchObject({ stateGuard: 'unsupported', committed: true });
      expect(unsupportedWarnings(output)).toEqual([expect.stringContaining('absolute path of its own program')]);
      expect(HOOKS.map((hook) => text(deps, hook))).toEqual(hooksBefore);
    });

    it.each([
      ['a git file, as a submodule has', (deps: FakeDeps) => deps.seed(GIT_DIR, 'gitdir: ../.git/modules/.factory\n'), {}],
      ['a link', () => undefined, { [GIT_DIR]: '/elsewhere/.git' }],
    ])('goes on with a warning that names the manual step when the .git entry of the state folder is %s', async (_name, change, linked) => {
      const links: Record<string, string> = {};
      const { deps } = await makeNode({ links });
      if (Object.keys(linked).length === 0) await deps.fs.remove(GIT_DIR);
      change(deps);
      Object.assign(links, linked);

      const dry = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(dry.json).toMatchObject({ changed: false, dryRun: true, stateGuard: 'unsupported' });
      expect(unsupportedWarnings(dry)).toEqual([expect.stringContaining('Make .factory/.git the git folder of .factory.')]);
      expect(unsupportedWarnings(dry)[0]).not.toContain('upgrade');

      const output = success(await upgrade(deps, newer));
      expect(output.json).toMatchObject({ changed: true, stateGuard: 'unsupported', committed: true });
      expect(text(deps, CLAUDE)).toContain('New coordinator text.');
      expect(unsupportedWarnings(output)).toEqual(unsupportedWarnings(dry));
      expect(HOOKS.every((hook) => !deps.files.has(hook) || text(deps, hook) === hookText())).toBe(true);
    });

    it('keeps the warning on a second run, and does not say that there is nothing to upgrade without it', async () => {
      const links: Record<string, string> = {};
      const { deps } = await makeNode({ links });
      links[GUARD] = '/elsewhere/folder';
      success(await upgrade(deps, newer));
      const again = success(await upgrade(deps, newer));
      expect(again.json).toMatchObject({ changed: false, stateGuard: 'unsupported' });
      expect(unsupportedWarnings(again)).toHaveLength(1);
      expect(again.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    });
  });

  it('stops with exit 4 before it writes the guard when the local git config names a program, and names the key', async () => {
    const withKey = (inner: RunHandler): RunHandler => (call) =>
      call.args.includes('--show-scope') ? exited(0, 'local\0filter.lfs.clean\ngit-lfs clean\0') : inner(call);
    const { deps, gitSince } = await unguarded({ run: withKey });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, newer));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain('filter.lfs.clean');
    expect(gitSince()).not.toContain(SETTING);
    expect(snapshot(deps)).toEqual(before);
    expect(backupsOf(deps)).toEqual([]);
  });

});

describe('upgrade: the state lock', () => {
  const LOCK_FILE = `${HOME}/.factory/locks/${stateLock.name}${stateLock.lock.suffix}`;
  const WAITS = Array.from({ length: stateLock.lock.attempts - 1 }, () => stateLock.lock.waitMs);
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));
  const stagesOrCommits = (git: readonly string[]): string[] => git.filter((command) => command.startsWith('add') || command.includes('commit'));

  /** The planned change of the worker block to its next version: it rewrites a file that the state repo holds. */
  const workerChanges = async (deps: FakeDeps) =>
    (await inspectBlocks(deps, HOME, withBlock('worker', 'New worker text.'))).map((status) => planBlock(status, false)).filter(isChange);

  it('upgrade commit: waits for the lock of another writer, then stops with exit 1 and the lock path, and writes nothing', async () => {
    const { deps, gitSince } = await makeNode();
    deps.seed(LOCK_FILE, '1\n');
    const before = snapshot(deps);
    const slept = deps.sleeps.length;
    const error = refusal(await upgrade(deps, newer));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(LOCK_FILE);
    expect(deps.sleeps.slice(slept)).toEqual(WAITS);
    expect(snapshot(deps)).toEqual(before);
    expect(stagesOrCommits(gitSince())).toEqual([]);
  });

  it('upgrade commit: holds the lock from the ready check to the commit, and lets it go after', async () => {
    const held: [string, boolean][] = [];
    let current: FakeDeps | undefined;
    const { deps } = await makeNode({
      run: (inner) => (call) => {
        const command = withoutStateWords(call.args).slice(2).join(' ');
        if (command.startsWith('status') || command.startsWith('update-ref')) {
          held.push([command.startsWith('status') ? 'status' : 'commit', current?.files.has(LOCK_FILE) ?? false]);
        }
        return inner(call);
      },
    });
    current = deps;
    expect(success(await upgrade(deps, newer)).json).toMatchObject({ committed: true });
    expect(held.map(([step]) => step)).toEqual(['status', 'commit']);
    expect(held.every(([, lockHeld]) => lockHeld)).toBe(true);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it.each(['late edit', 'prepare refusal'] as const)('saves only checked state text: %s', async (fault) => {
    let deps: FakeDeps | undefined;
    let checkedWorker: string | undefined;
    const node = await makeNode({ run: (inner) => (call) => {
      if (fault === 'prepare refusal' && call.args.includes('commit-tree')) return exited(1, '', 'build refused');
      if (call.args.includes('update-ref')) {
        checkedWorker = deps?.files.get(WORKER);
        deps?.seed(WORKER, 'Later owner text\n');
      }
      return inner(call);
    } });
    deps = node.deps;
    const before = snapshot(deps);
    const output = await upgrade(deps, blocksSpec(withBlock('worker', 'New worker text.')));
    if (fault === 'prepare refusal') {
      expect(refusal(output).message).toContain('build refused');
      expect(snapshot(deps)).toEqual(before);
      expect(deps.dirs.has(BACKUP)).toBe(false);
    } else {
      expect(success(output).json).toMatchObject({ committed: true });
      expect(checkedWorker).toContain('New worker text.');
      expect(deps.calls.some(({ args, input }) => args.includes('hash-object') && input === checkedWorker)).toBe(true);
      expect(text(deps, WORKER)).toBe('Later owner text\n');
      expect(success(output).warnings.join('\n')).toContain('roles/worker.md changed after the write');
    }
  });

  it('upgrade commit: lets the lock go when the run stops after the backup', async () => {
    const { deps } = await makeNode({ run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1, '', 'fatal') : inner(call)) });
    expect(refusal(await upgrade(deps, newer)).message).toContain('cannot advance the state commit');
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('takes no lock for a dry run, and for a run that changes no file of the state repo', async () => {
    const { deps } = await makeNode();
    deps.seed(LOCK_FILE, '1\n');
    expect(success(await upgrade(deps, newer, { dryRun: true })).json).toMatchObject({ changed: true, dryRun: true });
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 1, [step('schema', C)]), ...fixedBlocks(layer1Blocks) };
    expect(success(await upgrade(deps, spec)).json).toMatchObject({ changed: true, committed: false });
    expect(deps.sleeps).toEqual([]);
  });

  it('block render commit: waits for the lock of another writer, then stops with exit 1 and the lock path, and writes nothing', async () => {
    const { deps, gitSince } = await makeNode();
    const changes = await workerChanges(deps);
    expect(changes).toHaveLength(1);
    deps.seed(LOCK_FILE, '1\n');
    const before = snapshot(deps);
    const slept = deps.sleeps.length;
    const result = await writeBlockPlans(deps, HOME, changes, commands.start);
    if (result.ok) throw new Error('expected an error');
    expect(exitCodeOf[result.error.kind]).toBe(1);
    expect(result.error.message).toContain(LOCK_FILE);
    expect(deps.sleeps.slice(slept)).toEqual(WAITS);
    expect(snapshot(deps)).toEqual(before);
    expect(stagesOrCommits(gitSince())).toEqual([]);
  });

  it('block render commit: writes and commits the file of the state repo with the lock held, and lets it go after', async () => {
    const { deps, gitSince } = await makeNode({});
    const changes = await workerChanges(deps);
    expect(await writeBlockPlans(deps, HOME, changes, commands.start)).toEqual({ ok: true, value: true });
    expect(text(deps, WORKER)).toContain('New worker text.');
    expect(gitSince().filter((command) => command.startsWith('update-ref '))).toHaveLength(1);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it.each(['changed', 'unknown'])('keeps a render when the commit fails and HEAD is %s', async (outcome) => {
    const { deps, gitSince } = await makeNode({ run: (inner) => {
      let failed = false;
      return (call) => {
        if (call.args.includes('update-ref')) {
          failed = true;
          return exited(1);
        }
        if (!failed || !call.args.includes('rev-parse') || call.args.at(-1) !== 'HEAD') return inner(call);
        return outcome === 'unknown' ? exited(128) : exited(0, `${'b'.repeat(40)}\n`);
      };
    } });
    const result = await writeBlockPlans(deps, HOME, await workerChanges(deps), commands.start);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('roles/worker.md'),
      hint: expect.stringContaining('git diff --cached') } });
    expect(text(deps, WORKER)).toContain('New worker text.');
    expect(gitSince().filter((command) => command.startsWith('update-index '))).toEqual(['update-index roles/worker.md']);
    expect(gitSince().filter((command) => command.startsWith('update-ref '))).toHaveLength(1);
  });

  it('block render takes the state lock for a file outside the state repo', async () => {
    const { deps } = await makeNode();
    const statuses = await inspectBlocks(deps, HOME, withBlock('coordinator', 'New coordinator text.'));
    const changes = statuses.map((status) => planBlock(status, false)).filter(isChange);
    expect(changes).toHaveLength(1);
    deps.seed(LOCK_FILE, '1\n');
    const before = snapshot(deps);
    expect(await writeBlockPlans(deps, HOME, changes, commands.start)).toMatchObject({
      ok: false, error: { message: expect.stringContaining(LOCK_FILE) },
    });
    expect(snapshot(deps)).toEqual(before);
  });
});

describe('upgrade: the .gitignore of the state repo', () => {
  const STATE_DIR = `${HOME}/.factory`;
  const STATE_IGNORE = `${STATE_DIR}/.gitignore`;
  /** The lines that a state repo from before the registry of the workers holds. */
  const BEFORE_WORKERS = 'state/\nlocks/\nbackups/\n';
  /** The lines that upgrade adds to a state repo that holds none of them. */
  const LINE = 'workers/\ninbox/\noutbox/\nreviews/\nmerge/\n';
  const COMMIT = 'update-ref chore: upgrade the state';

  it('writes the ignore rule before saving bases on an old node', async () => {
    const { deps, gitSince } = await makeNode();
    const layout = layoutOf(HOME);
    deps.seed(STATE_IGNORE, BEFORE_WORKERS);
    const atBaseWrite: { ignore: string | undefined; locked: boolean }[] = [];
    const wrapped = { ...deps, fs: { ...deps.fs, writeTextAtomic: async (...args: Parameters<typeof deps.fs.writeTextAtomic>) => {
      if (args[0].startsWith(`${layout.mergeBasesDir}/`)) {
        const lock = join(layout.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
        atBaseWrite.push({ ignore: deps.files.get(STATE_IGNORE), locked: deps.files.has(lock) });
      }
      return deps.fs.writeTextAtomic(...args);
    } } };
    const body = 'New coordinator text.';
    const spec = { ...currentSpec, ...fixedBlocks(withBlock('coordinator', body)) };
    expect(success(await upgrade(wrapped, spec)).json).toMatchObject({ committed: true });
    expect(atBaseWrite).toEqual([{ ignore: `${BEFORE_WORKERS}${LINE}`, locked: true }]);
    expect(gitWrites(gitSince()).join('\n')).not.toContain('merge/');
  });

  it('restores the old ignore file when the written file fails the store check', async () => {
    const { deps, gitSince } = await makeNode();
    deps.seed(STATE_IGNORE, BEFORE_WORKERS);
    const before = text(deps, CLAUDE);
    const base = join(layoutOf(HOME).mergeBasesDir, sha256Hex('New coordinator text.'));
    const wrapped = { ...deps, fs: { ...deps.fs, openChecked: async (...args: Parameters<typeof deps.fs.openChecked>) =>
      args[0] === STATE_IGNORE ? ok({ state: 'absent' as const }) : deps.fs.openChecked(...args),
    } };
    const spec = { ...currentSpec, ...fixedBlocks(withBlock('coordinator', 'New coordinator text.')) };
    const error = refusal(await upgrade(wrapped, spec));
    expect(error.hint).toContain('factory upgrade');
    expect(error.message).toContain('.factory/.gitignore');
    expect(text(deps, STATE_IGNORE)).toBe(BEFORE_WORKERS);
    expect(text(deps, CLAUDE)).toBe(before);
    expect(deps.files.has(base)).toBe(false);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('adds the inbox, outbox, reviews and merge lines to a state repo that has the workers line, and lists each one', async () => {
    const { deps } = await makeNode();
    deps.files.set(STATE_IGNORE, `${BEFORE_WORKERS}workers/\n`);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).filter((line) => line.startsWith('.factory/.gitignore'))).toEqual([
      '.factory/.gitignore: add the line inbox/. Your lines stay as they are.',
      '.factory/.gitignore: add the line outbox/. Your lines stay as they are.',
      '.factory/.gitignore: add the line reviews/. Your lines stay as they are.',
      '.factory/.gitignore: add the line merge/. Your lines stay as they are.',
    ]);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${BEFORE_WORKERS}${LINE}`);
  });

  it('adds only the outbox, reviews and merge lines to a state repo that has the inbox line, and lists each one', async () => {
    const { deps } = await makeNode();
    const mine = `${BEFORE_WORKERS}workers/\ninbox/\n`;
    deps.files.set(STATE_IGNORE, mine);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).filter((line) => line.startsWith('.factory/.gitignore'))).toEqual([
      '.factory/.gitignore: add the line outbox/. Your lines stay as they are.',
      '.factory/.gitignore: add the line reviews/. Your lines stay as they are.',
      '.factory/.gitignore: add the line merge/. Your lines stay as they are.',
    ]);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}outbox/\nreviews/\nmerge/\n`);
  });

  it('adds only the reviews and merge lines, and lists both', async () => {
    const { deps } = await makeNode();
    const mine = `${BEFORE_WORKERS}workers/\ninbox/\noutbox/\n`;
    deps.files.set(STATE_IGNORE, mine);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).filter((line) => line.startsWith('.factory/.gitignore'))).toEqual([
      '.factory/.gitignore: add the line reviews/. Your lines stay as they are.',
      '.factory/.gitignore: add the line merge/. Your lines stay as they are.',
    ]);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}reviews/\nmerge/\n`);
  });

  it('adds the reviews line again when a later line of the person takes the folder back into the repo', async () => {
    const { deps } = await makeNode();
    const mine = `${BEFORE_WORKERS}${LINE}!reviews/\nmerge/\n`;
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}reviews/\n`);
  });

  it('lists each added line in the preview, and keeps the plan action as add', async () => {
    const { deps } = await makeNode();
    deps.files.set(STATE_IGNORE, BEFORE_WORKERS);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).filter((line) => line.startsWith('.factory/.gitignore'))).toEqual([
      '.factory/.gitignore: add the line workers/. Your lines stay as they are.',
      '.factory/.gitignore: add the line inbox/. Your lines stay as they are.',
      '.factory/.gitignore: add the line outbox/. Your lines stay as they are.',
      '.factory/.gitignore: add the line reviews/. Your lines stay as they are.',
      '.factory/.gitignore: add the line merge/. Your lines stay as they are.',
    ]);
    expect(output.json).toMatchObject({ stateGitignore: 'add' });
  });

  it('adds the inbox line again when a later line of the person takes the folder back into the repo', async () => {
    const { deps } = await makeNode();
    const mine = `${BEFORE_WORKERS}workers/\ninbox/\noutbox/\n!inbox/\nreviews/\nmerge/\n`;
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}inbox/\n`);
  });

  it('adds the outbox line again when a later line of the person takes the folder back into the repo', async () => {
    const { deps } = await makeNode();
    const mine = `${BEFORE_WORKERS}workers/\ninbox/\noutbox/\n!outbox/\nreviews/\nmerge/\n`;
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}outbox/\n`);
  });

  it.each(['!inbox', '!/inbox/', '!inbox/**', '!*'])(
    'adds the inbox line again after the later line %s, and then adds nothing',
    async (negation) => {
      const { deps } = await makeNode();
      const mine = `${BEFORE_WORKERS}workers/\ninbox/\noutbox/\n${negation}\nreviews/\nmerge/\n`;
      deps.files.set(STATE_IGNORE, mine);
      success(await upgrade(deps));
      const written = text(deps, STATE_IGNORE);
      expect(written.startsWith(mine)).toBe(true);
      expect(written.slice(mine.length).split('\n')).toContain('inbox/');
      const again = success(await upgrade(deps));
      expect(again.lines.at(-1)?.text).toBe('Nothing to upgrade.');
      expect(text(deps, STATE_IGNORE)).toBe(written);
    },
  );

  it.each(['!outbox', '!/outbox/'])(
    'adds the outbox line again after the later line %s, and then adds nothing',
    async (negation) => {
      const { deps } = await makeNode();
      const mine = `${BEFORE_WORKERS}workers/\ninbox/\noutbox/\n${negation}\nreviews/\nmerge/\n`;
      deps.files.set(STATE_IGNORE, mine);
      success(await upgrade(deps));
      const written = text(deps, STATE_IGNORE);
      expect(written).toBe(`${mine}outbox/\n`);
      const again = success(await upgrade(deps));
      expect(again.lines.at(-1)?.text).toBe('Nothing to upgrade.');
      expect(text(deps, STATE_IGNORE)).toBe(written);
    },
  );

  it('adds the inbox line when the line of the person ends in a tab, because git does not ignore that folder', async () => {
    const { deps } = await makeNode();
    const mine = `${BEFORE_WORKERS}workers/\ninbox/\t\noutbox/\nreviews/\nmerge/\n`;
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}inbox/\n`);
  });

  it('adds the workers line to a state repo that has none, and commits the file', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(STATE_IGNORE, BEFORE_WORKERS);
    const output = success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${BEFORE_WORKERS}${LINE}`);
    expect(output.json).toMatchObject({ changed: true, stateGitignore: 'add', gitignore: 'current', committed: true });
    expect(output.lines.at(-1)?.text).toMatch(/^Changed 1 file\./);
    expect(gitWrites(gitSince())).toEqual(['update-index .gitignore', COMMIT]);
  });

  it('keeps every other line byte for byte: the order, the comments, the blank lines and the lines of the person', async () => {
    const { deps } = await makeNode();
    const mine = '# the runtime\nstate/\n\n!keep-me.md\nlocks/\n*.tmp\n  indented line\nbackups/\n# end of the file\n';
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}${LINE}`);
  });

  it('keeps a last line that has no line break, and puts the new line below it', async () => {
    const { deps } = await makeNode();
    const mine = 'state/\nlocks/\nlast line with no line break';
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    const written = text(deps, STATE_IGNORE);
    expect(written.startsWith(mine)).toBe(true);
    expect(written).toBe(`${mine}\n${LINE}`);
  });

  it('adds the line to an empty file', async () => {
    const { deps } = await makeNode();
    deps.files.set(STATE_IGNORE, '');
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(LINE);
  });

  it('adds nothing the second time', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(STATE_IGNORE, BEFORE_WORKERS);
    success(await upgrade(deps));
    const after = snapshot(deps);
    const writes = deps.atomicWrites.length;
    const commands = gitSince().length;
    const again = success(await upgrade(deps));
    expect(again.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(again.json).toMatchObject({ changed: false, stateGitignore: 'current' });
    expect(text(deps, STATE_IGNORE)).toBe(`${BEFORE_WORKERS}${LINE}`);
    expect(snapshot(deps)).toEqual(after);
    expect(deps.atomicWrites).toHaveLength(writes);
    expect(gitSince().slice(commands).filter(notAGuardRead)).toEqual([]);
  });

  it.each([
    ['in the middle of other lines', `state/\nworkers/\n*.tmp\ninbox/\noutbox/\nreviews/\nmerge/\nlocks/\n`],
    ['with trailing blanks', 'state/\nworkers/  \ninbox/ \noutbox/  \nreviews/ \nmerge/ \n'],
    ['in a file with CRLF line ends', 'state/\r\nworkers/\r\ninbox/\r\noutbox/\r\nreviews/\r\nmerge/\r\n'],
    ['as the last line with no line break', 'state/\nworkers/\ninbox/\noutbox/\nreviews/\nmerge/'],
    ['with a line of the person that takes the folder back and a later line that ignores it again', 'workers/\n!inbox/\ninbox/\n!outbox/\noutbox/\nreviews/\nmerge/\n'],
  ])('writes nothing when the lines are there already, %s', async (_name, mine) => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(STATE_IGNORE, mine);
    const writes = deps.atomicWrites.length;
    const output = success(await upgrade(deps));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(output.json).toMatchObject({ changed: false, stateGitignore: 'current' });
    expect(text(deps, STATE_IGNORE)).toBe(mine);
    expect(deps.atomicWrites).toHaveLength(writes);
    expect(gitSince().filter(notAGuardRead)).toEqual([]);
  });

  it('does not take a comment or a longer name for the line', async () => {
    const { deps } = await makeNode();
    const mine = '# workers/\nmy-workers/\nworkers/more\n!workers/\n';
    deps.files.set(STATE_IGNORE, mine);
    success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${mine}${LINE}`);
  });

  it('makes the file with the lines of a new state repo when it is missing', async () => {
    const { deps } = await makeNode();
    deps.files.delete(STATE_IGNORE);
    const output = success(await upgrade(deps));
    expect(text(deps, STATE_IGNORE)).toBe(`${BEFORE_WORKERS}${LINE}`);
    expect(output.json).toMatchObject({ changed: true, stateGitignore: 'create' });
  });

  it('names the change in a dry run and writes nothing', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(STATE_IGNORE, `# mine\n${BEFORE_WORKERS}`);
    const before = wholeState(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain('.factory/.gitignore: add the line workers/. Your lines stay as they are.');
    expect(output.json).toMatchObject({ changed: true, dryRun: true, stateGitignore: 'add', committed: false });
    expect(wholeState(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('names the new file in a dry run', async () => {
    const { deps } = await makeNode();
    deps.files.delete(STATE_IGNORE);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain('.factory/.gitignore: new file, with the lines of a new state repo');
    expect(deps.files.has(STATE_IGNORE)).toBe(false);
  });

  it('gives no line for a state .gitignore that is current', async () => {
    const { deps } = await makeNode();
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).some((line) => line.startsWith('.factory/.gitignore'))).toBe(false);
    expect(output.json).toMatchObject({ changed: false, stateGitignore: 'current' });
  });

  it('exits 1 for a .gitignore that is not a file, and writes nothing, also in a dry run', async () => {
    const { deps } = await makeNode();
    deps.files.delete(STATE_IGNORE);
    deps.seedDir(STATE_IGNORE);
    const before = wholeState(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe('.factory/.gitignore is not a file');
    }
    expect(wholeState(deps)).toEqual(before);
  });

  it('exits 4 for a .gitignore that is a link, writes nothing, and leaves the target as it is, also in a dry run', async () => {
    const links: Record<string, string> = {};
    const { deps, gitSince } = await makeNode({ links });
    deps.files.set(STATE_IGNORE, BEFORE_WORKERS);
    links[STATE_IGNORE] = '/outside/ignore';
    deps.files.set('/outside/ignore', BEFORE_WORKERS);
    const before = wholeState(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('safety');
      expect(error.message).toBe('.factory/.gitignore is a link, so factory does not use it');
    }
    expect(wholeState(deps)).toEqual(before);
    expect(text(deps, '/outside/ignore')).toBe(BEFORE_WORKERS);
    expect(gitSince().filter(notAGuardRead)).toEqual([]);
  });

  it('exits 1 for a .gitignore with a change that is not committed, and writes nothing', async () => {
    const dirty = (inner: RunHandler): RunHandler => (call) =>
      call.args[0] === '-C' && call.args[1] === STATE_DIR && withoutStateWords(call.args)[2] === 'status'
        ? exited(0, ' M .gitignore\0')
        : inner(call);
    const { deps } = await makeNode({ run: dirty });
    deps.files.set(STATE_IGNORE, `${BEFORE_WORKERS}!mine\n`);
    const before = wholeState(deps);
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('.gitignore');
    expect(wholeState(deps)).toEqual(before);
  });

  it('puts the file back when a later write fails', async () => {
    const { deps } = await makeNode();
    deps.files.set(STATE_IGNORE, BEFORE_WORKERS);
    const failing = withFailingWrites(deps, (path, attempt) => path === NODE_JSON && attempt === 1);
    expect(refusal(await upgrade(failing, blocksSpec(withBlock('coordinator', 'New coordinator text.')))).message).toContain(
      'The files covered by the undo are as they were.',
    );
    expect(text(deps, STATE_IGNORE)).toBe(BEFORE_WORKERS);
  });

  it('is part of the same commit as the other files of the state repo', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(STATE_IGNORE, BEFORE_WORKERS);
    success(await upgrade(deps, blocksSpec(withBlock('coordinator', 'New coordinator text.'))));
    const commits = gitWrites(gitSince());
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatch(/^update-index /);
    expect(commits[0]).toContain('.gitignore');
    expect(commits[0]).toContain('node.json');
    expect(commits[1]).toBe(COMMIT);
  });
});

describe('upgrade: the queue key of the board', () => {
  const BOARD = `${HOME}/.factory/board.json`;
  const BOARD_BACKUP = `${BACKUP}/.factory/board.json`;
  const LOCK_FILE = `${HOME}/.factory/locks/${stateLock.name}${stateLock.lock.suffix}`;
  const COMMIT = 'update-ref chore: upgrade the state';
  const NEW_WORKER_TEXT = blocksSpec(withBlock('worker', 'New worker text.'));
  /** The text of one unicode escape, built so that no source line holds the escape itself. */
  const ESCAPE = `${'\\'}u00e9`;

  /** A board in the form of the writers: a queue under `key`, the items with the ids, and no track. */
  const boardWith = (key: string, ids: readonly string[]): string =>
    `${JSON.stringify({ [key]: [], items: ids.map((id) => ({ id, title: 'A title', status: 'open' })), tracks: [] }, null, 2)}\n`;

  /** A board with a layout of its own: spaces, a number written as 1.50, an escaped letter, and the old key as a value and as a nested key. */
  const handmade = (key: string): string =>
    [
      '{',
      `   "${key}" :   [ {"id": "B-1", "release": true} ],`,
      `  "items": [{"id": "B-1", "title": "caf${ESCAPE}", "weight": 1.50, "note": "\\"queue\\""}],`,
      '  "tracks": [],',
      '  "keep": {"queue": 1}',
      '}',
      '',
    ].join('\n');

  const withHeadBoard = (board: string) => ({ stateFiles: { 'board.json': board } });
  const stagesAndCommits = gitWrites;

  it('renames the old queue key and keeps the key order and every other byte', async () => {
    const { deps } = await makeNode();
    deps.files.set(BOARD, handmade('queue'));
    const output = success(await upgrade(deps));
    expect(text(deps, BOARD)).toBe(handmade(softwareQueueKey));
    expect(Object.keys(JSON.parse(text(deps, BOARD)) as object)).toEqual([softwareQueueKey, 'items', 'tracks', 'keep']);
    expect(output.json).toMatchObject({ changed: true, boardQueueKey: 'rename', committed: true });
    expect(text(deps, BOARD_BACKUP)).toBe(handmade('queue'));
  });

  it.each([false, true])('stops with exit 1 and names the file when the board has both keys (dry run: %s)', async (dryRun) => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(BOARD, `{ "queue": [], "${softwareQueueKey}": [], "items": [] }\n`);
    const before = wholeState(deps);
    const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('board.json');
    expect(error.hint).toContain('factory upgrade');
    expect(wholeState(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('refuses the expanded board text before the backup', async () => {
    const { deps } = await makeNode();
    const empty = '{"queue":[],"items":[],"pad":""}';
    const old = empty.replace('""', `"${'x'.repeat(maxFileBytes - empty.length)}"`);
    deps.seed(BOARD, old);
    const spec: UpgradeSpec = { ...currentSpec, blocksOf: async (_config, _setup, _modesOf, guardsOf) => {
      await guardsOf(sampleConfig());
      return ok({ templates: layer1Blocks, renames: [], queueKey: 'review_queue', idleCompaction: false });
    } };
    const error = refusal(await upgrade(deps, spec));
    expect(error.message).toContain(`cannot commit board.json: the new text is larger than ${maxFileBytes} bytes`);
    expect(deps.dirs.has(BACKUP)).toBe(false);
    expect(text(deps, BOARD) === old).toBe(true);
  });

  it('names the rename in a dry run and writes nothing', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(BOARD, handmade('queue'));
    const before = wholeState(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain(`.factory/board.json: rename the queue key "queue" to "${softwareQueueKey}". Your other text stays.`);
    expect(output.json).toMatchObject({ changed: true, dryRun: true, boardQueueKey: 'rename', committed: false });
    expect(wholeState(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('has nothing to upgrade for a board with the key of the recipe, and for a factory with no board file', async () => {
    const { deps } = await makeNode();
    const current = success(await upgrade(deps));
    expect(current.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(current.json).toMatchObject({ changed: false, boardQueueKey: 'current' });
    deps.files.delete(BOARD);
    const none = success(await upgrade(deps));
    expect(none.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(none.json).toMatchObject({ changed: false, boardQueueKey: 'current' });
    expect(deps.files.has(BOARD)).toBe(false);
  });

  it('reads nothing and plans no rename when the key of the recipe is the default of the core', async () => {
    const { deps } = await makeNode();
    deps.files.set(BOARD, 'not json{');
    const plan = await planBoardQueueKey(deps, layoutOf(HOME), boardKeys.defaultQueue);
    expect(plan).toEqual({ ok: true, value: { action: 'current', filePath: BOARD, queueKey: boardKeys.defaultQueue, text: null } });
  });

  it.each([
    ['is not JSON', (deps: FakeDeps) => deps.files.set(BOARD, 'not json{')],
    ['is not a JSON object', (deps: FakeDeps) => deps.files.set(BOARD, '[1, 2]\n')],
    ['is not UTF-8', (deps: FakeDeps) => deps.invalidUtf8.add(BOARD)],
  ])('stops with exit 1 before any change when the board %s', async (_name, spoil) => {
    const { deps, gitSince } = await makeNode();
    spoil(deps);
    const before = wholeState(deps);
    const error = refusal(await upgrade(deps, NEW_WORKER_TEXT));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('board.json');
    expect(wholeState(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('renames the key in the one commit of the other upgrade files, and does not wait for its own lock', async () => {
    const { deps, gitSince } = await makeNode(withHeadBoard(boardWith('queue', ['B-1', 'B-2'])));
    deps.files.set(BOARD, boardWith('queue', ['B-1', 'B-2']));
    const slept = deps.sleeps.length;
    const output = success(await upgrade(deps, NEW_WORKER_TEXT));
    expect(output.json).toMatchObject({ committed: true, boardQueueKey: 'rename' });
    expect(text(deps, BOARD)).toBe(boardWith(softwareQueueKey, ['B-1', 'B-2']));
    expect(text(deps, WORKER)).toContain('New worker text.');
    const [stage, ...commits] = stagesAndCommits(gitSince());
    expect(stage).toContain('board.json');
    expect(stage).toContain('roles/worker.md');
    expect(commits).toEqual([COMMIT]);
    expect(deps.sleeps.slice(slept)).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('builds the new board text from a read inside the state lock', async () => {
    const { deps } = await makeNode();
    deps.files.set(BOARD, boardWith('queue', ['B-1']));
    const lockHeld: boolean[] = [];
    const watching: FakeDeps = {
      ...deps,
      fs: {
        ...deps.fs,
        readTextLimited: async (path, maxBytes, decode) => {
          const read = await deps.fs.readTextLimited(path, maxBytes, decode);
          if (path === BOARD) {
            lockHeld.push(deps.files.has(LOCK_FILE));
            // A person adds an item between the read of the plan and the lock.
            if (lockHeld.length === 1) deps.files.set(BOARD, boardWith('queue', ['B-1', 'B-2']));
          }
          return read;
        },
      },
    };
    success(await upgrade(watching));
    expect(lockHeld.slice(0, 2)).toEqual([false, true]);
    expect(lockHeld.slice(1)).not.toContain(false);
    expect(text(deps, BOARD)).toBe(boardWith(softwareQueueKey, ['B-1', 'B-2']));
  });

  it('keeps an edit of board.json made after the backup', async () => {
    const { deps, gitSince } = await makeNode();
    deps.seed(BOARD, boardWith('queue', ['B-1']));
    const late = boardWith('queue', ['B-1', 'B-2']);
    const error = refusal(await upgrade(editAfterBackup(deps, BOARD, late)));
    expect(error.message).toContain('.factory/board.json (your edit stays)');
    expect(error.hint).toMatch(/run "factory upgrade" again\./i);
    expect(text(deps, BOARD)).toBe(late);
    expect(stagesAndCommits(gitSince())).toEqual([]);
    expect(settingWrites(gitSince())).toEqual([]);
  });

  it('puts the old board back when the commit fails, and keeps it in the backup', async () => {
    const { deps } = await makeNode({ run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1) : inner(call)) });
    deps.files.set(BOARD, handmade('queue'));
    const error = refusal(await upgrade(deps));
    expect(error.message).toContain('cannot advance the state commit');
    expect(text(deps, BOARD)).toBe(handmade('queue'));
    expect(text(deps, BOARD_BACKUP)).toBe(handmade('queue'));
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('stops with exit 4 and changes no file when the new board text drops an item id that the last commit holds', async () => {
    const { deps, gitSince } = await makeNode(withHeadBoard(boardWith('queue', ['B-1', 'B-2'])));
    deps.files.set(BOARD, boardWith('queue', ['B-1']));
    const before = wholeState(deps);
    const error = refusal(await upgrade(deps, NEW_WORKER_TEXT));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toBe('this change removes the item id B-2 from board.json');
    expect(error.hint).toBe('Mark the item closed, never remove it, then run "factory upgrade" again.');
    expect(wholeState(deps)).toEqual(before);
    expect(stagesAndCommits(gitSince())).toEqual([]);
    expect(deps.files.has(LOCK_FILE)).toBe(false);
  });

  it('stops with exit 1 when the board of the last commit cannot be read, and changes no file', async () => {
    const { deps, gitSince } = await makeNode(withHeadBoard('not json{'));
    deps.files.set(BOARD, boardWith('queue', ['B-1']));
    const before = wholeState(deps);
    const error = refusal(await upgrade(deps));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('cannot read board.json of the last commit: the text is not valid JSON');
    expect(wholeState(deps)).toEqual(before);
    expect(stagesAndCommits(gitSince())).toEqual([]);
  });
});

describe('upgrade: the root repo', () => {
  const noIdentity = (inner: RunHandler): RunHandler => (call) =>
    call.args.includes('user.name') ? exited(1) : inner(call);

  it('makes the repo for a node that is current but has none, and commits the shared files', async () => {
    const { deps, gitSince } = await makeNode();
    deps.dirs.delete(ROOT_GIT);
    const output = success(await upgrade(deps));
    expect(gitWrites(gitSince())).toEqual([
      'init -q -b main',
      'add -- .gitignore factory.yaml setup',
      '-c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m chore: initialize the config repo',
    ]);
    expect(output.json).toMatchObject({ changed: true, gitignore: 'current', rootRepo: true, committed: false });
    expect(output.warnings).toEqual([]);
    expect(output.lines.map((line) => line.text)).toContain(
      'Made the factory folder a git repo. Its first commit holds .gitignore, factory.yaml, setup.',
    );
  });

  it('names the repo in a dry run and runs no git command that writes', async () => {
    const { deps, gitSince } = await makeNode();
    deps.dirs.delete(ROOT_GIT);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain('make the factory folder a git repo, with a first commit of the shared files');
    expect(output.json).toMatchObject({ changed: true, dryRun: true, rootRepo: true });
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('leaves a git entry that is there as it is, and makes no repo', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(ROOT_GIT, 'gitdir: /elsewhere\n');
    deps.dirs.delete(ROOT_GIT);
    const output = success(await upgrade(deps));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(output.json).toMatchObject({ rootRepo: false });
    expect(gitSince().some((command) => command.startsWith('init'))).toBe(false);
  });

  it('makes the repo with no commit, and warns, when git has no identity', async () => {
    const { deps, gitSince } = await makeNode({ run: noIdentity });
    deps.dirs.delete(ROOT_GIT);
    const output = success(await upgrade(deps));
    expect(gitWrites(gitSince())).toEqual(['init -q -b main']);
    expect(output.warnings).toEqual([
      'No git identity: the first commit of the config repo was not made. Set user.name and user.email, then commit there.',
    ]);
  });

  it('removes the repo that it made, and puts the files back, when the first commit fails', async () => {
    const { deps } = await makeNode({ run: (inner) => (call) => (call.args.includes('commit') ? exited(1) : inner(call)) });
    deps.dirs.delete(ROOT_GIT);
    deps.files.delete(GITIGNORE);
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(error.message).toContain('cannot commit the config files');
    expect(error.message).toContain('The files covered by the undo are as they were.');
    expect(deps.dirs.has(ROOT_GIT)).toBe(false);
    for (const [path, body] of before) expect(text(deps, path)).toBe(body);
    expect(deps.files.has(GITIGNORE)).toBe(false);
  });

  it('removes the repo that it made when the state commit fails after it', async () => {
    const { deps, gitSince } = await makeNode({
      // The first commit of the root repo works, and the commit of the state repo fails.
      run: (inner) => (call) => (call.args.includes('update-ref') && call.args[1] === `${HOME}/.factory` ? exited(1) : inner(call)),
    });
    deps.dirs.delete(ROOT_GIT);
    const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));
    const error = refusal(await upgrade(deps, newer));
    expect(error.message).toContain('cannot advance the state commit');
    expect(gitSince()).toContain('init -q -b main');
    expect(deps.dirs.has(ROOT_GIT)).toBe(false);
  });
});

describe('upgrade: managed blocks', () => {
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

  it('shows the plan in a dry run and changes no file', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, newer, { dryRun: true }));
    expect(lineTexts(output)).toEqual(
      expect.arrayContaining([
        `factory.yaml: schema ${C} is current`,
        `.factory/node.json: schema_version ${S} is current`,
        `block coordinator: version ${versionOf('coordinator')} to ${versionOf('coordinator') + 1}`,
        `block safety: version ${versionOf('safety')} is current`,
        'Dry run: no file was changed.',
      ]),
    );
    expect(output.json).toMatchObject({ changed: true, dryRun: true, backup: null });
    expect(snapshot(deps)).toEqual(before);
  });

  describe('the line about the earlier conversation of the coordinator', () => {
    const RESUME_LINE =
      'The next factory start resumes the earlier coordinator conversation. That conversation must follow the new rules of the coordinator block.';
    const POINTER = layoutOf(HOME).coordinatorLastSessionFile;

    it('says that the next start resumes the conversation, in the dry run and in the real run, when the coordinator block changes', async () => {
      for (const dryRun of [true, false]) {
        const { deps } = await makeNode();
        const output = success(await upgrade(deps, newer, { dryRun }));
        expect(lineTexts(output).filter((line) => line === RESUME_LINE)).toHaveLength(1);
      }
    });

    it('keeps the line next to the block lines, before the dry run note', async () => {
      const { deps } = await makeNode();
      const lines = lineTexts(success(await upgrade(deps, newer, { dryRun: true })));
      const lastBlockLine = lines.map((line) => line.startsWith('block ')).lastIndexOf(true);
      expect(lines.indexOf(RESUME_LINE)).toBe(lastBlockLine + 1);
      expect(lines.indexOf('Dry run: no file was changed.')).toBeGreaterThan(lastBlockLine + 1);
    });

    it('says nothing about the conversation when only another block changes', async () => {
      const { deps } = await makeNode();
      const output = success(await upgrade(deps, blocksSpec(withBlock('worker', 'New worker text.')), { dryRun: true }));
      expect(lineTexts(output)).not.toContain(RESUME_LINE);
    });

    it('says nothing about the conversation when no block changes', async () => {
      const { deps } = await makeNode();
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(lineTexts(output)).not.toContain(RESUME_LINE);
    });

    it('does not write the pointer of the coordinator to its session', async () => {
      const { deps } = await makeNode();
      deps.seed(POINTER, 'earlier-session\n');
      success(await upgrade(deps, newer));
      expect(text(deps, POINTER)).toBe('earlier-session\n');
    });
  });

  it('replaces an intact older block, keeps the text of the owner, and records the version', async () => {
    const { deps, gitSince } = await makeNode();
    const original = text(deps, CLAUDE);
    deps.files.set(CLAUDE, `My own rules.\n\n${original}\nMore of my rules.\n`);

    const output = success(await upgrade(deps, newer));

    const claude = text(deps, CLAUDE);
    expect(claude.startsWith('My own rules.\n')).toBe(true);
    expect(claude.endsWith('\nMore of my rules.\n')).toBe(true);
    expect(claude).toContain(`<!-- factory:begin coordinator v${versionOf('coordinator') + 1} sha256=`);
    expect(claude).toContain('New coordinator text.');
    expect(claude).not.toContain(COORDINATOR_LINE);
    expect(claude).toContain(`<!-- factory:begin safety v${versionOf('safety')} sha256=`);
    const state = parseJsonText(text(deps, NODE_JSON));
    expect(state.ok && state.value).toMatchObject({
      blocks: { coordinator: versionOf('coordinator') + 1, safety: versionOf('safety'), worker: versionOf('worker') },
    });
    expect(output.lines.at(-1)?.text).toBe('Changed 2 files. The backup is in .factory/backups/2030-01-02T03-04-05-678Z.');
    expect(output.json).toMatchObject({ changed: true, committed: true, backup: '.factory/backups/2030-01-02T03-04-05-678Z' });
    expect(gitWrites(gitSince())).toEqual([
      'update-index node.json',
      'update-ref chore: upgrade the state',
    ]);

    const statuses = await inspectBlocks(deps, HOME, withBlock('coordinator', 'New coordinator text.'));
    expect(statuses.map((status) => status.kind)).toEqual(Array(8).fill('intact'));
  });

  it('copies the config, CLAUDE.md and the state folder into the backup first, and not the old backups', async () => {
    const { deps } = await makeNode();
    const original = { claude: text(deps, CLAUDE), config: text(deps, CONFIG), node: text(deps, NODE_JSON) };
    deps.seed(`${HOME}/.factory/backups/older/factory.yaml`, 'old backup');
    success(await upgrade(deps, newer));
    expect(text(deps, `${BACKUP}/coordinator/CLAUDE.md`)).toBe(original.claude);
    expect(text(deps, `${BACKUP}/factory.yaml`)).toBe(original.config);
    expect(text(deps, `${BACKUP}/.factory/node.json`)).toBe(original.node);
    expect([...deps.files.keys()].some((path) => path.startsWith(`${BACKUP}/.factory/backups`))).toBe(false);
  });

  it('leaves the run-time folders out of the backup, because upgrade never writes into them', async () => {
    const { deps } = await makeNode();
    deps.seed(`${HOME}/.factory/state/run.json`, '{}');
    deps.seed(`${HOME}/.factory/locks/worker.lock`, '1');
    success(await upgrade(deps, newer));
    const saved = [...deps.files.keys()].filter((path) => path.startsWith(`${BACKUP}/`));
    expect(saved).toContain(`${BACKUP}/.factory/node.json`);
    expect(saved.some((path) => path.startsWith(`${BACKUP}/.factory/state/`))).toBe(false);
    expect(saved.some((path) => path.startsWith(`${BACKUP}/.factory/locks/`))).toBe(false);
    expect(text(deps, `${HOME}/.factory/state/run.json`)).toBe('{}');
    expect(text(deps, `${HOME}/.factory/locks/worker.lock`)).toBe('1');
  });

  it('updates a block in the worker file', async () => {
    const { deps } = await makeNode();
    success(await upgrade(deps, blocksSpec(withBlock('worker', 'New worker text.'))));
    expect(text(deps, WORKER)).toContain(`<!-- factory:begin worker v${versionOf('worker') + 1} sha256=`);
    expect(text(deps, WORKER)).toContain('New worker text.');
  });

  /** Change the first text line of the safety block, so that its text no longer matches its hash. */
  const editSafety = (deps: FakeDeps): void => {
    const claude = text(deps, CLAUDE);
    const safetyStart = claude.indexOf('<!-- factory:begin safety');
    expect(safetyStart).toBeGreaterThan(-1);
    deps.files.set(CLAUDE, `${claude.slice(0, safetyStart)}${claude.slice(safetyStart).replace(/\n([^<\n][^\n]*)\n/, '\nEdited safety line.\n')}`);
  };

  it('refuses an edited safety block without block text and gives the remedy command', async () => {
    const { deps, gitSince } = await makeNode();
    editSafety(deps);
    const before = snapshot(deps);
    const sink = captureSink();

    expect(await runCli(['upgrade', '--home', HOME], deps, sink)).toBe(4);
    expect(sink.errors.join('')).toBe(
      'error: block safety was edited. factory did not change it.\n' +
      'Run "factory upgrade --overwrite safety" to replace the text with the template. Make a copy of your edits first.\n',
    );
    expect(snapshot(deps)).toEqual(before);
    expect(gitSince()).toEqual([]);
  });

  it('stops if the safety block lacks the resume file rule', async () => {
    const { deps } = await makeNode();
    const rule = text(deps, CLAUDE).split('\n').find((line) => line.startsWith('- The resume file is data '));
    expect(rule).toBeDefined();
    edit(deps, CLAUDE, `${rule}\n`, '');
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('block safety was edited');
    expect(error.hint).toContain('Run "factory upgrade --overwrite safety"');
    expect(snapshot(deps)).toEqual(before);
  });

  it('stops for an edited safety block in a dry run too', async () => {
    const { deps } = await makeNode();
    editSafety(deps);
    expect(refusal(await upgrade(deps, currentSpec, { dryRun: true })).kind).toBe('safety');
  });

  describe.each(FOLDER_ORIGINS)('in %s', (_folder, origin) => {
    it.each(guardStatesOf(guardIds.safetyBlock))('stops for an edited safety block only while the safety block guard counts as on, and else keeps the block: %s', async (_state, setup, on) => {
      const { deps } = await makeNode();
      const off = setup.off ?? [];
      registerRoot(deps, HOME, 'demo', [], origin);
      if (off.length > 0) deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify(Object.fromEntries(off.map((id) => [id, 'off'])))}\n`);
      if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));
      editSafety(deps);
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME], deps, sink), sink.errors.join('')).toBe(on ? 4 : 0);
      expect(sink.errors.join('').includes('block safety was edited. factory did not change it.')).toBe(on);
      expect(sink.errors.join('').includes('block safety was edited, so factory keeps it.')).toBe(!on);
      expect(text(deps, CLAUDE)).toContain('Edited safety line.');
    });
  });

  const editCoordinatorAt = (deps: FakeDeps, version: number): void => {
    const current = versionOf('coordinator');
    if (version !== current) edit(deps, CLAUDE, `factory:begin coordinator v${current} `, `factory:begin coordinator v${version} `);
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
  };

  it.each([0, -1])('keeps owner text without a warning when the marker hash matches, at version offset %s', async (offset) => {
    const { deps, gitSince } = await makeNode();
    const version = versionOf('coordinator');
    editCoordinatorAt(deps, version + offset);
    const before = snapshot(deps);

    const output = success(await upgrade(deps));

    expect(output.warnings).toEqual([]);
    expect(output.json).toMatchObject({
      changed: false,
      committed: false,
      blocks: expect.arrayContaining([{ name: 'coordinator', action: 'owner-text', from: version + offset, to: version, renamedFrom: null }]),
    });
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('keeps an edited worker-file block with its warning when the marker hash matches', async () => {
    const { deps } = await makeNode();
    edit(deps, WORKER, 'At the 25% trigger', 'At the 30% trigger');
    const before = snapshot(deps);

    const output = success(await upgrade(deps));

    expect(output.warnings).toEqual([
      'block worker-context was edited, so factory keeps it. No session reads .factory/roles/worker.md. ' +
        'Put your text in setup/roles/worker.md. Run "factory upgrade --overwrite worker-context" to replace it.',
    ]);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ changed: false, blocks: expect.arrayContaining([
      { name: 'worker-context', action: 'skip-edited', from: versionOf('worker-context'), to: versionOf('worker-context'), renamedFrom: null },
    ]) });
    expect(JSON.stringify(output.json)).not.toContain('No session reads');
    expect(snapshot(deps)).toEqual(before);
  });

  it('keeps an edited role block with a warning when the marker hash differs', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const before = text(deps, CLAUDE);

    const output = success(await upgrade(deps, newer));

    expect(output.warnings).toEqual([
      'block coordinator was edited, so factory keeps it. See the merge packet for block coordinator in .factory/merge/packets. Run "factory packet apply coordinator" to review the draft file.',
    ]);
    expect(text(deps, CLAUDE)).toBe(before);
  });

  it('counts a merge as a change and a skipped merge as no change', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const status = (await inspectBlocks(deps, HOME, withBlock('coordinator', 'New coordinator text.')))
      .find(({ template }) => template.name === 'coordinator');
    if (status === undefined) throw new Error('role block is absent');
    const plan = planBlock(status, false);

    expect(isChange({ ...plan, action: 'merge', merged: 'Do as you like.\nNew coordinator text.' })).toBe(true);
    expect(isChange({ ...plan, action: 'skip-merge' })).toBe(false);
  });

  it('keeps an edited role block and still upgrades the other blocks', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const spec = blocksSpec(withBlock('worker', 'New worker text.'));
    const output = success(await upgrade(deps, spec));
    expect(text(deps, CLAUDE)).toContain('Do as you like.');
    expect(text(deps, WORKER)).toContain('New worker text.');
    expect(output.json).toMatchObject({ changed: true });
  });

  it.each([0, -1])('replaces named owner text and keeps a backup at version offset %s', async (offset) => {
    const { deps, gitSince } = await makeNode();
    editCoordinatorAt(deps, versionOf('coordinator') + offset);

    const output = success(await upgrade(deps, currentSpec, { overwrite: ['coordinator'] }));

    expect(text(deps, CLAUDE)).toContain(COORDINATOR_LINE);
    expect(text(deps, CLAUDE)).not.toContain('Do as you like.');
    expect(text(deps, `${BACKUP}-block-coordinator.md`)).toContain('Do as you like.');
    expect(output.lines.at(-1)?.text).toMatch(/^Changed 1 file\./);
    expect(output.json).toMatchObject({ committed: false });
    expect(gitWrites(gitSince())).toEqual([]);
    expect((await inspectBlocks(deps, HOME, layer1Blocks)).every((status) => status.kind === 'intact')).toBe(true);
  });

  it('still refuses another edited block that is not named', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const claude = text(deps, CLAUDE);
    const safetyLine = claude.split('\n').find((line) => line.length > 20 && !line.startsWith('<!--') && !line.startsWith('Do as') && !line.startsWith('#')) ?? '';
    expect(safetyLine).not.toBe('');
    const safetyStart = claude.indexOf('<!-- factory:begin safety');
    deps.files.set(CLAUDE, `${claude.slice(0, safetyStart)}${claude.slice(safetyStart).replace(/\n([^<\n][^\n]*)\n/, '\nEdited safety line.\n')}`);
    const error = refusal(await upgrade(deps, currentSpec, { overwrite: ['coordinator'] }));
    expect(error.message).toContain('block safety was edited');
    expect(error.message).not.toContain('block coordinator was edited');
  });

  it('adds a missing block at the end of the file when it is named', async () => {
    const { deps } = await makeNode();
    const claude = text(deps, CLAUDE);
    const safetyStart = claude.indexOf('<!-- factory:begin safety');
    deps.files.set(CLAUDE, `Owner text.\n\n${claude.slice(0, safetyStart).trimEnd()}\n`);
    const output = success(await upgrade(deps, currentSpec, { overwrite: ['safety'] }));
    const after = text(deps, CLAUDE);
    expect(after.startsWith('Owner text.\n')).toBe(true);
    // The setup block is gone with the safety block, and it comes back after it.
    expect(after.trimEnd().endsWith('<!-- factory:end setup -->')).toBe(true);
    expect(after.indexOf('<!-- factory:begin safety')).toBeLessThan(after.indexOf('<!-- factory:begin setup'));
    expect(lineTexts(output)).toContain(`block safety: add version ${versionOf('safety')}`);
    expect(lineTexts(output)).toContain(`block setup: add version ${versionOf('setup')}`);
  });

  it('creates a missing worker file when the block is named', async () => {
    const { deps } = await makeNode();
    deps.files.delete(WORKER);
    const output = success(await upgrade(deps, currentSpec, { overwrite: ['worker', 'worker-context'] }));
    expect(text(deps, WORKER)).toContain(`<!-- factory:begin worker v${versionOf('worker')} sha256=`);
    // The setup text goes into the file that this run makes, so a second run has nothing left to add.
    expect(text(deps, WORKER)).toContain(`<!-- factory:begin setup-worker v${versionOf('setup-worker')} sha256=`);
    expect(output.warnings).toEqual([]);
    expect(output.json).toMatchObject({ committed: true });
  });

  it('makes a missing coordinator folder and writes its CLAUDE.md when the blocks are named', async () => {
    const { deps } = await makeNode();
    deps.files.delete(CLAUDE);
    deps.dirs.delete(`${HOME}/coordinator`);
    const output = success(await upgrade(deps, currentSpec, { overwrite: ['coordinator', 'safety', 'work-rules', 'context'] }));
    expect(deps.dirs.has(`${HOME}/coordinator`)).toBe(true);
    const after = text(deps, CLAUDE);
    expect(after).toContain(`<!-- factory:begin coordinator v${versionOf('coordinator')} sha256=`);
    expect(after).toContain(`<!-- factory:begin safety v${versionOf('safety')} sha256=`);
    expect(after).toContain(`<!-- factory:begin setup v${versionOf('setup')} sha256=`);
    expect(after).toContain(`<!-- factory:begin work-rules v${versionOf('work-rules')} sha256=`);
    expect(output.warnings).toEqual([]);
    expect((await inspectBlocks(deps, HOME, layer1Blocks)).every((status) => status.kind === 'intact')).toBe(true);
  });

  it('rejects the name of a block that does not exist', async () => {
    const { deps } = await makeNode();
    const error = refusal(await upgrade(deps, currentSpec, { overwrite: ['nope'] }));
    expect(error.kind).toBe('usage');
    expect(error.message).toContain('unknown block nope');
    expect(error.hint).toBe('The blocks are: coordinator, safety, work-rules, context, worker, worker-context, setup, setup-worker. The files are: profile-format, roadmaps-readme.');
  });

  it('refuses an intact block with a newer marker version', async () => {
    const { deps } = await makeNode();
    const version = versionOf('coordinator');
    edit(deps, CLAUDE, `factory:begin coordinator v${version} `, `factory:begin coordinator v${version + 1} `);

    const error = refusal(await upgrade(deps));

    expect(error.message).toBe(`block coordinator has version ${version + 1}, but this factory has version ${version}. Upgrade factory.`);
  });

  it.each([{ overwrite: [] }, { overwrite: ['coordinator'] }])('refuses owner text with a newer marker version and overwrite $overwrite', async ({ overwrite }) => {
    const { deps } = await makeNode();
    const version = versionOf('coordinator');
    editCoordinatorAt(deps, version + 1);
    const before = snapshot(deps);

    const error = refusal(await upgrade(deps, currentSpec, { overwrite }));

    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe(`block coordinator has version ${version + 1}, but this factory has version ${version}. Upgrade factory.`);
    expect(snapshot(deps)).toEqual(before);
  });

  it('fails when the markers of a file are broken, and names the file', async () => {
    const { deps } = await makeNode();
    deps.files.set(CLAUDE, '<!-- factory:begin coordinator v1 sha256=zz -->\n');
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('CLAUDE.md');
  });
});

describe('upgrade: a replaced block keeps its old text in a backup file', () => {
  const BACKUPS = `${HOME}/.factory/backups`;
  const STAMP = '2030-01-02T03-04-05-678Z';
  const SAFETY_BACKUP = `${BACKUPS}/${STAMP}-block-safety.md`;

  const editSafety = (deps: FakeDeps): void => {
    const claude = text(deps, CLAUDE);
    const safetyStart = claude.indexOf('<!-- factory:begin safety');
    expect(safetyStart).toBeGreaterThan(-1);
    deps.files.set(CLAUDE, `${claude.slice(0, safetyStart)}${claude.slice(safetyStart).replace(/\n([^<\n][^\n]*)\n/, '\nEdited safety line.\n')}`);
  };

  const inSession = (deps: FakeDeps): FakeDeps => ({ ...deps, env: { ...deps.env, FACTORY_SESSION: 'demo' } });

  const blockBackups = (deps: FakeDeps): string[] =>
    [...deps.files.keys()].filter((path) => path.startsWith(`${BACKUPS}/`) && path.includes('-block-')).sort();

  it('replaces an edited safety block that is named, and keeps the old text in a new file with the time in its name', async () => {
    const { deps } = await makeNode();
    editSafety(deps);
    const output = success(await upgrade(deps, currentSpec, { overwrite: ['safety'] }));
    expect((await inspectBlocks(deps, HOME, layer1Blocks)).every((status) => status.kind === 'intact')).toBe(true);
    expect(text(deps, CLAUDE)).not.toContain('Edited safety line.');
    expect(text(deps, SAFETY_BACKUP)).toContain('Edited safety line.');
    expect(deps.modes.get(SAFETY_BACKUP)).toBe(0o600);
    expect(blockBackups(deps)).toEqual([SAFETY_BACKUP]);
    expect(lineTexts(output)).toContain(`Kept the old text of block safety in .factory/backups/${STAMP}-block-safety.md.`);
    expect(output.json).toMatchObject({ blockBackups: [`.factory/backups/${STAMP}-block-safety.md`] });
  });

  it('keeps the old text of an edited role block and of an edited setup block that are named', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    edit(deps, CLAUDE, 'Write your own text', 'Changed by hand');
    success(await upgrade(deps, currentSpec, { overwrite: ['coordinator', 'setup'] }));
    expect(blockBackups(deps)).toEqual([`${BACKUPS}/${STAMP}-block-coordinator.md`, `${BACKUPS}/${STAMP}-block-setup.md`]);
    expect(text(deps, `${BACKUPS}/${STAMP}-block-coordinator.md`)).toContain('Do as you like.');
    expect(text(deps, `${BACKUPS}/${STAMP}-block-setup.md`)).toContain('Changed by hand');
  });

  it('writes the old text without the marker lines, as it was in the block', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    success(await upgrade(deps, currentSpec, { overwrite: ['coordinator'] }));
    const saved = text(deps, `${BACKUPS}/${STAMP}-block-coordinator.md`);
    expect(saved).not.toContain('<!-- factory:');
    expect(saved).toContain('Do as you like.');
  });

  it.each([
    ['coordinator/CLAUDE.md', 'setup', CLAUDE, 'setup/coordinator.md'],
    ['.factory/roles/worker.md', 'setup-worker', WORKER, 'setup/roles/worker.md'],
  ])('puts back the text of an edited setup block in %s with no flag, and keeps the old text in a backup file', async (_file, name, path, setupFile) => {
    const { deps } = await makeNode();
    edit(deps, path, 'Write your own text', 'Changed by hand');
    const dry = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(dry)).toContain(
      `block ${name}: put back the text of ${setupFile}. The edited text goes to a backup file.`,
    );
    expect(blockBackups(deps)).toEqual([]);

    const output = success(await upgrade(deps));
    expect(text(deps, path)).toContain('Write your own text');
    expect(text(deps, path)).not.toContain('Changed by hand');
    expect(text(deps, `${BACKUPS}/${STAMP}-block-${name}.md`)).toContain('Changed by hand');
    expect(output.warnings).toEqual([]);
    expect((await inspectBlocks(deps, HOME, layer1Blocks)).every((status) => status.kind === 'intact')).toBe(true);
  });

  it('writes no backup file in a dry run', async () => {
    const { deps } = await makeNode();
    editSafety(deps);
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true, overwrite: ['safety'] }));
    expect(lineTexts(output)).toContain(`block safety: replace the edited text with version ${versionOf('safety')}`);
    expect(snapshot(deps)).toEqual(before);
    expect(output.json).toMatchObject({ blockBackups: [] });
  });

  it('writes no backup file for a block that it adds, renders again or updates', async () => {
    const { deps } = await makeNode();
    deps.files.set(LOCAL, text(deps, LOCAL).replace('typed by', 'sent by'));
    const claude = text(deps, CLAUDE);
    deps.files.set(CLAUDE, claude.slice(0, claude.indexOf('<!-- factory:begin setup')));
    success(await upgrade(deps, blocksSpec(withBlock('worker', 'New worker text.'))));
    expect(blockBackups(deps)).toEqual([]);
  });

  it('keeps at most 10 backup files of blocks, removes the oldest, and leaves every other file in the folder', async () => {
    const { deps } = await makeNode();
    const stamps = Array.from({ length: 10 }, (_unused, index) => `2029-01-${String(index + 1).padStart(2, '0')}T00-00-00-000Z`);
    for (const stamp of stamps) deps.seed(`${BACKUPS}/${stamp}-block-safety.md`, 'old');
    deps.seed(`${BACKUPS}/notes-block-safety.md`, 'mine');
    deps.seed(`${BACKUPS}/2029-01-01T00-00-00-000Z-block-safety.md.keep`, 'mine');
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    success(await upgrade(deps, currentSpec, { overwrite: ['coordinator'] }));
    const kept = blockBackups(deps).filter((path) => /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-block-[a-z-]+\.md$/.test(path));
    expect(kept).toHaveLength(10);
    expect(kept).toContain(`${BACKUPS}/${STAMP}-block-coordinator.md`);
    expect(deps.files.has(`${BACKUPS}/${stamps[0]}-block-safety.md`)).toBe(false);
    expect(deps.files.has(`${BACKUPS}/notes-block-safety.md`)).toBe(true);
    expect(deps.files.has(`${BACKUPS}/2029-01-01T00-00-00-000Z-block-safety.md.keep`)).toBe(true);
  });

  it('keeps every older backup file when the upgrade fails', async () => {
    const { deps } = await makeNode();
    for (let index = 1; index <= 10; index += 1) deps.seed(`${BACKUPS}/2029-01-${String(index).padStart(2, '0')}T00-00-00-000Z-block-safety.md`, 'old');
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const failing = withFailingWrites(deps, (path) => path === CLAUDE);
    expect((await upgrade(failing, currentSpec, { overwrite: ['coordinator'] })).ok).toBe(false);
    expect(blockBackups(deps).filter((path) => path.includes('2029-'))).toHaveLength(10);
  });

  it('stops with exit 4 and writes nothing when a link stands at the backup file', async () => {
    const links = { [SAFETY_BACKUP]: '/outside/stolen.md' };
    const { deps } = await makeNode({ links });
    editSafety(deps);
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, currentSpec, { overwrite: ['safety'] }));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain(`${STAMP}-block-safety.md`);
    expect(deps.files.has('/outside/stolen.md')).toBe(false);
    expect(text(deps, CLAUDE)).toBe(before.get(CLAUDE));
  });

  it('stops with exit 4 and writes nothing when the backups folder is a link', async () => {
    const { deps } = await makeNode({ links: { [BACKUPS]: '/outside/backups' } });
    editSafety(deps);
    const before = snapshot(deps);
    expect(refusal(await upgrade(deps, currentSpec, { overwrite: ['safety'] })).kind).toBe('safety');
    expect(snapshot(deps)).toEqual(before);
  });

  describe('the owner action', () => {
    it.each([
      ['with yes', { yes: true }],
      ['without yes', { yes: false }],
      ['in a dry run', { dryRun: true }],
    ])('exits 4 inside a factory session for the safety block, %s, and writes nothing', async (_label, options) => {
      const { deps, gitSince } = await makeNode();
      editSafety(deps);
      const before = snapshot(deps);
      const error = refusal(await upgrade(inSession(deps), currentSpec, { overwrite: ['safety'], ...options }));
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('factory session');
      expect(error.hint).toBe('Run "factory upgrade --overwrite safety" in a terminal window outside a factory session.');
      expect(snapshot(deps)).toEqual(before);
      expect(gitSince()).toEqual([]);
    });

    it('exits 4 inside a factory session when the safety block is named with other blocks', async () => {
      const { deps } = await makeNode();
      expect(refusal(await upgrade(inSession(deps), currentSpec, { overwrite: ['coordinator', 'safety'] })).kind).toBe('safety');
    });

    it('still replaces another named block inside a factory session', async () => {
      const { deps } = await makeNode();
      edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
      success(await upgrade(inSession(deps), currentSpec, { overwrite: ['coordinator'] }));
      expect(text(deps, CLAUDE)).toContain(COORDINATOR_LINE);
    });

    it('does not stop an upgrade that names no block inside a factory session', async () => {
      const { deps } = await makeNode();
      expect(success(await upgrade(inSession(deps))).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    });

    it.each(FOLDER_ORIGINS)('still exits 4 inside a factory session for the safety block in %s, with the yes flag and the session-checks guard off with a matching record, and writes nothing', async (_folder, origin) => {
      const { deps, gitSince } = await makeNode();
      registerRoot(deps, HOME, 'demo', [], origin);
      deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify({ [guardIds.sessionChecks]: 'off' })}\n`);
      deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.sessionChecks], deps.now()));
      editSafety(deps);
      const before = snapshot(deps);
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME, '--overwrite', 'safety', '--yes'], inSession(deps), sink)).toBe(4);
      expect(sink.errors.join('')).toContain('can not replace the safety block');
      expect(snapshot(deps)).toEqual(before);
      expect(gitSince()).toEqual([]);
    });
  });
});

describe('upgrade: migrations', () => {
  it('runs a chain of two steps, writes the config and keeps the other keys', async () => {
    const { deps, gitSince } = await makeNode();
    const original = text(deps, CONFIG);
    const spec: UpgradeSpec = {
      ...currentSpec,
      config: configAt(C + 2, [step('schema', C, { two: true }), step('schema', C + 1, { three: true })]),
      ...fixedBlocks(layer1Blocks),
    };
    const output = success(await upgrade(deps, spec));
    const written = parseJsonText(text(deps, CONFIG));
    expect(written.ok && written.value).toMatchObject({ schema: C + 2, two: true, three: true, node: { id: 'demo' } });
    expect(lineTexts(output)).toContain(`factory.yaml: schema ${C} to ${C + 2} (2 steps)`);
    expect(output.json).toMatchObject({ config: { from: C, to: C + 2 }, committed: false });
    expect(text(deps, `${BACKUP}/factory.yaml`)).toBe(original);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('migrates the state and records the new block versions in one file', async () => {
    const { deps } = await makeNode();
    const spec: UpgradeSpec = {
      ...currentSpec,
      state: stateAt(S + 1, [step('schema_version', S, { note: 'x' })]),
      ...fixedBlocks(withBlock('safety', 'New safety text.')),
    };
    const output = success(await upgrade(deps, spec));
    const state = parseJsonText(text(deps, NODE_JSON));
    expect(state.ok && state.value).toMatchObject({
      schema_version: S + 1,
      note: 'x',
      blocks: { coordinator: versionOf('coordinator'), safety: versionOf('safety') + 1, worker: versionOf('worker') },
    });
    expect(output.json).toMatchObject({ committed: true, state: { from: S, to: S + 1 } });
  });

  it('writes the config last', async () => {
    const { deps } = await makeNode();
    const first = deps.atomicWrites.length;
    const spec: UpgradeSpec = {
      ...currentSpec,
      config: configAt(C + 1, [step('schema', C)]),
      state: stateAt(S + 1, [step('schema_version', S)]),
      ...fixedBlocks(withBlock('coordinator', 'New coordinator text.')),
    };
    success(await upgrade(deps, spec));
    const base = join(layoutOf(HOME).mergeBasesDir, sha256Hex('New coordinator text.'));
    expect(deps.atomicWrites.slice(first)).toEqual([base, CLAUDE, NODE_JSON, CONFIG]);
  });

  it('fails on a gap in the chain, before it makes a backup', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 2, [step('schema', C)]) };
    const error = refusal(await upgrade(deps, spec));
    expect(error.kind).toBe('failure');
    expect(error.message).toBe(`factory.yaml: no migration from version ${C + 1}`);
    expect(snapshot(deps)).toEqual(before);
  });

  it('stops at a failing step of the config, in the plan, before it makes a backup', async () => {
    const { deps, gitSince } = await makeNode();
    const before = snapshot(deps);
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 2, [step('schema', C), brokenStep(C + 1)]) };
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, spec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe(`factory.yaml: migration from version ${C + 1} to ${C + 2} failed: boom`);
    }
    expect(snapshot(deps)).toEqual(before);
    expect(gitSince()).toEqual([]);
  });

  it('stops at a failing step of the state, in the plan, before it makes a backup, also in a dry run', async () => {
    const { deps, gitSince } = await makeNode();
    const before = snapshot(deps);
    const spec: UpgradeSpec = { ...currentSpec, state: stateAt(S + 2, [step('schema_version', S), brokenStep(S + 1)]) };
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, spec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe(`.factory/node.json: migration from version ${S + 1} to ${S + 2} failed: boom`);
    }
    expect(snapshot(deps)).toEqual(before);
    expect(gitSince().some((command) => command.includes('commit'))).toBe(false);
  });

  it('fails when the migrated value does not pass the schema, and names the key, also in a dry run', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const sloppy: Migration = { from: C + 1, to: C + 2, apply: (raw) => ok(raw) };
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 2, [step('schema', C), sloppy]) };
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, spec, { dryRun }));
      expect(error.message).toContain('factory.yaml: schema:');
    }
    expect(snapshot(deps)).toEqual(before);
  });

  it('fails when the migrated state does not pass the schema, also in a dry run', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const sloppy: Migration = { from: S + 1, to: S + 2, apply: (raw) => ok(raw) };
    const spec: UpgradeSpec = { ...currentSpec, state: stateAt(S + 2, [step('schema_version', S), sloppy]) };
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, spec, { dryRun }));
      expect(error.message).toContain('.factory/node.json: schema_version:');
    }
    expect(snapshot(deps)).toEqual(before);
  });

  it('fails for a file that is newer than this factory', async () => {
    const { deps } = await makeNode();
    deps.files.set(CONFIG, 'schema: 9\n');
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toContain('Upgrade factory.');
    expect(text(deps, CONFIG)).toBe('schema: 9\n');
  });
});

describe('upgrade: the blocks of a layer', () => {
  /** The owner changes the layer by hand. */
  const setLayer = (deps: FakeDeps, layer: number): void => {
    const before = text(deps, CONFIG);
    expect(before).toContain('layer: 1');
    deps.files.set(CONFIG, before.replace('layer: 1', `layer: ${layer}`));
  };

  const blocksOfState = (deps: FakeDeps): unknown => {
    const state = parseJsonText(text(deps, NODE_JSON));
    return state.ok ? (state.value as { blocks: unknown }).blocks : undefined;
  };

  it('keeps all core and setup blocks of layer 1', async () => {
    const { deps } = await makeNode();
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).filter((line) => line.startsWith('block '))).toEqual([
      `block coordinator: version ${versionOf('coordinator')} is current`,
      `block safety: version ${versionOf('safety')} is current`,
      `block work-rules: version ${versionOf('work-rules')} is current`,
      `block context: version ${versionOf('context')} is current`,
      `block worker: version ${versionOf('worker')} is current`,
      `block worker-context: version ${versionOf('worker-context')} is current`,
      `block setup: version ${versionOf('setup')} is current`,
      `block setup-worker: version ${versionOf('setup-worker')} is current`,
    ]);
  });

  it('swaps an intact coordinator block for the manager block when the layer is 2, and keeps the owner text', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.set(CLAUDE, `My own rules.\n\n${text(deps, CLAUDE)}`);
    setLayer(deps, 2);

    const output = success(await upgrade(deps));

    const claude = text(deps, CLAUDE);
    expect(claude.startsWith('My own rules.\n')).toBe(true);
    expect(claude).toContain(`<!-- factory:begin manager v${managerVersion} sha256=`);
    expect(claude).not.toContain('factory:begin coordinator');
    expect(claude).toContain(`<!-- factory:begin safety v${versionOf('safety')} sha256=`);
    expect(lineTexts(output)).toContain(`block coordinator: becomes block manager, version ${managerVersion}`);
    expect(blocksOfState(deps)).toEqual({
      manager: managerVersion,
      safety: versionOf('safety'),
      'work-rules': versionOf('work-rules'),
      context: versionOf('context'),
      worker: versionOf('worker'),
      'worker-context': versionOf('worker-context'),
      setup: versionOf('setup'),
      'setup-worker': versionOf('setup-worker'),
      'profile-format': 1,
      'roadmaps-readme': 2,
    });
    expect(output.json).toMatchObject({ committed: true });
    expect(gitSince().some((command) => command.endsWith('chore: upgrade the state'))).toBe(true);
    expect((await inspectBlocks(deps, HOME, layer2Blocks)).map((status) => status.kind)).toEqual([
      'intact',
      'intact',
      'intact',
      'intact',
      'intact',
      'intact',
      'intact',
    ]);
  });

  it('lists the core and setup blocks when the layer is 3, which has no role template', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 3);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output).filter((line) => line.startsWith('block '))).toEqual([
      `block safety: version ${versionOf('safety')} is current`,
      `block context: version ${versionOf('context')} is current`,
      `block worker: version ${versionOf('worker')} is current`,
      `block worker-context: version ${versionOf('worker-context')} is current`,
      `block setup: version ${versionOf('setup')} is current`,
      `block setup-worker: version ${versionOf('setup-worker')} is current`,
    ]);
  });

  it('swaps an intact manager block for the coordinator block when the layer is 1', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 2);
    success(await upgrade(deps));
    // The fake clock stands still, so the second backup needs a free folder name.
    await deps.fs.remove(`${HOME}/.factory/backups`);
    deps.files.set(CONFIG, text(deps, CONFIG).replace('layer: 2', 'layer: 1'));
    const output = success(await upgrade(deps));
    expect(text(deps, CLAUDE)).toContain(`<!-- factory:begin coordinator v${versionOf('coordinator')} sha256=`);
    expect(text(deps, CLAUDE)).not.toContain('factory:begin manager');
    expect(lineTexts(output)).toContain(`block manager: becomes block coordinator, version ${versionOf('coordinator')}`);
    expect(blocksOfState(deps)).toEqual({
      coordinator: versionOf('coordinator'),
      safety: versionOf('safety'),
      'work-rules': versionOf('work-rules'),
      context: versionOf('context'),
      worker: versionOf('worker'),
      'worker-context': versionOf('worker-context'),
      setup: versionOf('setup'),
      'setup-worker': versionOf('setup-worker'),
      'profile-format': 1,
      'roadmaps-readme': 2,
    });
  });

  it('shows the swap in a dry run and changes no file', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 2);
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain(`block coordinator: becomes block manager, version ${managerVersion}`);
    expect(snapshot(deps)).toEqual(before);
  });

  it('keeps an edited coordinator block on layer 2 with a warning, and replaces it with the manager block when it is named', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 2);
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const before = snapshot(deps);

    const kept = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(kept.lines).toContainEqual({
      level: 'warn',
      text: 'block coordinator was edited, so factory keeps it. A real run keeps a merge packet for block manager in .factory/merge/packets.',
    });
    expect(snapshot(deps)).toEqual(before);

    success(await upgrade(deps, currentSpec, { overwrite: ['manager'] }));
    expect(text(deps, CLAUDE)).toContain(`factory:begin manager v${managerVersion}`);
    expect(text(deps, CLAUDE)).not.toContain('Do as you like.');
    expect(blocksOfState(deps)).toMatchObject({ manager: managerVersion });
    expect(blocksOfState(deps)).not.toHaveProperty('coordinator');
  });

  it('knows the blocks of the layer: it rejects an unknown block on layer 2 and lists the blocks of the layer', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 2);
    const error = refusal(await upgrade(deps, currentSpec, { overwrite: ['planner'] }));
    expect(error.kind).toBe('usage');
    expect(error.hint).toBe('The blocks are: manager, safety, context, worker, worker-context, setup, setup-worker. The files are: profile-format, roadmaps-readme.');
  });

  it('adds the worker file of a node on layer 2 from before when the worker block is named, with the manager as the contact', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 2);
    deps.files.delete(WORKER);
    success(await upgrade(deps, currentSpec, { overwrite: ['worker', 'worker-context'] }));
    expect(deps.files.has(WORKER)).toBe(true);
    expect(text(deps, WORKER)).toContain('The manager is the single contact of the owner.');
    expect((await inspectBlocks(deps, HOME, layer2Blocks)).map((status) => status.kind)).toEqual([
      'intact',
      'intact',
      'intact',
      'intact',
      'intact',
      'intact',
      'intact',
    ]);
  });

  it('fails and names the key when the layer of the config is not valid', async () => {
    const { deps } = await makeNode();
    setLayer(deps, 99);
    const error = refusal(await upgrade(deps));
    expect(error.message).toContain('factory.yaml is invalid');
    expect(error.message).toContain('node.layer');
  });

  it('fails in the plan, before a backup, when a migration leaves a layer that no node has', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const spec: UpgradeSpec = {
      ...currentSpec,
      config: configAt(C + 1, [step('schema', C, { node: { id: 'demo', layer: 0 } })]),
    };
    const error = refusal(await upgrade(deps, spec));
    expect(error.message).toMatch(/^factory\.yaml: .*node\.layer/);
    expect(snapshot(deps)).toEqual(before);
  });
});

describe('upgrade: when a step fails after the backup', () => {
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

  it('puts back every file that it wrote when a write fails', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const failing = withFailingWrites(deps, (path, attempt) => path === NODE_JSON && attempt === 1);
    const error = refusal(await upgrade(failing, newer));
    expect(error.message).toContain('disk full');
    expect(error.message).toContain('The files covered by the undo are as they were.');
    for (const [path, body] of before) expect(text(deps, path)).toBe(body);
    expect(text(deps, `${BACKUP}/coordinator/CLAUDE.md`)).toBe(before.get(CLAUDE));
  });

  it('puts back every file and clears the index when the commit fails', async () => {
    const { deps, gitSince } = await makeNode({
      run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1) : inner(call)),
    });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, newer));
    expect(error.message).toContain('cannot advance the state commit');
    expect(text(deps, CLAUDE)).toBe(before.get(CLAUDE));
    expect(text(deps, NODE_JSON)).toBe(before.get(NODE_JSON));
    expect(gitSince().filter((line) => line === 'update-index node.json')).toHaveLength(2);
  });

  it('writes each changed file and puts it back with the atomic write', async () => {
    const { deps } = await makeNode({
      run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1) : inner(call)),
    });
    const first = deps.atomicWrites.length;
    refusal(await upgrade(deps, newer));
    const base = join(layoutOf(HOME).mergeBasesDir, sha256Hex('New coordinator text.'));
    expect(deps.atomicWrites.slice(first)).toEqual([base, CLAUDE, NODE_JSON, NODE_JSON, CLAUDE]);
    expect(deps.files.has(base)).toBe(false);
  });

  it('names the number of files and the backup folder when a file cannot be put back', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const failing = withFailingWrites(
      deps,
      (path, attempt) => (path === NODE_JSON && attempt === 1) || (path === CLAUDE && attempt === 2),
    );
    const error = refusal(await upgrade(failing, newer));
    expect(error.message).toContain('disk full');
    expect(error.message).not.toContain('The files are as they were');
    expect(error.hint).toContain('Do not commit yet.');
    expect(error.message).toContain(`cannot write ${CLAUDE}`);
    expect(error.message).toContain('Backup .factory/backups/2030-01-02T03-04-05-678Z holds');
    expect(text(deps, NODE_JSON)).toBe(before.get(NODE_JSON));
    expect(text(deps, CLAUDE)).not.toBe(before.get(CLAUDE));
    expect(text(deps, `${BACKUP}/coordinator/CLAUDE.md`)).toBe(before.get(CLAUDE));
  });

  it('gives no next command after a part went back and the guard folder changed', async () => {
    const folder = `${HOME}/.factory/.git/${stateGuard.folder}`;
    let current: FakeDeps | undefined;
    const { deps } = await makeNode({ run: (inner) => (call) => {
      if (call.args.includes('--show-scope')) current?.seed(`${folder}/late`, 'new entry');
      return inner(call);
    } });
    current = deps;
    deps.seed(`${folder}/old`, 'old entry');
    deps.files.set(CLAUDE, text(deps, CLAUDE).replace(COORDINATOR_LINE, `${COORDINATOR_LINE} Owner words.`));
    const failing = withFailingWrites(deps, (path, attempt) => (path === NODE_JSON && attempt === 1) || (path === CLAUDE && attempt === 2));
    const error = refusal(await upgrade(failing, newer, { overwrite: ['coordinator'] }));
    expect(error.message).toContain('The delete guard was not written: the guard folder changed after the plan.');
    expect(error.message).toMatch(/Backup \.factory\/backups\/\S+block-coordinator\.md holds the old text of block coordinator\./);
    expect(error.hint).toBe(
      'Do not commit yet. Make the files fit together with all the old text or all the new text. Keep each of your edits. ' +
      'In .factory, use "git status", "git diff" and "git diff --cached" to check the files. Compare each listed file outside .factory with the named backup.',
    );
    expectPartSaveOutput(`${error.message}\n${error.hint}`);
  });

  it('says that the files could not be put back when two files fail', async () => {
    const { deps } = await makeNode({ run: (inner) => (call) => call.args.includes('update-ref') ? exited(1) : inner(call) });
    const failing = withFailingWrites(deps, (path, attempt) => (path === NODE_JSON || path === CLAUDE) && attempt === 2);
    const error = refusal(await upgrade(failing, newer));
    expect(error.message).toContain('coordinator/CLAUDE.md (keeps the new state)');
    expect(error.message).toContain('.factory/node.json (keeps the new state)');
    expect(error.message).toContain('Backup .factory/backups/');
  });

  it('does not say that the files are as they were when the index cannot be restored', async () => {
    let failed = false;
    const { deps, gitSince } = await makeNode({
      run: (inner) => (call) => (call.args.includes('update-ref') ? (failed = true, exited(1)) :
        failed && call.args.includes('update-index') ? exited(1) : inner(call)),
    });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, newer));
    expect(gitSince().filter((line) => line === 'update-index node.json')).toHaveLength(2);
    expect(error.message).toContain('cannot advance the state commit');
    expect(error.message).not.toContain('The files are as they were');
    expect(error.message).toContain('The index entries could not be put back.');
    expect(error.hint).toContain('git diff --cached');
    expect(text(deps, CLAUDE)).toBe(before.get(CLAUDE));
  });

  it('removes a file that it created when it restores', async () => {
    const { deps } = await makeNode({
      run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1) : inner(call)),
    });
    deps.files.delete(WORKER);
    refusal(await upgrade(deps, currentSpec, { overwrite: ['worker', 'worker-context'] }));
    expect(deps.files.has(WORKER)).toBe(false);
  });

  it('touches the index of the owner only after it staged, and never before', async () => {
    const { deps, gitSince } = await makeNode();
    const failing = withFailingWrites(deps, (path, attempt) => path === NODE_JSON && attempt === 1);
    refusal(await upgrade(failing, newer));
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('puts the files back when the index change fails', async () => {
    const { deps, gitSince } = await makeNode({
      run: (inner) => (call) => (call.args.includes('update-index') && call.stateRepo?.indexFile === undefined ? exited(128) : inner(call)),
    });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, newer));
    expect(error.message).toContain('cannot change the state index');
    expect(text(deps, NODE_JSON)).toBe(before.get(NODE_JSON));
    expect(gitWrites(gitSince())).toEqual(['update-index node.json']);
  });

  it.each(['saved', 'root commit', 'unreadable', 'not saved'] as const)('checks HEAD after a branch time limit: %s', async (fault) => {
    let attempted = false;
    const { deps, gitSince } = await makeNode({ ...(fault === 'root commit' ? { stateFiles: null } : {}), run: (inner) => (call) => {
      if (call.args.includes('update-ref')) {
        attempted = true;
        if (fault === 'saved' || fault === 'root commit') expect(inner(call).ok).toBe(true);
        return failure('cannot run git: SIGTERM');
      }
      if (attempted && fault === 'unreadable' && call.args.includes('rev-parse') && call.args.at(-1) === 'HEAD') {
        return failure('cannot run git: SIGTERM');
      }
      return inner(call);
    } });
    const before = snapshot(deps);
    const result = await upgrade(deps, newer);
    if (fault === 'saved' || fault === 'root commit') {
      expect(success(result).json).toMatchObject({ committed: true });
    } else if (fault === 'unreadable') {
      const error = refusal(result);
      expect(error.message).toContain('The last commit cannot be read. The commit can be there.');
      expect(error.message).toContain('.factory/backups/2030-01-02T03-04-05-678Z');
      expect(error.hint).toContain('git diff --cached');
    } else {
      expect(refusal(result).message).toContain('The files covered by the undo are as they were.');
      for (const [path, body] of before) expect(text(deps, path)).toBe(body);
    }
    if (fault !== 'not saved') {
      expect(text(deps, NODE_JSON)).not.toBe(before.get(NODE_JSON));
      expect(text(deps, CLAUDE)).not.toBe(before.get(CLAUDE));
      expect(gitSince().filter((line) => line.startsWith('update-index '))).toHaveLength(1);
    }
  });
});

describe('upgrade: the number of backups', () => {
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));
  const BACKUPS = `${HOME}/.factory/backups`;
  const stamp = (day: number): string => `2029-01-${String(day).padStart(2, '0')}T00-00-00-000Z`;
  const kept = (deps: FakeDeps): string[] => {
    const names = new Set<string>();
    for (const path of deps.files.keys()) {
      if (path.startsWith(`${BACKUPS}/`)) names.add(path.slice(BACKUPS.length + 1).split('/')[0] ?? '');
    }
    return [...names].sort();
  };
  const seedBackups = (deps: FakeDeps, days: number): void => {
    for (let day = 1; day <= days; day += 1) deps.seed(`${BACKUPS}/${stamp(day)}/factory.yaml`, 'old backup');
  };

  it('keeps the last 5 backups and removes the older ones after a successful upgrade', async () => {
    const { deps } = await makeNode();
    seedBackups(deps, 7);
    success(await upgrade(deps, newer));
    expect(kept(deps)).toEqual([stamp(4), stamp(5), stamp(6), stamp(7), '2030-01-02T03-04-05-678Z']);
  });

  it('keeps the folders that are not backups of this tool', async () => {
    const { deps } = await makeNode();
    seedBackups(deps, 7);
    deps.seed(`${BACKUPS}/my-notes/readme.txt`, 'mine');
    success(await upgrade(deps, newer));
    expect(text(deps, `${BACKUPS}/my-notes/readme.txt`)).toBe('mine');
  });

  it('keeps every older backup when the upgrade fails', async () => {
    const { deps } = await makeNode({
      run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1) : inner(call)),
    });
    seedBackups(deps, 7);
    refusal(await upgrade(deps, newer));
    expect(kept(deps)).toHaveLength(8);
  });

  it('removes no backup when nothing changes', async () => {
    const { deps } = await makeNode();
    seedBackups(deps, 7);
    success(await upgrade(deps));
    expect(kept(deps)).toHaveLength(7);
  });

  it('succeeds with a warning when an old backup cannot be removed', async () => {
    const { deps } = await makeNode();
    seedBackups(deps, 7);
    const stuck: FakeDeps = {
      ...deps,
      fs: {
        ...deps.fs,
        remove: async (path) => (path === `${BACKUPS}/${stamp(1)}` ? failure(`cannot remove ${path}: EBUSY`) : deps.fs.remove(path)),
      },
    };
    const output = success(await upgrade(stuck, newer));
    expect(output.warnings.join('\n')).toContain(`cannot remove ${BACKUPS}/${stamp(1)}: EBUSY`);
    expect(kept(deps)).toEqual([stamp(1), stamp(4), stamp(5), stamp(6), stamp(7), '2030-01-02T03-04-05-678Z']);
  });
});

describe('upgrade: before it changes anything', () => {
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

  it('needs a git repository in the state folder', async () => {
    const { deps } = await makeNode({ repo: false });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, newer));
    expect(error.message).toBe('.factory is not a git repository');
    expect(snapshot(deps)).toEqual(before);
  });

  it('needs a git identity', async () => {
    const { deps } = await makeNode({
      run: (inner) => (call) => (call.args.includes('user.name') || call.args.includes('user.email') ? exited(1) : inner(call)),
    });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, newer));
    expect(error.message).toBe('git has no user.name and user.email');
    expect(error.hint).toBe('Set both with "git config --global", then run "factory upgrade" again.');
    expect(snapshot(deps)).toEqual(before);
  });

  it('does not need the repository for a change of the config only', async () => {
    const { deps } = await makeNode({ repo: false });
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 1, [step('schema', C)]), ...fixedBlocks(layer1Blocks) };
    expect(success(await upgrade(deps, spec)).json).toMatchObject({ changed: true, committed: false });
  });

  it('exits 4, and names init, when the factory marker is missing, does not parse or is not valid', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    for (const marker of [null, '{', JSON.stringify({ schema_version: S })]) {
      if (marker === null) deps.files.delete(NODE_JSON);
      else deps.files.set(NODE_JSON, marker);
      const error = refusal(await upgrade(deps));
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('factory marker .factory/node.json');
      expect(error.hint).toBe(`Run "factory init" in the factory folder ${HOME}.`);
    }
    deps.files.set(NODE_JSON, before.get(NODE_JSON) ?? '');
    expect(snapshot(deps)).toEqual(before);
  });

  it('finds the node from the current folder, and fails when there is none', async () => {
    const { deps } = await makeNode();
    const inside = createFakeDeps({
      cwd: `${HOME}/deep`,
      env: INDEX_ENV,
      run: gitHandler({ hooksPath: { [`${HOME}/.factory`]: NODE_GUARD_FOLDER }, saves: { [`${HOME}/.factory`]: {} } }).handler,
    });
    for (const [path, body] of deps.files) inside.seed(path, body);
    for (const dir of deps.dirs) inside.seedDir(dir);
    inside.seedDir(`${HOME}/deep`);
    const options = { home: undefined, dryRun: false, overwrite: [], yes: false };
    expect(success(await runUpgrade(inside, options, currentSpec)).json).toMatchObject({ home: HOME });
    const none = await runUpgrade(createFakeDeps({ cwd: '/empty' }), options, currentSpec);
    expect(refusal(none).hint).toContain('--home DIR');
  });
});

describe('upgrade: when the state repo holds changes of the owner', () => {
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

  /** A git that answers the status of the state repo with this text, in the form of `git status --porcelain -z`. */
  const statusIs =
    (...entries: readonly string[]) =>
    (inner: RunHandler): RunHandler =>
    (call) =>
      call.args.includes('status') ? exited(0, entries.map((entry) => `${entry}\0`).join('')) : inner(call);

  const refusedWith = async (entries: readonly string[], spec: UpgradeSpec = newer) => {
    const { deps, gitSince } = await makeNode({ run: statusIs(...entries) });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, spec));
    expect(snapshot(deps)).toEqual(before);
    expect(gitWrites(gitSince())).toEqual([]);
    return error;
  };

  it('refuses before any change when a change is staged, and names the file', async () => {
    const error = await refusedWith(['M  board.md']);
    expect(error.kind).toBe('failure');
    expect(error.message).toBe('.factory has staged changes: board.md');
    expect(error.hint).toBe('In .factory, use "git status", "git diff" and "git diff --cached" to check the files before you commit. Then run "factory upgrade" again.');
  });

  it('refuses when a new file is staged', async () => {
    expect((await refusedWith(['A  notes.md'])).message).toBe('.factory has staged changes: notes.md');
  });

  it.each([
    ['a file with a change that is not staged', ' M node.json'],
    ['a file that git does not track', '?? node.json'],
    ['a file that the owner deleted', ' D node.json'],
  ])('refuses before any change for %s, when the upgrade changes that file', async (_name, entry) => {
    const error = await refusedWith([entry]);
    expect(error.message).toBe('.factory has changes in files that the upgrade changes: node.json');
    expect(error.hint).toContain('factory upgrade');
  });

  it('shows at most 5 paths', async () => {
    const entries = Array.from({ length: 8 }, (_, index) => `M  file${index}.md`);
    expect((await refusedWith(entries)).message).toBe(
      '.factory has staged changes: file0.md, file1.md, file2.md, file3.md, file4.md and 3 more',
    );
  });

  it('does not take a change that the upgrade does not touch, and commits only its own files', async () => {
    const { deps, gitSince } = await makeNode({ run: statusIs(' M board.md', '?? notes/idea.md') });
    const output = success(await upgrade(deps, newer));
    expect(output.json).toMatchObject({ committed: true });
    expect(gitWrites(gitSince())).toEqual([
      'update-index node.json',
      'update-ref chore: upgrade the state',
    ]);
  });

  it('does not look at the state repo in a dry run', async () => {
    const { deps, gitSince } = await makeNode({ run: statusIs('M  board.md') });
    expect(success(await upgrade(deps, newer, { dryRun: true })).json).toMatchObject({ changed: true, dryRun: true });
    expect(gitSince().some((command) => command.startsWith('status'))).toBe(false);
  });

  it('stops when git cannot give the status', async () => {
    const { deps } = await makeNode({ run: (inner) => (call) => (call.args.includes('status') ? exited(128) : inner(call)) });
    const before = snapshot(deps);
    expect(refusal(await upgrade(deps, newer)).message).toContain(`cannot read the changes of ${HOME}/.factory`);
    expect(snapshot(deps)).toEqual(before);
  });
});

describe('upgrade: template files', () => {
  const path = 'decision-profile/README-format.md';
  const label = `.factory/${path}`;
  const file = `${HOME}/${label}`;
  const base = 'Old rule.\nShared line.\nOld end.\nLast line.\n';
  const incoming = 'New rule.\nShared line.\nNew end.\nLast line.\n';
  const owner = 'Private owner rule.\nShared line.\nOld end.\nLast line.\n';
  const merged = 'Private owner rule.\nShared line.\nNew end.\nLast line.\n';
  const spec: UpgradeSpec = { ...currentSpec, templateFiles: currentSpec.templateFiles.map((item) => item.name !== 'profile-format'
    ? item : { ...item, version: 2, bases: [base], text: incoming }) };
  const road = 'roadmaps/README.md';
  const both = { ...spec, templateFiles: spec.templateFiles.map((item) => ({ ...item, version: 2, bases: [base], text: incoming })) };
  const marker = (blocks = {}) => jsonText({ schema_version: S, created_with: '0.6.0', blocks });
  const fixture = async (saved: string | null, run?: (inner: RunHandler) => RunHandler, savedRoad?: string) => {
    const node = await makeNode({ ...(run === undefined ? {} : { run }),
      stateFiles: { 'node.json': marker({ 'profile-format': 1 }), ...(saved === null ? {} : { [path]: saved }), ...(savedRoad === undefined ? {} : { [road]: savedRoad }) } });
    node.deps.seed(NODE_JSON, marker({ 'profile-format': 1 }));
    if (saved === null) node.deps.files.delete(file);
    else node.deps.seed(file, saved);
    if (savedRoad !== undefined) node.deps.seed(`${HOME}/.factory/${road}`, savedRoad);
    return node;
  };
  const skipped = '+ New rule.';
  const remedy = 'Run "factory upgrade --overwrite profile-format" to take the package text.';
  const conflict = `${skipped}\n${label} has a conflict. Your edits stay. The package lines above were skipped.`;
  const backupNote = `The backup is in ${relative(HOME, BACKUP)}/${label}.`;
  const command = 'git -C /w/node/.factory --work-tree=.';
  it('shows the skipped lines of both template files', async () => {
    const { deps } = await fixture(owner, undefined, owner);
    expect(success(await upgrade(deps, both)).warnings).toEqual([expect.stringContaining(conflict), expect.stringContaining(conflict.replace(label, `.factory/${road}`))]);
  });

  it.each([
    ['replace', base, incoming], ['merge', `${base}Owner note.`, `${incoming}Owner note.`], ['replace', null, incoming],
  ] as const)('records the %s of a template and saves both paths once', async (action, original, expected) => {
    const { deps, gitSince } = await fixture(original);
    if (original === null) {
      const absent = success(await upgrade(deps, spec));
      expect(absent.warnings).toEqual([]);
      expect(absent.lines.filter((line) => line.text.includes(label))).toEqual([{ level: 'text', text: `${label} is absent.` }]);
    }
    const run = success(await upgrade(deps, spec, { overwrite: original === null ? ['profile-format'] : [] }));
    expect(run.json).toMatchObject({ committed: true, replaces: [{ path: label, action }] });
    if (action === 'replace') expect(run.json).not.toHaveProperty('warnings');
    if (action === 'merge') expect(text(deps, `${BACKUP}/${label}`)).toBe(original);
    expect(text(deps, file)).toBe(expected);
    expect(JSON.parse(text(deps, NODE_JSON))).toMatchObject({ blocks: { 'profile-format': 2 } });
    expect(gitWrites(gitSince())).toEqual([`update-index ${path} node.json`, 'update-ref chore: upgrade the state']);
  });

  it('shows only skipped package text and lets overwrite take it after a conflict', async () => {
    const { deps } = await fixture(owner);
    for (const dryRun of [true, false]) {
      const result = success(await upgrade(deps, spec, { dryRun }));
      const warning = `${conflict} ${dryRun ? '' : `${backupNote} `}${remedy}`;
      expect(result.warnings).toEqual([warning]);
      expect([...lineTexts(result), ...result.warnings].filter((line) => line.includes(label))).toEqual([warning]);
      expect(result.json).toMatchObject({ warnings: [warning], replaces: [{ path: label, action: 'conflict', skipped: [skipped] }] });
      expect(JSON.stringify(result)).not.toContain('Private owner rule.');
    }
    expect(text(deps, `${BACKUP}/${label}`)).toBe(owner);
    expect(text(deps, file)).toBe(merged);
    expect(JSON.parse(text(deps, NODE_JSON))).toMatchObject({ blocks: { 'profile-format': 2 } });
    expect(success(await upgrade(deps, spec)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    await deps.fs.remove(BACKUP);
    success(await upgrade(deps, spec, { overwrite: ['profile-format'] }));
    expect(text(deps, file)).toBe(incoming);
    expect(text(deps, `${BACKUP}/${label}`)).toBe(merged);
  });

  it('gives one warning with no owner text when the merge exceeds the edit limit', async () => {
    const { deps } = await fixture(`${owner}${'Private owner rule.\n'.repeat(mergeLimits.maxEdits + 1)}`);
    const result = success(await upgrade(deps, spec));
    const warning = `${label} exceeds the merge edit limit. ${remedy}`;
    expect(result.warnings).toEqual([warning]);
    expect(lineTexts(result)).not.toContain(warning);
    expect(result.json).toMatchObject({ changed: false, replaces: [], warnings: [warning] });
    expect(JSON.stringify(result)).not.toContain('Private owner rule.');
  });

  it.each([
    ...['guard on', 'guard off', 'ignored', 'record only', 'late edit', 'blob fault', 'index fault'].map((fault) => [fault, [], ''] as const),
    ['absent', ['profile-format'], ' --overwrite profile-format'], ['late creation', ['profile-format'], ''],
    ['guard on overwrite', ['roadmaps-readme', 'profile-format'], ' --overwrite roadmaps-readme --overwrite profile-format'],
    ['named overwrite', ['profile-format'], ' --overwrite profile-format'], ['second file edit', [], ''], ['second file late edit', [], ''],
  ] as const)(
    'stops before any state write for %s', async (fault, overwrite, retryFlags) => {
      let target: FakeDeps | undefined;
      const absent = fault === 'absent' || fault === 'late creation';
      const dirty = fault.startsWith('guard ');
      const checked = fault.startsWith('second file') ? road : path;
      const label = `.factory/${checked}`;
      const file = `${HOME}/${label}`;
      const late = fault.endsWith('late edit') || fault === 'late creation';
      const { deps, gitSince } = await fixture(fault === 'ignored' || fault === 'late creation' ? null : base, (inner) => (call) => {
        if (fault === 'blob fault' && call.args.includes('hash-object') && call.input === base) return exited(0, '');
        if (fault === 'index fault' && call.args.includes('--stage')) return exited(0, 'invalid\0');
        if (!call.args.includes('status')) return inner(call);
        if (late) target?.seed(file, owner);
        return dirty ? exited(0, ` M ${path}\0`) : inner(call);
      }, checked === road ? base : undefined);
      target = deps;
      if (fault === 'guard off' || fault === 'named overwrite' || checked === road || late) {
        deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: {"git-safety": "off"}\n`);
        deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.gitSafety], deps.now()));
      }
      if (absent) deps.files.delete(file);
      if (dirty || fault === 'ignored' || fault === 'record only' || fault === 'index fault' || fault === 'named overwrite' || fault === 'second file edit') deps.seed(file, owner);
      deps.seed(`${NODE_GUARD_FOLDER}/${stateGuard.hookFiles[0]}`, 'Old hook.\n');
      const before = snapshot(deps);
      const input = fault === 'record only' ? { ...spec, templateFiles: spec.templateFiles.map((item) => item.name === 'profile-format'
        ? { ...item, text: 'New rule.\nShared line.\nOld end.\nLast line.\n' } : item) } : spec;
      const error = refusal(await upgrade(deps, checked === road ? both : input, { overwrite: [...overwrite] }));
      if (late) {
        expect(error.message).toBe(`${label} changed during the run`);
        expect(error.hint).toBe('In .factory, use "git status", "git diff" and "git diff --cached" to check the files. Run "factory upgrade" again.');
      } else if (fault === 'index fault') {
        expect(error.message).toBe(`${label}: git printed an unexpected state index entry`);
        expect(error.hint).toBeUndefined();
      } else if (fault === 'blob fault') {
        expect(error.message).toBe(`${label}: cannot get the id of the state text: git printed an invalid object id`);
        expect(error.hint).toBeUndefined();
      } else {
        expect(error.message).toBe(fault.startsWith('guard on') ? `.factory has changes in files that the upgrade changes: ${path}` : `${label} has uncommitted changes`);
        expect(error.hint).toBe(`Run "${absent ? '' : `${command} add -f -- ${checked} && `}${command} commit -m 'Keep my edit' -- ${checked}". Then run "factory upgrade${retryFlags}" again.`);
      }
      if (late) before.set(file, owner);
      expect(snapshot(deps)).toEqual(before);
      expect(deps.dirs.has(BACKUP)).toBe(false);
      expect(gitWrites(gitSince())).toEqual([]);
      expect(settingWrites(gitSince())).toEqual([]);
    },
  );

  it.each(['hook write', 'lost lock', 'part undo', 'full undo'] as const)(
    'reports the conflict only if the changes stay after %s', async (fault) => {
      const lock = join(layoutOf(HOME).locksDir, stateLock.name + stateLock.lock.suffix);
      let target: FakeDeps | undefined;
      const { deps } = await fixture(owner, (inner) => (call) => {
        if (call.args.includes('update-ref')) {
          if (fault === 'lost lock') target?.seed(lock, 'Other command\n');
          if (fault.endsWith('undo')) return exited(1);
        }
        return inner(call);
      });
      target = deps;
      const settings = `${HOME}/coordinator/.claude/settings.local.json`;
      if (fault === 'hook write') deps.seed(settings, jsonText(ownSettingsEntries));
      const broken = fault === 'hook write' ? { ...deps, fs: { ...deps.fs,
        rename: async (from: string, to: string) => to === settings ? failure('disk full') : deps.fs.rename(from, to),
      } } : withFailingWrites(deps, (path, attempt) => fault === 'part undo' && path === file && attempt === 2);
      const error = refusal(await upgrade(broken, spec));
      expect(error.message).toContain(fault === 'hook write' ? 'disk full' : fault === 'lost lock' ? 'The state commit is saved.' : 'cannot advance the state commit');
      expect(text(deps, file)).toBe(fault === 'full undo' ? owner : merged);
      const notice = `${conflict} ${backupNote} ${remedy}`;
      if (fault === 'full undo') expect(error.message).not.toContain(skipped);
      else expect(error.message).toContain(notice);
      expect(text(deps, `${BACKUP}/${label}`)).toBe(owner);
    },
  );

  it.each([false, true])('leaves both files and their records alone when there is no new text (edited: %s)', async (edited) => {
    const road = `${HOME}/.factory/roadmaps/README.md`;
    const roadmapsRecord = edited ? { 'roadmaps-readme': 2 } : {};
    const nodeJson = marker(roadmapsRecord);
    const { deps, gitSince } = await makeNode({ stateFiles: { 'node.json': nodeJson },
      run: (inner) => (call) => edited && call.args.includes('status') ? exited(0, ` M ${path}\0 M roadmaps/README.md\0`) : inner(call) });
    deps.seed(NODE_JSON, nodeJson);
    if (edited) for (const item of [file, road]) deps.seed(item, owner);
    const before = snapshot(deps);
    const update = edited ? blocksSpec(withBlock('coordinator', 'New coordinator text.')) : currentSpec;
    expect(success(await upgrade(deps, update)).json).toMatchObject({ changed: edited, replaces: [] });
    for (const item of [file, road]) expect(text(deps, item)).toBe(before.get(item));
    expect(Object.keys(JSON.parse(text(deps, NODE_JSON)).blocks)).not.toContain('profile-format');
    expect(JSON.parse(text(deps, NODE_JSON)).blocks['roadmaps-readme']).toBe(edited ? 2 : undefined);
    expect(gitWrites(gitSince())).toEqual(edited ? ['update-index node.json', 'update-ref chore: upgrade the state'] : []);
  });
});

/** A config of schema 1 that the owner edited: notes on top, inline and between the keys, and an own key order. */
const OWNER_CONFIG = `# My factory config.
schema: 1

# The note on the node.
node:
  id: demo    # The inline note on the id.
  role: coordinator    # The inline note on the role.

# The note on the limits.
limits:
  memory_free_min_pct: 20
  disk_free_min_gb: 20
  load_max: cpu_count
  context_prepare_pct: 30
  context_max_pct: 40

# The note on the lanes.
lanes: {}

owner:
  display: "Test Owner"
  # The note on the prefix.
  prefix: "[From {owner}, typed by {node} at the owner's explicit instruction, {date}]"

session:
  permission_mode: auto
  effort: high
  model: default
  proxy: none

proxies: []

# The note on the projects.
projects: []

# The note on the children.
children: []
`;

describe('upgrade: a node of schema 1', () => {
  const OLD = schema1Paths(HOME);
  const ROLES = `${HOME}/.factory/roles`;
  const ORDERS_KEEP = `${HOME}/.factory/orders/.gitkeep`;
  const BACKUPS_DIR = `${HOME}/.factory/backups/`;
  const migrationWarning = 'factory.yaml: The value rewrite does not keep comments or key order.';
  const savedMigrationWarning = `${migrationWarning} The backup is in .factory/backups/2030-01-02T03-04-05-678Z.`;
  /** A root of schema 1 has no setup folder, so it holds the core blocks only. */
  const coreBlocks = layer1Blocks.filter((template) => !setupBlockNames.includes(template.name));
  const workerBody = layer1Blocks.find((template) => template.name === 'worker')?.body ?? '';
  const workerLine = workerBody.split('\n').find((line) => line.length > 20 && !line.startsWith('#')) ?? '';

  const makeOldNode = (
    options: {
      run?: (inner: RunHandler) => RunHandler;
      doc?: Record<string, any>;
      git?: GitFixture;
      env?: Record<string, string | undefined>;
      seed?: (deps: FakeDeps) => void;
    } = {},
  ): Node => {
    let run: RunHandler = () => exited(1);
    const deps = createFakeDeps({
      cwd: '/w',
      env: { PATH: '/bin', ...(options.env ?? INDEX_ENV) },
      run: (call) => run(call),
    });
    seedSchema1Node(deps, HOME, options.doc);
    options.seed?.(deps);
    const state = layoutOf(HOME).stateDir;
    const files = Object.fromEntries([...deps.files].filter(([path]) => path.startsWith(`${state}/`) && !path.startsWith(`${state}/.git/`))
      .map(([path, contents]) => [relative(state, path), contents]));
    const { handler } = gitHandler({ saves: { [state]: { files } }, ...options.git });
    run = options.run?.(handler) ?? handler;
    const first = deps.calls.length;
    return { deps, gitSince: () => deps.calls.slice(first).map((call) => gitLine(call)) };
  };

  /**
   * The files of the node, without the backups and without the git folder of the state repo. The delete guard lives in the git
   * folder, and a run that stops after the guard write leaves it in place: a second run finds it current. A refusal before the first
   * change compares the git folder apart, with `gitFolderOf`.
   */
  const live = (deps: FakeDeps): Map<string, string> =>
    new Map([...deps.files].filter(([path]) => !path.startsWith(BACKUPS_DIR) && !path.startsWith(`${HOME}/.factory/.git/`)));

  /** The files of the git folder of the state repo, which `live` leaves out. The guard folder is among them. */
  const gitFolderOf = (deps: FakeDeps): Map<string, string> =>
    new Map([...deps.files].filter(([path]) => path.startsWith(`${HOME}/.factory/.git/`)));
  it.each(['briefs', 'orders'])('refuses a filter on a moved file at %s before status', async (folder) => {
    const path = `${folder}/.gitkeep`;
    const { deps, gitSince } = makeOldNode({ run: (inner) => (call) => {
      const response = inner(call);
      if (!response.ok || !call.args.includes('check-attr')) return response;
      return exited(0, response.value.stdout.replace(`${path}\0filter\0unspecified`, `${path}\0filter\0driver`));
    } });
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(`${path} (filter: "driver")`);
    expect(gitSince().some((line) => line.startsWith('status'))).toBe(false);
    expect(snapshot(deps)).toEqual(before);
    expect(deps.dirs.has(BACKUP)).toBe(false);
  });

  it('bounds the locked Git steps of a schema 1 upgrade with a refused branch step', async () => {
    const { deps } = makeOldNode({ run: (inner) => (call) => call.args.includes('update-ref') ? exited(1) : inner(call) });
    const lock = join(layoutOf(HOME).locksDir, stateLock.name + stateLock.lock.suffix);
    const { run, steps } = traceGitLimits(deps.run, () => deps.files.has(lock));
    const error = refusal(await upgrade({ ...deps, run }));
    expect(error.message).toContain('cannot advance the state commit');
    expect(steps).toHaveLength(52);
    expect(steps.filter((ms) => ms === 15_000)).toHaveLength(11);
    expect(steps.every((ms) => ms === 3_000 || ms === 15_000)).toBe(true);
    expect(steps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(297_000);
  });

  it('has a worker line to edit', () => {
    expect(workerLine).not.toBe('');
  });

  it('shows the moves and the renamed block in a dry run, and changes no file', async () => {
    const { deps } = makeOldNode();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toEqual(
      expect.arrayContaining([
        `factory.yaml: schema 1 to ${C} (1 step)`,
        `.factory/node.json: schema_version 1 to ${S} (1 step)`,
        'move CLAUDE.md to coordinator/CLAUDE.md',
        'move .factory/protocol.md to .factory/roles/worker.md',
        'move .factory/briefs to .factory/orders',
        'replace .factory/roadmaps/README.md with the new text',
        `block protocol: becomes block worker, version ${versionOf('worker')}`,
        `block coordinator: version 1 to ${versionOf('coordinator')}`,
        `block safety: version 1 to ${versionOf('safety')}`,
        'Dry run: no file was changed.',
      ]),
    );
    expect(output.json).toMatchObject({
      changed: true,
      dryRun: true,
      moves: [
        { from: 'CLAUDE.md', to: 'coordinator/CLAUDE.md' },
        { from: '.factory/protocol.md', to: '.factory/roles/worker.md' },
        { from: '.factory/briefs', to: '.factory/orders' },
      ],
    });
    expect(snapshot(deps)).toEqual(before);
  });

  it.each([false, true])('warns for a shared value rewrite but not a new local file (dry run: %s)', async (dryRun) => {
    const { deps } = makeOldNode();
    deps.seed(CONFIG, OWNER_CONFIG);
    const output = success(await upgrade(deps, currentSpec, { dryRun }));
    expect(output.warnings.filter((line) => line.includes('key order'))).toEqual([
      dryRun ? migrationWarning : savedMigrationWarning,
    ]);
    expect(deps.files.has(`${BACKUP}/factory.yaml`)).toBe(!dryRun);
    expect(deps.files.has(`${BACKUP}/factory.local.yaml`)).toBe(false);
  });

  it('moves the files, migrates the config and the state, renames the block, and commits once', async () => {
    const { deps, gitSince } = makeOldNode();
    const output = success(await upgrade(deps));

    expect(deps.files.has(OLD.protocol)).toBe(false);
    expect(deps.files.has(OLD.briefsKeep)).toBe(false);
    expect(deps.files.has(ORDERS_KEEP)).toBe(true);
    const worker = text(deps, WORKER);
    expect(worker).toContain(`<!-- factory:begin worker v${versionOf('worker')} sha256=`);
    expect(worker).not.toContain('factory:begin protocol');
    expect((await inspectBlocks(deps, HOME, coreBlocks)).map((status) => status.kind)).toEqual(Array(6).fill('intact'));

    expect(parseConfigTexts(text(deps, CONFIG), text(deps, LOCAL)).ok).toBe(true);
    const shared = parseYamlText(text(deps, CONFIG));
    expect(shared.ok && shared.value).toMatchObject({
      schema: C,
      node: { id: 'demo', layer: 1 },
      tracker: { kind: 'local' },
      recipe: { id: 'software', variant: 'plain' },
    });
    const local = parseYamlText(text(deps, LOCAL));
    expect(local.ok && local.value).toMatchObject({
      schema: 1,
      owner: { display: 'Test Owner' },
      session: { proxy: 'none' },
      approval: {},
      parent: null,
      children: [],
    });
    expect(deps.modes.get(LOCAL)).toBe(0o600);
    expect(text(deps, `${BACKUP}/factory.yaml`)).toContain('schema: 1');
    expect(deps.files.has(`${BACKUP}/factory.local.yaml`)).toBe(false);
    const state = parseJsonText(text(deps, NODE_JSON));
    expect(state.ok && state.value).toEqual({
      schema_version: S,
      created_with: '0.1.0',
      blocks: {
        coordinator: versionOf('coordinator'),
        safety: versionOf('safety'),
        'work-rules': versionOf('work-rules'),
        context: versionOf('context'),
        worker: versionOf('worker'),
        'worker-context': versionOf('worker-context'),
        'roadmaps-readme': 2,
      },
    });

    expect(text(deps, `${HOME}/.factory/.gitignore`)).toBe('state/\nlocks/\nbackups/\nworkers/\ninbox/\noutbox/\nreviews/\nmerge/\n');
    expect(output.lines.at(-1)?.text).toBe('Changed 11 files. The backup is in .factory/backups/2030-01-02T03-04-05-678Z.');
    expect(output.json).toMatchObject({ committed: true, config: { from: 1, to: C }, state: { from: 1, to: S }, stateGitignore: 'add' });
    expect(gitWrites(gitSince())).toEqual([
      'init -q -b main',
      'add -- .gitignore factory.yaml',
      '-c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m chore: initialize the config repo',
      'update-index protocol.md briefs/.gitkeep roles/worker.md orders/.gitkeep .gitignore roadmaps/README.md node.json',
      'update-ref chore: upgrade the state',
    ]);
    expect(text(deps, `${BACKUP}/.factory/protocol.md`)).toContain('factory:begin protocol');
    expect(deps.files.has(`${BACKUP}/.factory/briefs/.gitkeep`)).toBe(true);
  });

  it('keeps a board file that exists, with the old key merge, byte for byte, and adds it to no commit', async () => {
    const { deps, gitSince } = makeOldNode();
    const board = '{\n  "merge": [{ "id": "B-1", "title": "Ship the first release" }],\n  "items": [{ "id": "B-2", "state": "open" }]\n}\n';
    deps.seed(OLD.board, board);
    const output = success(await upgrade(deps));
    expect(output.json).toMatchObject({ changed: true, state: { from: 1, to: S } });
    expect(deps.files.get(OLD.board)).toBe(board);
    expect(gitSince().some((command) => command.includes('board.json'))).toBe(false);
  });

  describe('the root repo and the root .gitignore', () => {
    /** The paths of the factory folder that are under the setup folder, files and folders. */
    const underSetup = (deps: FakeDeps): string[] =>
      [...deps.files.keys(), ...deps.dirs].filter((path) => path === `${HOME}/setup` || path.startsWith(`${HOME}/setup/`));

    it('writes the share list, makes the root repo, and commits only the shared files that exist', async () => {
      const { deps, gitSince } = makeOldNode();
      const output = success(await upgrade(deps));
      expect(text(deps, GITIGNORE)).toBe(SHARE_LIST_PART);
      expect(output.json).toMatchObject({ gitignore: 'create', rootRepo: true });
      expect(output.warnings).toEqual([
        'factory.yaml: The value rewrite does not keep comments or key order. The backup is in .factory/backups/2030-01-02T03-04-05-678Z.',
      ]);
      expect(output.lines.map((line) => line.text)).toContain(
        'Made the factory folder a git repo. Its first commit holds .gitignore, factory.yaml.',
      );
      const commands = gitWrites(gitSince());
      expect(commands.slice(0, 3)).toEqual([
        'init -q -b main',
        'add -- .gitignore factory.yaml',
        '-c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m chore: initialize the config repo',
      ]);
    });

    it('writes no setup file and makes no setup folder: a node of schema 1 has no setup text to accept', async () => {
      const { deps } = makeOldNode();
      success(await upgrade(deps));
      expect(underSetup(deps)).toEqual([]);
    });

    it('registers the root, and a second run finds nothing to upgrade once the repo is there', async () => {
      const { deps } = makeOldNode();
      success(await upgrade(deps));
      expect(text(deps, INDEX)).toContain(`"home": "${HOME}"`);
      expect(deps.dirs.has(ROOT_GIT)).toBe(true);
      expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    });

    it('keeps the lines of the person in the .gitignore of the old node, below the share list', async () => {
      const { deps } = makeOldNode();
      const mine = 'dist/\n*.log\n';
      deps.seed(GITIGNORE, mine);
      const output = success(await upgrade(deps));
      expect(text(deps, GITIGNORE)).toBe(`${SHARE_LIST_PART}\n${mine}`);
      expect(output.json).toMatchObject({ gitignore: 'add', rootRepo: true });
    });

    it('makes no repo for an old node that has a git entry already, and still writes the share list', async () => {
      const { deps, gitSince } = makeOldNode();
      deps.seedDir(ROOT_GIT);
      success(await upgrade(deps));
      expect(text(deps, GITIGNORE)).toBe(SHARE_LIST_PART);
      expect(gitSince().some((command) => command.startsWith('init'))).toBe(false);
      // The root repo is not made, so no command adds the root .gitignore. The state repo commit holds its own .gitignore.
      expect(gitWrites(gitSince()).some((command) => command.startsWith('add -- '))).toBe(false);
    });

    it('names both in a dry run, and writes nothing', async () => {
      const { deps, gitSince } = makeOldNode();
      const before = snapshot(deps);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(lineTexts(output)).toEqual(
        expect.arrayContaining([
          '.gitignore: new file, with the share list',
          'make the factory folder a git repo, with a first commit of the shared files',
        ]),
      );
      expect(output.json).toMatchObject({ gitignore: 'create', rootRepo: true });
      expect(snapshot(deps)).toEqual(before);
      expect(gitWrites(gitSince())).toEqual([]);
    });

    it('stops before any change for a .gitignore with a marker line that has no pair', async () => {
      const { deps } = makeOldNode();
      deps.seed(GITIGNORE, `${SHARE_LIST_END}\n`);
      const before = live(deps);
      for (const dryRun of [false, true]) {
        expect(refusal(await upgrade(deps, currentSpec, { dryRun })).message).toContain('marker line');
      }
      expect(live(deps)).toEqual(before);
    });

    it('puts every file back, and removes the repo it made, when the first commit fails', async () => {
      const node = makeOldNode({ run: (inner) => (call) => (call.args.includes('commit') ? exited(1) : inner(call)) });
      const before = live(node.deps);
      const error = refusal(await upgrade(node.deps));
      expect(error.message).toContain('cannot commit the config files');
      expect(live(node.deps)).toEqual(before);
      expect(node.deps.dirs.has(ROOT_GIT)).toBe(false);
      expect(gitWrites(node.gitSince())).toEqual([
        'init -q -b main',
        'add -- .gitignore factory.yaml',
        '-c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m chore: initialize the config repo',
      ]);
    });
  });

  describe('the move of CLAUDE.md into the coordinator folder', () => {
    it('moves the file of the old place with its text, makes the folder, and keeps a copy in the backup', async () => {
      const { deps } = makeOldNode();
      const old = text(deps, OLD.claude);
      expect(old).toContain('factory:begin coordinator');
      success(await upgrade(deps));
      expect(deps.files.has(OLD.claude)).toBe(false);
      expect(deps.dirs.has(`${HOME}/coordinator`)).toBe(true);
      const moved = text(deps, CLAUDE);
      expect(moved).toContain('factory:begin coordinator');
      expect(moved).toContain(COORDINATOR_LINE);
      expect(text(deps, `${BACKUP}/CLAUDE.md`)).toBe(old);
    });

    it('keeps the lines of the owner in the moved file', async () => {
      const { deps } = makeOldNode();
      deps.files.set(OLD.claude, `My own rules.\n\n${text(deps, OLD.claude)}\nMore of my rules.\n`);
      success(await upgrade(deps));
      expect(text(deps, CLAUDE).startsWith('My own rules.\n')).toBe(true);
      // The block that the old file lacked is added at the end, because the file has no setup block.
      expect(text(deps, CLAUDE)).toContain('\nMore of my rules.\n\n<!-- factory:begin work-rules');
      expect(text(deps, CLAUDE).endsWith('<!-- factory:end context -->\n')).toBe(true);
    });

    it('leaves a CLAUDE.md at the old place that holds no managed block, and does not stop for it', async () => {
      const { deps } = makeOldNode();
      const withoutBlocks = 'Only my own rules.\n';
      deps.files.set(OLD.claude, withoutBlocks);
      const output = success(await upgrade(deps));
      expect((output.json['moves'] as { from: string }[]).map((move) => move.from)).not.toContain('CLAUDE.md');
      expect(text(deps, OLD.claude)).toBe(withoutBlocks);
    });

    it('refuses before any change when the target exists, and names both files', async () => {
      const { deps } = makeOldNode();
      deps.seed(CLAUDE, 'mine');
      const before = snapshot(deps);
      const error = refusal(await upgrade(deps));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe('cannot move CLAUDE.md to coordinator/CLAUDE.md: the target exists');
      expect(error.hint).toContain('Move or remove one of the two files');
      expect(snapshot(deps)).toEqual(before);
      expect(refusal(await upgrade(deps, currentSpec, { dryRun: true })).message).toContain('the target exists');
    });

    it('keeps a new owner file at the old place when a later write fails', async () => {
      const { deps } = makeOldNode();
      const old = text(deps, OLD.claude);
      const failing = withFailingWrites(deps, (path) => {
        if (path !== CONFIG) return false;
        expect(deps.files.has(OLD.claude)).toBe(false);
        deps.seed(OLD.claude, 'Later owner file.');
        return true;
      });
      const error = refusal(await upgrade(failing));
      expect(error.message).toContain('CLAUDE.md changed during the run');
      expect(error.hint).toContain('Do not commit yet.');
      expect(text(deps, OLD.claude)).toBe('Later owner file.');
      expect(text(deps, CLAUDE)).toBe(old);
    });

    it('puts the file back at the old place when a later write fails', async () => {
      const { deps } = makeOldNode();
      const before = live(deps);
      const failing = withFailingWrites(deps, (path, attempt) => path === CONFIG && attempt === 1);
      const error = refusal(await upgrade(failing));
      expect(error.message).toContain('The files covered by the undo are as they were.');
      expect(live(deps)).toEqual(before);
      expect(deps.dirs.has(`${HOME}/coordinator`)).toBe(false);
    });
  });

  it.each(['replace', 'keep', 'overwrite'] as const)('plans both released files in the schema upgrade: %s', async (action) => {
    const profile = 'decision-profile/README-format.md';
    const originalProfile = await readFile(new URL(`../fixtures/node-0.1.0/.factory/${profile}`, import.meta.url), 'utf8');
    const editedRoad = `${OLD_ROADMAPS_README}\nOur track rules.\n`;
    const { deps, gitSince } = makeOldNode({ seed: (node) => {
      node.seed(`${OLD.state}/${profile}`, originalProfile);
      if (action !== 'replace') node.seed(OLD.roadmaps, editedRoad);
    } });
    const later: UpgradeSpec = { ...currentSpec, templateFiles: currentSpec.templateFiles.map((file) =>
      ({ ...file, version: 2, bases: [file.name === 'roadmaps-readme' ? ROADMAPS_README_V1 : file.text],
        text: `New ${file.name} rules.\n` })) };
    const result = success(await upgrade(deps, later, { overwrite: action === 'overwrite' ? ['roadmaps-readme'] : [] }));
    expect(result.json).toMatchObject({ committed: true, replaces: [
      { path: `.factory/${profile}`, action: 'replace' },
      { path: '.factory/roadmaps/README.md', action: action === 'keep' ? 'keep' : 'replace' },
    ] });
    expect(text(deps, `${OLD.state}/${profile}`)).toBe('New profile-format rules.\n');
    expect(text(deps, OLD.roadmaps)).toBe(action === 'keep' ? editedRoad : 'New roadmaps-readme rules.\n');
    const records = JSON.parse(text(deps, NODE_JSON)).blocks;
    expect(records['profile-format']).toBe(2);
    expect(records['roadmaps-readme']).toBe(action === 'keep' ? undefined : 2);
    expect(result.warnings.some((line) => line.includes('It can hold old names: run "factory help words"'))).toBe(action === 'keep');
    expect(gitWrites(gitSince()).filter((line) => line.startsWith('update-ref'))).toEqual(['update-ref chore: upgrade the state']);
    if (action === 'keep') {
      const before = { ...later, templateFiles: later.templateFiles.map((file) => file.name === 'roadmaps-readme'
        ? { ...file, version: 1, bases: [], text: ROADMAPS_README_V1 } : file) };
      expect(success(await upgrade(deps, before)).json).toMatchObject({ changed: false, replaces: [] });
      await deps.fs.remove(BACKUP);
      expect(success(await upgrade(deps, later)).json).toMatchObject({ committed: true });
      expect(JSON.parse(text(deps, NODE_JSON)).blocks['roadmaps-readme']).toBe(2);
      expect(text(deps, OLD.roadmaps)).toContain('Our track rules.');
    }
  });

  describe('the roadmap README', () => {
    const owned = `${OLD_ROADMAPS_README}\n## Our own track rules\n`;

    it('is the text of version 0.1.0 in the fixture, with old words that the new text does not have', () => {
      expect(oldWordsIn(OLD_ROADMAPS_README).length).toBeGreaterThan(0);
      expect(oldWordsIn(fileTemplates.roadmapsReadme)).toEqual([]);
    });

    it('is replaced with the new text when it is still the text of version 0.1.0, and the commit holds it', async () => {
      const { deps, gitSince } = makeOldNode();
      const output = success(await upgrade(deps));
      expect(text(deps, OLD.roadmaps)).toBe(fileTemplates.roadmapsReadme);
      expect(oldWordsIn(text(deps, OLD.roadmaps))).toEqual([]);
      expect(output.json).toMatchObject({ replaces: [{ path: '.factory/roadmaps/README.md', action: 'replace' }] });
      expect(output.warnings).toEqual([savedMigrationWarning]);
      expect(gitWrites(gitSince()).find((command) => command.startsWith('update-index '))).toContain('roadmaps/README.md');
      expect(text(deps, `${BACKUP}/.factory/roadmaps/README.md`)).toBe(OLD_ROADMAPS_README);
    });

    it('keeps an edit of the roadmap README made after the backup', async () => {
      const { deps, gitSince } = makeOldNode();
      const late = `${text(deps, OLD.roadmaps)}\nLater owner note.\n`;
      const error = refusal(await upgrade(editAfterBackup(deps, OLD.roadmaps, late)));
      expect(error.message).toContain('.factory/roadmaps/README.md (your edit stays)');
      expect(error.hint).toMatch(/run "factory upgrade" again\./i);
      expect(text(deps, OLD.roadmaps)).toBe(late);
      expect(gitWrites(gitSince())).toEqual([]);
    });

    it('keeps an edited roadmap template and names the help for the words', async () => {
      const { deps, gitSince } = makeOldNode();
      deps.files.set(OLD.roadmaps, owned);
      const output = success(await upgrade(deps));
      expect(text(deps, OLD.roadmaps)).toBe(owned);
      expect(output.json).toMatchObject({ replaces: [{ path: '.factory/roadmaps/README.md', action: 'keep' }],
        warnings: ['.factory/roadmaps/README.md was edited, so factory keeps it. It can hold old names: run "factory help words" for the current names.'] });
      const note = output.lines.find((line) => line.text.includes('roadmaps/README.md was edited'));
      expect(note?.level).toBe('warn');
      expect(note?.text).toContain('factory help words');
      expect(output.warnings).toEqual([note?.text, savedMigrationWarning]);
      expect(output.lines.at(-1)?.text).toBe('Changed 10 files. The backup is in .factory/backups/2030-01-02T03-04-05-678Z.');
      expect(gitWrites(gitSince()).find((command) => command.startsWith('update-index '))).toBe(
        'update-index protocol.md briefs/.gitkeep roles/worker.md orders/.gitkeep .gitignore node.json',
      );
    });

    it.each([
      ['one other character', `!${OLD_ROADMAPS_README.slice(1)}`, 'keep'],
      ['only the last LF', OLD_ROADMAPS_README.slice(0, -1), 'replace'],
    ])('plans the roadmap README that differs by %s', async (_name, original, action) => {
      const { deps } = makeOldNode({ seed: (node) => node.seed(OLD.roadmaps, original) });
      const output = success(await upgrade(deps));
      expect(output.json).toMatchObject({ replaces: [{ path: '.factory/roadmaps/README.md', action }] });
      if (action === 'keep') expect(text(deps, OLD.roadmaps)).toBe(original);
      else expect(oldWordsIn(text(deps, OLD.roadmaps))).toEqual([]);
    });

    it('shows the note for an edited file in a dry run, and changes no file', async () => {
      const { deps } = makeOldNode();
      deps.files.set(OLD.roadmaps, owned);
      const before = snapshot(deps);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(output.lines.some((line) => line.level === 'warn' && line.text.includes('roadmaps/README.md was edited'))).toBe(true);
      expect(output.lines.some((line) => line.text.startsWith('replace '))).toBe(false);
      expect(snapshot(deps)).toEqual(before);
    });

    it('is skipped when the file is missing', async () => {
      const { deps } = makeOldNode();
      deps.files.delete(OLD.roadmaps);
      const output = success(await upgrade(deps));
      expect(deps.files.has(OLD.roadmaps)).toBe(false);
      expect(output.json).toMatchObject({ replaces: [] });
      expect(output.warnings).toEqual([savedMigrationWarning]);
    });

    it('refuses before any change when git reports a change in the file that the upgrade replaces', async () => {
      const { deps, gitSince } = makeOldNode({
        run: (inner) => (call) => (call.args.includes('status') ? exited(0, ' M roadmaps/README.md\0') : inner(call)),
      });
      const before = live(deps);
      const gitBefore = gitFolderOf(deps);
      const error = refusal(await upgrade(deps));
      expect(error.message).toBe('.factory has changes in files that the upgrade changes: roadmaps/README.md');
      expect(live(deps)).toEqual(before);
      expect(gitFolderOf(deps)).toEqual(gitBefore);
      expect(gitWrites(gitSince())).toEqual([]);
      expect(settingWrites(gitSince())).toEqual([]);
    });

    it('does not stop for a change in the file when the owner edited it, because the upgrade leaves it', async () => {
      const { deps } = makeOldNode({
        run: (inner) => (call) => (call.args.includes('status') ? exited(0, ' M roadmaps/README.md\0') : inner(call)),
      });
      deps.files.set(OLD.roadmaps, owned);
      success(await upgrade(deps));
      expect(text(deps, OLD.roadmaps)).toBe(owned);
    });
  });

  it.each([
    ['a file that moves', ' M protocol.md', 'protocol.md'],
    ['a file below a folder that moves', '?? briefs/today.md', 'briefs/today.md'],
  ])('refuses before any change for a change in %s', async (_name, entry, path) => {
    const { deps, gitSince } = makeOldNode({
      run: (inner) => (call) => (call.args.includes('status') ? exited(0, `${entry}\0 M board.md\0`) : inner(call)),
    });
    const before = live(deps);
    const gitBefore = gitFolderOf(deps);
    const error = refusal(await upgrade(deps));
    expect(error.message).toBe(`.factory has changes in files that the upgrade changes: ${path}`);
    expect(live(deps)).toEqual(before);
    expect(gitFolderOf(deps)).toEqual(gitBefore);
    expect(gitWrites(gitSince())).toEqual([]);
    expect(settingWrites(gitSince())).toEqual([]);
  });

  describe('the home index', () => {
    /** The entries of the home index file. */
    const indexed = (deps: FakeDeps): unknown => {
      const index = parseJsonText(text(deps, INDEX));
      return index.ok ? (index.value as { homes: unknown }).homes : undefined;
    };

    it('records the home after a real upgrade, with the id and the projects of the upgraded config', async () => {
      const { deps } = makeOldNode();
      expect(deps.files.has(INDEX)).toBe(false);
      const output = success(await upgrade(deps));
      expect(indexed(deps)).toEqual([{ home: HOME, id: 'demo', projects: [], origin: 'own' }]);
      expect(output.warnings).toEqual([savedMigrationWarning]);
    });

    describe('the origin of the root', () => {
      it('writes own for a FAC-M1 node whose folder held no git repo before the run', async () => {
        const { deps } = makeOldNode();
        success(await upgrade(deps));
        expect(indexed(deps)).toEqual([expect.objectContaining({ home: HOME, origin: 'own' })]);
      });

      it('writes received for a FAC-M1 node whose folder held a git repo before the run', async () => {
        const { deps } = makeOldNode();
        deps.seedDir(`${HOME}/.git`);
        success(await upgrade(deps));
        expect(indexed(deps)).toEqual([expect.objectContaining({ home: HOME, origin: 'received' })]);
      });

      it('writes received for a FAC-M1 node whose git entry is a file, as a linked work tree has it', async () => {
        const { deps } = makeOldNode();
        deps.seed(`${HOME}/.git`, 'gitdir: /elsewhere\n');
        success(await upgrade(deps));
        expect(indexed(deps)).toEqual([expect.objectContaining({ origin: 'received' })]);
      });

      const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));

      it('keeps own for a root that init registered, which has a git repo of its own', async () => {
        const { deps } = await makeNode();
        deps.seedDir(`${HOME}/.git`);
        success(await upgrade(deps, newer));
        expect(indexed(deps)).toEqual([expect.objectContaining({ origin: 'own' })]);
      });

      it('keeps received for a root that is registered as received', async () => {
        const { deps } = await makeNode();
        const index = parseJsonText(text(deps, INDEX));
        const homes = index.ok ? (index.value as { homes: object[] }).homes : [];
        deps.seed(INDEX, JSON.stringify({ schema: 1, homes: homes.map((entry) => ({ ...entry, origin: 'received' })) }));
        success(await upgrade(deps, newer));
        expect(indexed(deps)).toEqual([expect.objectContaining({ origin: 'received' })]);
      });
    });

    it('writes no index in a dry run', async () => {
      const { deps } = makeOldNode();
      success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(deps.files.has(INDEX)).toBe(false);
    });

    it.each(['HEAD moved', 'list write failed', 'config restored', 'local stays', 'root undo refused', 'lock lost after land'] as const)(
      'reports what stays and updates the factory list only when allowed: %s', async (fault) => {
        let deps: FakeDeps | undefined;
        let failed = false;
        let atLoss: ReturnType<typeof filesAndFolders> | undefined;
        const { deps: node, gitSince } = makeOldNode({ run: (inner) => (call) => {
          if (fault === 'root undo refused' && deps !== undefined && call.args[1] === HOME && call.args.includes('commit')) {
            deps.seed(join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`), 'Other command\n');
            atLoss = filesAndFolders(deps);
            return exited(1);
          }
          if (call.args.includes('update-ref')) {
            if (fault === 'lock lost after land') {
              deps?.seed(join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`), 'Other command\n');
              return inner(call);
            }
            failed = true;
            if (fault === 'local stays') deps?.seed(LOCAL, `${text(deps, LOCAL)}# Owner note\n`);
            return exited(1);
          }
          if (failed && (fault === 'HEAD moved' || fault === 'list write failed') && call.args.includes('rev-parse') && call.args.at(-1) === 'HEAD') {
            return exited(0, `${'e'.repeat(40)}\n`);
          }
          return inner(call);
        } });
        deps = node;
        const stores = fault === 'root undo refused' ? seedPriorStores(node) : null;
        const config = text(node, CONFIG);
        const target = withFailingWrites(node, (path) => fault === 'list write failed' && path === INDEX);
        const error = refusal(await upgrade(target));
        expect(exitCodeOf[error.kind]).toBe(1);
        if (fault === 'HEAD moved') {
          expect(indexed(node)).toEqual([expect.objectContaining({ origin: 'own' })]);
          expect(success(await upgrade(node)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
          expect(indexed(node)).toEqual([expect.objectContaining({ origin: 'own' })]);
        } else if (fault !== 'root undo refused') expect(node.files.has(INDEX)).toBe(false);
        if (fault === 'list write failed') expect(error.message).toContain('was not updated');
        if (fault === 'lock lost after land') {
          expect(error.message).toContain('The state commit is saved.');
          expect(error.message.match(/Wait for the other command to finish\./g)).toHaveLength(1);
          expect(error.hint).toBeUndefined();
          expect(error.message).toContain('This run did not change the factory list.');
          expect(error.message).toContain('Use "factory init" to add this folder to the factory list.');
          expect(text(node, CONFIG)).not.toBe(config);
          expect(node.files.has(LOCAL)).toBe(true);
        }
        if (fault === 'root undo refused') {
          expect(error.message).toContain('.git in /w/node stays.');
          expect(error.message).toContain('This run did not change the factory list.');
          expect(node.dirs.has(ROOT_GIT)).toBe(true);
          expect(text(node, CONFIG)).not.toBe(config);
          expect(node.files).toEqual(atLoss?.files);
          expect(node.dirs).toEqual(atLoss?.dirs);
          expect(node.files.get(APPLY_RECORDS)).toBe(stores?.records);
          expect(node.files.get(INDEX)).toBe(stores?.list);
          expect(gitSince().some((command) => command.startsWith('update-ref'))).toBe(false);
        }
        if (fault === 'local stays' || fault === 'config restored') expect(text(node, CONFIG)).toBe(config);
        if (fault === 'local stays') {
          expect(error.message).toContain('factory.local.yaml stays. Keep your edits in it. Move it away to complete the old config pair.');
          expect(error.hint).toContain('Do not commit yet.');
          expect(text(node, LOCAL)).toContain('# Owner note');
          expect(refusal(await upgrade(node)).hint).toMatch(/Move.*factory.local.yaml.*away/);
        }
      },
    );

    it('names init for a folder that is not in the factory list if all new files stay after a lost lock', async () => {
      const lock = join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
      let current: FakeDeps | undefined;
      const { deps } = makeOldNode({ run: (inner) => (call) => {
        if (call.args.includes('update-index') && call.stateRepo?.indexFile === undefined) current?.seed(lock, 'Other command\n');
        return inner(call);
      } });
      current = deps;
      const error = refusal(await upgrade(deps));
      expect(error.message).toContain('Use "factory init" to add this folder to the factory list.');
      expect(error.hint).toBe(
        'In .factory, use "git status", "git diff" and "git diff --cached" to check the files. Commit the files to complete this change. ' +
        'Run "factory upgrade" again only if you do not keep the change.',
      );
      expect(deps.files.has(INDEX)).toBe(false);
    });

    it('gives no command for the factory list after a part went back', async () => {
      const { deps } = makeOldNode({ run: (inner) => (call) => (call.args.includes('update-ref') ? exited(1) : inner(call)) });
      const stuck = withFailingRemoves(deps, (path) => path === LOCAL);
      const error = refusal(await upgrade(withFailingWrites(stuck, (path, attempt) => path === INDEX || (path === CONFIG && attempt === 2))));
      expect(error.message).toContain(`The factory list ${INDEX} was not updated`);
      expect(error.hint).toContain('Do not commit yet.');
      expect(`${error.message} ${error.hint}`).not.toMatch(/\bagain\b|Run "/);
    });

    it('writes no index when there is nothing to upgrade', async () => {
      const { deps } = makeOldNode();
      success(await upgrade(deps));
      const written = deps.atomicWrites.filter((path) => path === INDEX).length;
      expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
      expect(deps.atomicWrites.filter((path) => path === INDEX)).toHaveLength(written);
    });

    it('warns, and still succeeds, when the index cannot be written', async () => {
      const { deps } = makeOldNode();
      const failing = withFailingWrites(deps, (path) => path === INDEX);
      const output = success(await upgrade(failing));
      expect(output.json).toMatchObject({ changed: true, committed: true });
      const warnings = output.warnings.filter((line) => line !== savedMigrationWarning);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`The factory list ${INDEX} was not updated`);
      expect(warnings[0]).toContain('disk full');
      expect(output.lines.some((line) => line.level === 'warn' && line.text === warnings[0])).toBe(true);
    });

    it('counts the index as saved when only its lock file stays: a warning that names the lock file, and no advice to run init', async () => {
      const { deps } = makeOldNode();
      const stuck = withFailingRemoves(deps, (path) => path === `${INDEX}.lock`);
      const output = success(await upgrade(stuck));
      expect(output.json).toMatchObject({ changed: true, committed: true });
      expect(indexed(deps)).toEqual([expect.objectContaining({ home: HOME })]);
      expect(output.warnings.join('\n')).toContain(`${INDEX}.lock`);
      expect(output.warnings.join('\n')).not.toContain('was not updated');
      expect(output.warnings.join('\n')).not.toContain('to register it');
    });

    it('exits 4 and changes no file when no folder is named for the index, because it can not register the folder', async () => {
      const { deps } = makeOldNode({ env: {} });
      const before = snapshot(deps);
      const error = refusal(await upgrade(deps));
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('XDG_STATE_HOME and HOME name no folder');
      expect(snapshot(deps)).toEqual(before);
    });

    it('exits 4 and changes no file when the index would be inside the folder of Claude Code', async () => {
      const { deps } = makeOldNode({ env: { XDG_STATE_HOME: '/users/me/.claude/state', HOME: '/users/me' } });
      const before = snapshot(deps);
      const error = refusal(await upgrade(deps));
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('/users/me/.claude');
      expect(snapshot(deps)).toEqual(before);
    });
  });

  describe('the registration check', () => {
    const upgradeAsOwner = (deps: FakeDeps, options: { yes?: boolean; dryRun?: boolean; answer?: string; home?: string | undefined } = {}) => {
      const asked = options.answer !== undefined;
      const terminal = asked
        ? {
            stdinIsTTY: true,
            stdoutIsTTY: true,
            prompt: async (question: string) => {
              deps.prompts.push(question);
              return ok(options.answer ?? '');
            },
          }
        : {};
      return runUpgrade(
        { ...deps, ...terminal },
        { home: 'home' in options ? options.home : HOME, dryRun: options.dryRun ?? false, overwrite: [], yes: options.yes ?? false },
        currentSpec,
      );
    };

    it('exits 4 for a folder of the current schema that the factory list does not list, and writes nothing', async () => {
      const { deps } = await makeNode();
      deps.files.delete(INDEX);
      const before = snapshot(deps);
      const error = refusal(await upgrade(deps));
      expect(error.kind).toBe('safety');
      expect(error.hint).toBe(`Run "factory init" in the factory folder ${HOME}.`);
      expect(snapshot(deps)).toEqual(before);
    });

    it('exits 4 for an unregistered folder of schema 1 that the home flag does not name', async () => {
      const { deps } = makeOldNode();
      const before = snapshot(deps);
      const inFolder = { ...deps, cwd: HOME };
      const fromEnvironment = { ...deps, env: { ...deps.env, FACTORY_HOME: HOME } };
      for (const caller of [inFolder, fromEnvironment]) {
        const result = await runUpgrade(caller, { home: undefined, dryRun: false, overwrite: [], yes: true }, currentSpec);
        expect(refusal(result).kind).toBe('safety');
      }
      expect(snapshot(deps)).toEqual(before);
    });

    it('exits 4 and writes nothing with FACTORY_SESSION set, also with the yes flag and in a dry run', async () => {
      const { deps } = makeOldNode();
      const before = snapshot(deps);
      const inSession = { ...deps, env: { ...deps.env, FACTORY_SESSION: 'demo' } };
      for (const options of [{ yes: true }, { yes: false }, { yes: true, dryRun: true }]) {
        const error = refusal(await upgradeAsOwner(inSession, options));
        expect(error.kind).toBe('safety');
        expect(error.hint).toContain('outside a factory session');
      }
      expect(snapshot(deps)).toEqual(before);
      expect(deps.prompts).toEqual([]);
    });

    it('still exits 4 and writes nothing with FACTORY_SESSION set and a guard record that holds the session-checks guard off, through the command', async () => {
      const { deps } = makeOldNode();
      deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.sessionChecks], deps.now()));
      const before = snapshot(deps);
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME, '--yes'], { ...deps, env: { ...deps.env, FACTORY_SESSION: 'demo' } }, sink)).toBe(4);
      expect(sink.errors.join('')).toContain('a factory session can not register it');
      expect(snapshot(deps)).toEqual(before);
    });

    it('exits 4 inside a factory session that has a terminal window, also with a yes answer, and asks nothing', async () => {
      const { deps } = makeOldNode();
      const before = snapshot(deps);
      const inSession = { ...deps, env: { ...deps.env, FACTORY_SESSION: 'demo' } };
      for (const options of [{ yes: true }, { yes: false }, { yes: true, dryRun: true }]) {
        const error = refusal(await upgradeAsOwner(inSession, { ...options, answer: 'y' }));
        expect(error.kind).toBe('safety');
        expect(error.hint).toContain('outside a factory session');
      }
      expect(snapshot(deps)).toEqual(before);
      expect(deps.prompts).toEqual([]);
    });

    it('runs with the yes flag and the home flag, and registers the folder', async () => {
      const { deps } = makeOldNode();
      const output = success(await upgradeAsOwner(deps, { yes: true }));
      expect(output.json).toMatchObject({ changed: true });
      expect(text(deps, INDEX)).toContain(`"home": "${HOME}"`);
      expect(deps.prompts).toEqual([]);
    });

    it('exits 2 and writes nothing with no terminal window and no yes flag', async () => {
      const { deps } = makeOldNode();
      const before = snapshot(deps);
      const error = refusal(await upgradeAsOwner(deps));
      expect(error.kind).toBe('usage');
      expect(error.hint).toContain('--yes');
      expect(snapshot(deps)).toEqual(before);
    });

    it('asks on a terminal window with the folder and the node id, and runs after a yes', async () => {
      const { deps } = makeOldNode();
      const output = success(await upgradeAsOwner(deps, { answer: 'y' }));
      expect(output.json).toMatchObject({ changed: true });
      expect(deps.prompts).toHaveLength(1);
      expect(deps.prompts[0]).toContain(HOME);
      expect(deps.prompts[0]).toContain('node id demo');
      expect(deps.prompts[0]).toContain('[y/N]');
      expect(text(deps, INDEX)).toContain(`"home": "${HOME}"`);
    });

    it.each(['', 'n', 'no', 'maybe'])('writes nothing when the answer is "%s", because the default is no', async (answer) => {
      const { deps } = makeOldNode();
      const before = snapshot(deps);
      const error = refusal(await upgradeAsOwner(deps, { answer }));
      expect(error.kind).toBe('usage');
      expect(error.message).toContain('Nothing changed');
      expect(snapshot(deps)).toEqual(before);
    });

    it('asks nothing and writes nothing in a dry run', async () => {
      const { deps } = makeOldNode();
      const before = snapshot(deps);
      success(await upgradeAsOwner(deps, { dryRun: true, answer: 'y' }));
      expect(deps.prompts).toEqual([]);
      expect(snapshot(deps)).toEqual(before);
    });

    it('asks nothing for a folder that the factory list lists', async () => {
      const { deps } = makeOldNode();
      registerRoot(deps, HOME, 'demo', [], 'own');
      const output = success(await upgradeAsOwner(deps));
      expect(output.json).toMatchObject({ changed: true });
      expect(deps.prompts).toEqual([]);
    });
  });

  it('splits a config that the owner edited into a shared file and a local file, with every value in its file', async () => {
    const { deps } = makeOldNode();
    deps.files.set(CONFIG, OWNER_CONFIG);
    success(await upgrade(deps));

    expect(parseConfigTexts(text(deps, CONFIG), text(deps, LOCAL)).ok).toBe(true);
    const shared = parseYamlText(text(deps, CONFIG));
    const sharedValue = shared.ok ? (shared.value as Record<string, Record<string, unknown>>) : {};
    expect(Object.keys(sharedValue)).toEqual(['schema', 'node', 'session', 'limits', 'tracker', 'recipe']);
    expect(Object.keys(sharedValue['node'] ?? {})).toEqual(['id', 'layer']);
    expect(Object.keys(sharedValue['session'] ?? {})).toEqual(['permission_mode', 'agent', 'effort', 'model', 'idle_compaction']);
    expect(Object.keys(sharedValue['limits'] ?? {})).toContain('idle_after');
    expect(sharedValue['recipe']).toMatchObject({ projects: [] });

    const local = parseYamlText(text(deps, LOCAL));
    const localValue = local.ok ? (local.value as Record<string, Record<string, unknown>>) : {};
    expect(Object.keys(localValue)).toEqual([
      'schema',
      'owner',
      'session',
      'proxies',
      'workers',
      'approval',
      'sources',
      'parent',
      'children',
    ]);
    expect(Object.keys(localValue['owner'] ?? {})).toEqual(['display', 'prefix']);
    expect(Object.keys(localValue['session'] ?? {})).toEqual(['proxy', 'statusline']);
  });

  it('writes no local key into the shared file, and no shared key into the local file', async () => {
    const { deps } = makeOldNode();
    success(await upgrade(deps));
    const sharedText = text(deps, CONFIG);
    for (const key of ['owner:', 'proxies:', 'workers:', 'approval:', 'parent:', 'children:', 'sources:', 'proxy:', 'statusline:']) {
      expect(sharedText).not.toContain(`\n${key}`);
      expect(sharedText).not.toContain(`  ${key}`);
    }
    const localText = text(deps, LOCAL);
    for (const key of ['node', 'limits', 'tracker', 'recipe', 'permission_mode', 'agent', 'effort', 'model', 'idle_after']) {
      expect(localText).not.toMatch(new RegExp(`^\\s*${key}:`, 'm'));
    }
  });

  it('checks the new text of the config with the schema before it writes, also in a dry run, and changes no file', async () => {
    const doc = schema1Doc();
    doc.extra = 1;
    const { deps } = makeOldNode({ doc });
    const before = live(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.message).toContain('factory.yaml: extra');
    }
    expect(live(deps)).toEqual(before);
  });

  it('stops a node that lists a project with a failure, names the init command, and changes no file', async () => {
    const { deps, gitSince } = makeOldNode({ doc: schema1DocWithProject() });
    const before = live(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(error.message).toContain('lists a project');
      expect(error.message).toContain('factory init');
    }
    expect(live(deps)).toEqual(before);
    expect(deps.files.has(LOCAL)).toBe(false);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  describe('the placement of the home', () => {
    const homeWarnings = async (deps: FakeDeps, dryRun: boolean): Promise<readonly string[]> =>
      success(await upgrade(deps, currentSpec, { dryRun })).warnings.filter((line) => !line.startsWith(migrationWarning));

    it('gives no warning when the home follows the rules', async () => {
      const { deps } = makeOldNode();
      expect(await homeWarnings(deps, true)).toEqual([]);
      expect(await homeWarnings(deps, false)).toEqual([]);
    });

    const places: readonly (readonly [string, GitFixture, (deps: FakeDeps) => void])[] = [
      ['inside a git work tree', { repos: { '/w': {} } }, () => undefined],
      ['inside another node home', {}, (deps) => deps.seed('/w/factory.yaml', 'schema: 2\n')],
      ['that holds a git repo one level down', { repos: { '/w/node/other': {} } }, (deps) => deps.seedDir('/w/node/other/.git')],
    ];

    it.each(places)('gives no placement warning for a home %s, because the root is a repo that holds its clones', async (_name, git, prepare) => {
      const { deps } = makeOldNode({ git });
      prepare(deps);
      expect(await homeWarnings(deps, true)).toEqual([]);
      expect(text(deps, CONFIG)).toContain('schema: 1');
      expect(await homeWarnings(deps, false)).toEqual([]);
      expect(text(deps, CONFIG)).toContain('schema: 2');
    });

    it('gives no placement warning for a project folder inside the home', async () => {
      const { deps } = await makeNode();
      edit(
        deps,
        CONFIG,
        '  projects: []',
        '  projects: [{ id: web, url: "https://example.com/team/web", path: web, default_branch: main, merge_method: squash, gate: { checks: [] } }]',
      );
      const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));
      expect(success(await upgrade(deps, newer)).warnings).toEqual([]);
    });

    it('does not check the home when nothing is upgraded', async () => {
      const { deps, gitSince } = await makeNode();
      expect(success(await upgrade(deps)).warnings).toEqual([]);
      expect(gitSince().filter(notAGuardRead)).toEqual([]);
    });
  });

  it('names the old name of a renamed block in the JSON', async () => {
    const { deps } = makeOldNode();
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(output.json).toMatchObject({
      blocks: [
        { name: 'coordinator', renamedFrom: null },
        { name: 'safety', renamedFrom: null },
        { name: 'work-rules', action: 'add', renamedFrom: null },
        { name: 'context', action: 'add', renamedFrom: null },
        { name: 'worker', renamedFrom: 'protocol' },
        { name: 'worker-context', action: 'add', renamedFrom: null },
      ],
    });
  });

  it('adds the work rules and context blocks at the end of the coordinator file and records their versions', async () => {
    const { deps } = makeOldNode();
    success(await upgrade(deps));
    const parsed = parseBlocks(text(deps, CLAUDE));
    expect(parsed.ok && parsed.value.map((block) => block.name)).toEqual(['coordinator', 'safety', 'work-rules', 'context']);
    const state = parseJsonText(text(deps, NODE_JSON));
    expect(state.ok && state.value).toMatchObject({ blocks: { 'work-rules': versionOf('work-rules'), context: versionOf('context') } });
  });

  it('has nothing to upgrade the second time', async () => {
    const { deps } = makeOldNode();
    success(await upgrade(deps));
    const before = snapshot(deps);
    expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(snapshot(deps)).toEqual(before);
  });

  it('keeps the edited protocol block, warns with the old name in the flag, and moves the file with the text', async () => {
    const { deps } = makeOldNode();
    edit(deps, OLD.protocol, workerLine, 'My own rule for the workers.');
    const dry = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(dry.lines).toContainEqual({
      level: 'warn',
      text: 'block protocol was edited, so factory keeps it. No session reads .factory/roles/worker.md. ' +
        'Put your text in setup/roles/worker.md. Run "factory upgrade --overwrite protocol" to replace it.',
    });
    success(await upgrade(deps));
    expect(text(deps, WORKER)).toContain('My own rule for the workers.');
  });

  it.each(['protocol', 'worker'])('replaces the edited protocol block when %s is named', async (name) => {
    const { deps } = makeOldNode();
    edit(deps, OLD.protocol, workerLine, 'My own rule for the workers.');
    success(await upgrade(deps, currentSpec, { overwrite: [name] }));
    expect(text(deps, WORKER)).toContain(workerLine);
    expect(text(deps, WORKER)).not.toContain('My own rule for the workers.');
    expect(deps.files.has(OLD.protocol)).toBe(false);
    expect((await inspectBlocks(deps, HOME, coreBlocks)).every((status) => status.kind === 'intact')).toBe(true);
  });

  describe('a protocol block that the first run kept because a person edited it', () => {
    const keepWarning = 'block protocol was edited, so factory keeps it. No session reads .factory/roles/worker.md. ' +
        'Put your text in setup/roles/worker.md. Run "factory upgrade --overwrite protocol" to replace it.';

    const keptNode = async (): Promise<Node> => {
      const node = makeOldNode();
      edit(node.deps, OLD.protocol, workerLine, 'My own rule for the workers.');
      success(await upgrade(node.deps));
      expect(text(node.deps, WORKER)).toContain('<!-- factory:begin protocol');
      // The backup folder is named by the time, so the next run needs a later time.
      node.deps.advance(1000);
      return node;
    };

    it('is still the edited block of the worker file in the next run, and the output names the flag', async () => {
      const { deps } = await keptNode();
      const before = snapshot(deps);
      const output = success(await upgrade(deps));
      expect(output.warnings).toEqual([keepWarning]);
      expect(lineTexts(output).some((line) => line.includes('is missing'))).toBe(false);
      expect(snapshot(deps)).toEqual(before);
    });

    it('is named by the dry run of the next run with the same warning', async () => {
      const { deps } = await keptNode();
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(output.lines).toContainEqual({ level: 'warn', text: keepWarning });
    });

    it.each(['protocol', 'worker'])('is replaced in the next run when %s is named', async (name) => {
      const { deps } = await keptNode();
      success(await upgrade(deps, currentSpec, { overwrite: [name] }));
      expect(text(deps, WORKER)).toContain(workerLine);
      expect(text(deps, WORKER)).not.toContain('My own rule for the workers.');
      expect(text(deps, WORKER)).not.toContain('<!-- factory:begin protocol');
      expect((await inspectBlocks(deps, HOME, coreBlocks)).every((status) => status.kind === 'intact')).toBe(true);
      expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    });

    it('becomes the worker block in the next run when a person put the intact text back under the old name', async () => {
      const { deps } = makeOldNode();
      success(await upgrade(deps));
      deps.advance(1000);
      const old = renderBlock({ name: 'protocol', version: 1, body: workerBody });
      if (!old.ok) throw new Error(old.error.message);
      deps.files.set(WORKER, `${old.value}\n`);
      success(await upgrade(deps));
      expect(text(deps, WORKER)).toContain('<!-- factory:begin worker');
      expect(text(deps, WORKER)).not.toContain('<!-- factory:begin protocol');
    });
  });

  it('keeps the text around the protocol block', async () => {
    const { deps } = makeOldNode();
    deps.files.set(OLD.protocol, `My notes.\n\n${text(deps, OLD.protocol)}\nMore notes.\n`);
    success(await upgrade(deps));
    expect(text(deps, WORKER).startsWith('My notes.\n')).toBe(true);
    expect(text(deps, WORKER)).toContain('\nMore notes.\n\n<!-- factory:begin worker-context');
  });

  it.each([
    ['the worker file', `${ROLES}/worker.md`, '.factory/protocol.md to .factory/roles/worker.md'],
    ['the orders folder', `${HOME}/.factory/orders/note.md`, '.factory/briefs to .factory/orders'],
  ])('refuses a move onto %s that exists, and changes nothing', async (_label, target, moveText) => {
    const { deps } = makeOldNode();
    deps.seed(target, 'mine');
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('failure');
    expect(error.message).toBe(`cannot move ${moveText}: the target exists`);
    expect(error.hint).toMatch(/^Move or remove \S+, then run "factory upgrade" again\.$/);
    expect(snapshot(deps)).toEqual(before);
    expect(refusal(await upgrade(deps, currentSpec, { dryRun: true })).message).toContain('the target exists');
  });

  it('skips a move whose source is missing, and warns about the missing block', async () => {
    const { deps } = makeOldNode();
    deps.files.delete(OLD.protocol);
    const output = success(await upgrade(deps));
    expect(deps.files.has(WORKER)).toBe(false);
    expect(deps.files.has(ORDERS_KEEP)).toBe(true);
    expect(output.warnings).toEqual([
      'block worker is missing. Run "factory upgrade --overwrite worker" to add it.',
      'block worker-context is missing. Run "factory upgrade --overwrite worker-context" to add it.',
      savedMigrationWarning,
    ]);
    expect(output.json).toMatchObject({
      moves: [
        { from: 'CLAUDE.md', to: 'coordinator/CLAUDE.md' },
        { from: '.factory/briefs', to: '.factory/orders' },
      ],
    });
  });

  it('stops on a child with an address that is not a file address, and moves nothing', async () => {
    const doc = schema1Doc();
    doc.children = [{ id: 'team-a', address: 'ssh://deploy:SECRET-TOKEN@host/work' }];
    const { deps } = makeOldNode({ doc });
    const before = live(deps);
    const error = refusal(await upgrade(deps));
    expect(error.message).toContain('factory.yaml: migration from version 1 to 2 failed');
    expect(error.message).toContain('children[0] "team-a"');
    expect(error.message).not.toContain('SECRET-TOKEN');
    expect(live(deps)).toEqual(before);
  });

  it('stops on a child with a file address, because the children of layer 1 are workers, and changes nothing', async () => {
    const doc = schema1Doc();
    doc.children = [{ id: 'team-a', address: 'file:///work/team-a' }];
    const { deps } = makeOldNode({ doc });
    const before = live(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.message).toContain('factory.yaml: migration from version 1 to 2 failed');
      expect(error.message).toContain('this list must be empty');
      expect(error.message).toContain('factory node add-child');
    }
    expect(live(deps)).toEqual(before);
  });

  it.each([false, true])('restores moved folders and keeps an owner file (new file: %s)', async (ownerFile) => {
    const { deps, gitSince } = makeOldNode();
    const before = live(deps);
    const failing = withFailingWrites(deps, (path, attempt) => {
      if (path !== CONFIG || attempt !== 1) return false;
      if (ownerFile) deps.seed(`${HOME}/.factory/orders/later.md`, 'My notes.');
      return true;
    });
    const error = refusal(await upgrade(failing));
    expect(error.message).toContain('The files covered by the undo are as they were.');
    if (ownerFile) before.set(`${HOME}/.factory/briefs/later.md`, 'My notes.');
    expect(live(deps)).toEqual(before);
    expect(deps.dirs.has(ROLES)).toBe(false);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('puts the first move back when the second move fails', async () => {
    const { deps } = makeOldNode();
    const before = live(deps);
    const stuck: FakeDeps = {
      ...deps,
      fs: {
        ...deps.fs,
        rename: async (from, to) =>
          from.endsWith('/briefs') ? failure(`cannot rename ${from}: EXDEV`) : deps.fs.rename(from, to),
      },
    };
    const error = refusal(await upgrade(stuck));
    expect(error.message).toContain('EXDEV');
    expect(error.message).toContain('The files covered by the undo are as they were.');
    expect(live(deps)).toEqual(before);
    expect(deps.dirs.has(ROLES)).toBe(false);
  });

  it('keeps the completed move and stops writes when the lock is lost in a move', async () => {
    const { deps, gitSince } = makeOldNode();
    const lock = join(layoutOf(HOME).locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
    const coordinator = text(deps, OLD.claude);
    const { list, records } = seedPriorStores(deps);
    let atLoss: ReturnType<typeof filesAndFolders> | undefined;
    let writesAtFailure = 0;
    const stuck: FakeDeps = {
      ...deps,
      fs: { ...deps.fs, rename: async (from, to) => {
        if (from !== OLD.protocol) return deps.fs.rename(from, to);
        deps.seed(lock, 'Other command\n');
        atLoss = filesAndFolders(deps);
        writesAtFailure = deps.atomicWrites.length;
        return failure(`cannot rename ${from}: EXDEV`);
      } },
    };
    const error = refusal(await upgrade(stuck));
    expect(error.message).toContain('CLAUDE.md -> coordinator/CLAUDE.md (move stays)');
    expect(deps.files.get(CLAUDE)).toBe(coordinator);
    expect(deps.dirs.has(ROLES)).toBe(true);
    expect(deps.files).toEqual(atLoss?.files);
    expect(deps.dirs).toEqual(atLoss?.dirs);
    expect(deps.atomicWrites).toHaveLength(writesAtFailure);
    expect(deps.atomicWrites.filter((path) => path === INDEX || path === APPLY_RECORDS)).toEqual([]);
    expect(deps.files.get(APPLY_RECORDS)).toBe(records);
    expect(deps.files.get(INDEX)).toBe(list);
    expect(gitWrites(gitSince())).toEqual([]);
  });

  it('leaves no empty roles folder when the first move fails', async () => {
    const { deps } = makeOldNode();
    const before = live(deps);
    const stuck: FakeDeps = {
      ...deps,
      fs: {
        ...deps.fs,
        rename: async (from, to) => (from === OLD.protocol ? failure(`cannot rename ${from}: EXDEV`) : deps.fs.rename(from, to)),
      },
    };
    expect(refusal(await upgrade(stuck)).message).toContain('EXDEV');
    expect(live(deps)).toEqual(before);
    expect(deps.dirs.has(ROLES)).toBe(false);
  });

  it('names the backup when a moved file cannot be put back', async () => {
    const { deps } = makeOldNode();
    const failing = withFailingWrites(deps, (path, attempt) => path === CONFIG && attempt === 1);
    const stuck: FakeDeps = {
      ...failing,
      fs: {
        ...failing.fs,
        rename: async (from, to) =>
          to === OLD.protocol ? failure(`cannot rename ${from}: EBUSY`) : deps.fs.rename(from, to),
      },
    };
    const error = refusal(await upgrade(stuck));
    expect(error.hint).toContain('Do not commit yet.');
    expect(error.message).toContain('EBUSY');
    expect(error.message).toContain('Backup .factory/backups/2030-01-02T03-04-05-678Z holds');
    expect(text(deps, `${BACKUP}/.factory/protocol.md`)).toContain('factory:begin protocol');
  });
});

describe('upgrade: the backup folder', () => {
  const newer = blocksSpec(withBlock('coordinator', 'New coordinator text.'));
  const BACKUPS = `${HOME}/.factory/backups`;
  const holdsBackup = (deps: FakeDeps): boolean =>
    deps.dirs.has(BACKUP) || [...deps.files.keys()].some((path) => path.startsWith(`${BACKUP}/`));

  /** Deps whose copy of one path fails after the copy was made, as a disk that fills up does. */
  const failingCopy = (deps: FakeDeps, failsFor: string): FakeDeps => ({
    ...deps,
    fs: {
      ...deps.fs,
      copyTree: async (from, to, skip) => {
        const copied = await deps.fs.copyTree(from, to, skip);
        return from === failsFor ? failure(`cannot copy ${from}: ENOSPC`) : copied;
      },
    },
  });

  it('removes the backup folder that this run made when a copy fails, and keeps the other backups', async () => {
    const { deps } = await makeNode();
    deps.seed(`${BACKUPS}/older/factory.yaml`, 'old backup');
    const before = snapshot(deps);
    const error = refusal(await upgrade(failingCopy(deps, `${HOME}/.factory`), newer));
    expect(error.message).toContain('ENOSPC');
    expect(holdsBackup(deps)).toBe(false);
    expect(snapshot(deps)).toEqual(before);
  });

  it('removes the backup folder that this run made when a file cannot be examined', async () => {
    const { deps } = await makeNode();
    const unreadable: FakeDeps = {
      ...deps,
      fs: {
        ...deps.fs,
        // CLAUDE.md is read before the backup is made, so only the stat call that follows the backup folder fails.
        stat: async (path) => (path === CLAUDE && deps.dirs.has(BACKUP) ? failure(`cannot stat ${path}: EIO`) : deps.fs.stat(path)),
      },
    };
    const error = refusal(await upgrade(unreadable, newer));
    expect(error.message).toContain('EIO');
    expect(holdsBackup(deps)).toBe(false);
  });

  it('says so when the part-copied folder cannot be removed', async () => {
    const { deps } = await makeNode();
    const copying = failingCopy(deps, `${HOME}/.factory`);
    const stuck: FakeDeps = {
      ...copying,
      fs: { ...copying.fs, remove: async (path) => (path === BACKUP ? failure(`cannot remove ${path}: EBUSY`) : deps.fs.remove(path)) },
    };
    const error = refusal(await upgrade(stuck, newer));
    expect(error.message).toContain('ENOSPC');
    expect(error.message).toContain('EBUSY');
    expect(error.message).toContain('.factory/backups/2030-01-02T03-04-05-678Z');
  });

  it('removes nothing when a folder has the name of the backup already', async () => {
    const { deps } = await makeNode();
    deps.seed(`${BACKUP}/factory.yaml`, 'a folder that this run did not make');
    const error = refusal(await upgrade(deps, newer));
    expect(error.message).toContain('exists already');
    expect(text(deps, `${BACKUP}/factory.yaml`)).toBe('a folder that this run did not make');
  });
});

describe('upgrade: the backup on a real disk', () => {
  const real = createNodeDeps();
  const OLDER = '2029-01-01T00-00-00-000Z';
  let root = '';
  let counter = 0;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'factory-upgrade-backup-'));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A node home with a config file, a state folder, an older backup, and CLAUDE.md as a link to a file outside the home. */
  const linkedHome = async (): Promise<{ home: string; shared: string }> => {
    const base = join(root, `case-${(counter += 1)}`);
    const home = join(base, 'home');
    const shared = join(base, 'shared', 'CLAUDE.md');
    await mkdir(join(home, '.factory', 'backups', OLDER), { recursive: true });
    await mkdir(join(base, 'shared'), { recursive: true });
    await writeFile(join(home, 'factory.yaml'), 'schema: 2\n', 'utf8');
    await writeFile(join(home, '.factory', 'node.json'), '{}\n', 'utf8');
    await writeFile(join(home, '.factory', 'backups', OLDER, 'factory.yaml'), 'old backup', 'utf8');
    await writeFile(shared, 'shared claude text\n', 'utf8');
    await symlink(shared, join(home, 'CLAUDE.md'));
    return { home, shared };
  };

  it('holds the content of a linked CLAUDE.md as a regular file', async () => {
    const { home } = await linkedHome();
    const result = await backup(real, home);
    expect(result.ok).toBe(true);
    const made = result.ok ? result.value : '';
    expect((await lstat(join(made, 'CLAUDE.md'))).isFile()).toBe(true);
    expect(await readFile(join(made, 'CLAUDE.md'), 'utf8')).toBe('shared claude text\n');
    expect(await readFile(join(made, 'factory.yaml'), 'utf8')).toBe('schema: 2\n');
    expect(await readFile(join(made, '.factory', 'node.json'), 'utf8')).toBe('{}\n');
    expect((await lstat(join(home, 'CLAUDE.md'))).isSymbolicLink()).toBe(true);
  });

  it('leaves no part-copied folder when a link in the state folder stops the copy', async () => {
    const { home, shared } = await linkedHome();
    await symlink(shared, join(home, '.factory', 'inner-link'));
    const result = await backup(real, home);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('ENOTSUP');
    expect(await readdir(join(home, '.factory', 'backups'))).toEqual([OLDER]);
    expect(await readFile(join(home, '.factory', 'backups', OLDER, 'factory.yaml'), 'utf8')).toBe('old backup');
  });
});

describe('upgrade: a write path that is not a plain file, on a real disk', () => {
  const real = createNodeDeps();
  let root = '';
  let counter = 0;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'factory-upgrade-write-'));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** What stands at the path of the write, and what the test checks about it after the run. */
  const shapes: ReadonlyArray<readonly [string, (path: string, base: string) => Promise<void>, (path: string, base: string) => Promise<void>]> = [
    [
      'a folder',
      async (path) => {
        await mkdir(path);
        await writeFile(join(path, 'keep.txt'), 'kept', 'utf8');
      },
      async (path) => expect(await readFile(join(path, 'keep.txt'), 'utf8')).toBe('kept'),
    ],
    [
      'a link to a folder',
      async (path, base) => {
        await mkdir(join(base, 'elsewhere'));
        await writeFile(join(base, 'elsewhere', 'keep.txt'), 'kept', 'utf8');
        await symlink(join(base, 'elsewhere'), path);
      },
      async (path, base) => {
        expect((await lstat(path)).isSymbolicLink()).toBe(true);
        expect(await readFile(join(base, 'elsewhere', 'keep.txt'), 'utf8')).toBe('kept');
      },
    ],
    [
      'a link to a plain file',
      async (path, base) => {
        await writeFile(join(base, 'target.txt'), 'kept', 'utf8');
        await symlink(join(base, 'target.txt'), path);
      },
      async (path, base) => {
        expect((await lstat(path)).isSymbolicLink()).toBe(true);
        expect(await readFile(join(base, 'target.txt'), 'utf8')).toBe('kept');
      },
    ],
    [
      'a link to nothing',
      async (path, base) => symlink(join(base, 'missing'), path),
      async (path) => expect((await lstat(path)).isSymbolicLink()).toBe(true),
    ],
  ];

  it.each(shapes)('stops at %s, records no change for it, and leaves it as it is after the files are put back', async (_name, make, check) => {
    const base = join(root, `case-${(counter += 1)}`);
    const home = join(base, 'home');
    await mkdir(home, { recursive: true });
    const made = join(home, 'made.md');
    const path = join(home, 'new.md');
    await make(path, base);

    const written: Written[] = [];
    const result = await writeAll(
      real,
      home,
      [
        { path: made, text: 'made by the run\n' },
        { path, text: 'new text\n' },
      ],
      written,
      commands.upgrade,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('new.md is not a plain file');
      expect(result.error.message).toContain('factory upgrade');
    }
    expect(written.map((entry) => entry.path)).toEqual([made]);
    expect(await restoreWithOutcome(real, home, written)).toEqual({ problems: [], restored: [made] });
    await expect(lstat(made)).rejects.toThrow();
    await check(path, base);
  });
});

describe('upgrade: the two config files', () => {
  /** The local file at another version, with its own steps. */
  const localAt = (target: number, migrations: readonly Migration[]): UpgradeFile => {
    const schema = z.looseObject({ schema: z.literal(target) });
    return {
      spec: { file: 'factory.local.yaml', key: 'schema', supported: target, schema },
      parse: parseYamlText,
      migrations,
      finish: finisher(schema, (value) => `${JSON.stringify(value)}\n`),
    };
  };

  const L = 1;

  /** A node from before the split: one config file of schema 1. */
  const makeOldNodeForTwoFiles = (): Node => {
    const { handler } = gitHandler({ saves: { [`${HOME}/.factory`]: {} } });
    const deps = createFakeDeps({ cwd: '/w', env: { PATH: '/bin', ...INDEX_ENV }, run: handler });
    seedSchema1Node(deps, HOME);
    const first = deps.calls.length;
    return { deps, gitSince: () => deps.calls.slice(first).map((call) => gitLine(call)) };
  };

  it('exits 2, names init and writes nothing for a root of the current schema with no local file, also in a dry run', async () => {
    const { deps, gitSince } = await makeNode();
    deps.files.delete(LOCAL);
    const before = snapshot(deps);
    const written = deps.atomicWrites.length;
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('usage');
      expect(error.message).toBe('factory.local.yaml not found');
      expect(error.hint).toContain('factory init');
    }
    expect(snapshot(deps)).toEqual(before);
    expect(deps.files.has(LOCAL)).toBe(false);
    expect(deps.atomicWrites.slice(written)).toEqual([]);
    expect(gitSince().filter(notAGuardRead)).toEqual([]);
  });

  it('plans the shared file and the local file apart: only the local file migrates, and it is written with mode 600', async () => {
    const { deps } = await makeNode();
    const sharedBefore = text(deps, CONFIG);
    const original = text(deps, LOCAL);
    const first = deps.atomicWrites.length;
    const spec: UpgradeSpec = {
      ...currentSpec,
      local: localAt(L + 1, [step('schema', L, { added: true })]),
      ...fixedBlocks(layer1Blocks),
    };
    const output = success(await upgrade(deps, spec));
    expect(lineTexts(output)).toContain(`factory.local.yaml: schema ${L} to ${L + 1} (1 step)`);
    expect(lineTexts(output)).toContain(`factory.yaml: schema ${C} is current`);
    expect(output.json).toMatchObject({ config: { from: C, to: C }, local: { from: L, to: L + 1 }, changed: true });
    expect(text(deps, CONFIG)).toBe(sharedBefore);
    expect(deps.atomicWrites.slice(first)).not.toContain(CONFIG);
    expect(deps.atomicWrites.slice(first)).toContain(LOCAL);
    const written = parseJsonText(text(deps, LOCAL));
    expect(written.ok && written.value).toMatchObject({ schema: L + 1, added: true });
    expect(deps.modes.get(LOCAL)).toBe(0o600);
    expect(text(deps, `${BACKUP}/factory.local.yaml`)).toBe(original);
  });

  it('plans the shared file alone when only the shared file migrates, and keeps the local file as it is', async () => {
    const { deps } = await makeNode();
    const localBefore = text(deps, LOCAL);
    const first = deps.atomicWrites.length;
    const spec: UpgradeSpec = { ...currentSpec, config: configAt(C + 1, [step('schema', C)]), ...fixedBlocks(layer1Blocks) };
    const output = success(await upgrade(deps, spec));
    expect(output.json).toMatchObject({ config: { from: C, to: C + 1 }, local: { from: L, to: L } });
    expect(lineTexts(output)).toContain(`factory.local.yaml: schema ${L} is current`);
    expect(text(deps, LOCAL)).toBe(localBefore);
    expect(deps.atomicWrites.slice(first)).not.toContain(LOCAL);
  });

  it('writes the local file before the shared file', async () => {
    const { deps } = await makeNode();
    const first = deps.atomicWrites.length;
    const spec: UpgradeSpec = {
      ...currentSpec,
      config: configAt(C + 1, [step('schema', C)]),
      local: localAt(L + 1, [step('schema', L)]),
      ...fixedBlocks(layer1Blocks),
    };
    success(await upgrade(deps, spec));
    const writes = deps.atomicWrites.slice(first);
    expect(writes.indexOf(LOCAL)).toBeGreaterThan(-1);
    expect(writes.indexOf(LOCAL)).toBeLessThan(writes.indexOf(CONFIG));
  });

  it('shows the new local file of a root of schema 1 in a dry run, with mode 600, and writes nothing', async () => {
    const { deps } = makeOldNodeForTwoFiles();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain(
      'factory.local.yaml: new file, with mode 600, from the local keys of factory.yaml',
    );
    expect(output.json).toMatchObject({ local: { from: null, to: L }, dryRun: true });
    expect(snapshot(deps)).toEqual(before);
    expect(deps.files.has(LOCAL)).toBe(false);
  });

  it('stops for a root of schema 1 when a local file is there already, and changes nothing', async () => {
    const { deps } = makeOldNodeForTwoFiles();
    deps.seed(LOCAL, 'schema: 1\n');
    const before = snapshot(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe('factory.local.yaml exists already, but factory.yaml has schema 1');
      expect(error.hint).toBe('Move factory.local.yaml away, then run "factory upgrade" again.');
    }
    expect(snapshot(deps)).toEqual(before);
  });

  describe('the mode and the owner of the local file', () => {
    it('sets a mode that others can read back to 600, with a notice, in a real run', async () => {
      const { deps } = await makeNode();
      deps.modes.set(LOCAL, 0o644);
      const output = success(await upgrade(deps));
      expect(deps.modes.get(LOCAL)).toBe(0o600);
      expect(output.warnings.join('\n')).toContain('factory.local.yaml');
      expect(output.warnings.join('\n')).toContain('644');
    });

    it('warns, names the chmod command and changes no mode in a dry run', async () => {
      const { deps } = await makeNode();
      deps.modes.set(LOCAL, 0o644);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(deps.modes.get(LOCAL)).toBe(0o644);
      expect(output.warnings.join('\n')).toContain('chmod 600 factory.local.yaml');
    });

    it.each([
      ['a group write bit', (deps: FakeDeps) => deps.modes.set(LOCAL, 0o660)],
      ['an other write bit', (deps: FakeDeps) => deps.modes.set(LOCAL, 0o602)],
      ['another owner', (deps: FakeDeps) => deps.owners.set(LOCAL, 0)],
    ])('stops with exit 4 and one remedy line for a local file with %s, and changes nothing', async (_name, change) => {
      const { deps, gitSince } = await makeNode();
      change(deps);
      const mode = deps.modes.get(LOCAL);
      const before = snapshot(deps);
      for (const dryRun of [false, true]) {
        const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
        expect(error.kind).toBe('safety');
        expect(error.hint).toContain('chmod 600 factory.local.yaml');
      }
      expect(deps.modes.get(LOCAL)).toBe(mode);
      expect(snapshot(deps)).toEqual(before);
      expect(gitSince().filter(notAGuardRead)).toEqual([]);
    });

    it('stops with exit 4 and one remedy line for a local file that is a link, before the mode fix, and changes nothing', async () => {
      const links: Record<string, string> = {};
      const { deps, gitSince } = await makeNode({ links });
      links[LOCAL] = '/outside/factory.local.yaml';
      deps.modes.set(LOCAL, 0o644);
      const before = snapshot(deps);
      for (const dryRun of [false, true]) {
        const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
        expect(error.kind).toBe('safety');
        expect(error.message).toBe('factory.local.yaml is a link, so factory does not use it');
        expect(error.hint).toBe('Move factory.local.yaml away, then run "factory init" to write a new one.');
      }
      expect(deps.modes.get(LOCAL)).toBe(0o644);
      expect(snapshot(deps)).toEqual(before);
      expect(gitSince().filter(notAGuardRead)).toEqual([]);
    });
  });
});

/**
 * The state of every file and folder, for a test that proves a run wrote nothing. The locks folder of the state folder is left out: a
 * run that takes the state lock makes the folder, and the lock file is gone when the run ends.
 */
const wholeState = (deps: FakeDeps): { readonly files: Map<string, string>; readonly dirs: string[]; readonly modes: Map<string, number> } => {
  const locks = `${HOME}/.factory/locks`;
  const outsideLocks = (path: string): boolean => path !== locks && !path.startsWith(`${locks}/`);
  return {
    files: snapshot(deps),
    dirs: [...deps.dirs].filter(outsideLocks).sort(),
    modes: new Map([...deps.modes].filter(([path]) => outsideLocks(path))),
  };
};

describe('upgrade: the link rule', () => {
  it.each([
    ['the setup folder', `${HOME}/setup`, 'setup'],
    ['the setup text of the coordinator', `${HOME}/setup/coordinator.md`, 'setup/coordinator.md'],
    ['the roles folder of the setup', `${HOME}/setup/roles`, 'setup/roles'],
    ['the setup text of the workers', `${HOME}/setup/roles/worker.md`, 'setup/roles/worker.md'],
    ['the coordinator folder', `${HOME}/coordinator`, 'coordinator'],
    ['the coordinator CLAUDE.md', CLAUDE, 'coordinator/CLAUDE.md'],
    ['the state folder', `${HOME}/.factory`, '.factory'],
    ['the worker file', WORKER, '.factory/roles/worker.md'],
    ['the backup folder', `${HOME}/.factory/backups`, '.factory/backups'],
  ])('stops with exit 4 for a link at %s, writes nothing and makes no backup, also in a dry run', async (_name, path, shown) => {
    const links: Record<string, string> = {};
    const { deps, gitSince } = await makeNode({ links });
    links[path] = '/outside/target';
    const before = wholeState(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, blocksSpec(withBlock('coordinator', 'New coordinator text.')), { dryRun }));
      expect(error.kind).toBe('safety');
      expect(error.message).toBe(`${shown} is a link, so factory does not use it`);
      expect(error.hint).toBe('Replace the link with a plain file inside the factory folder, then run "factory doctor".');
    }
    expect(wholeState(deps)).toEqual(before);
    expect([...deps.files.keys()].some((file) => file.includes('/backups/'))).toBe(false);
    expect(gitSince().filter(notAGuardRead)).toEqual([]);
  });

  it('stops for a link in an overwrite run too, and does not follow it to add a block', async () => {
    const links: Record<string, string> = {};
    const { deps } = await makeNode({ links });
    links[WORKER] = '/outside/worker.md';
    deps.files.delete(WORKER);
    const before = wholeState(deps);
    const error = refusal(await upgrade(deps, currentSpec, { overwrite: ['worker'] }));
    expect(error.kind).toBe('safety');
    expect(wholeState(deps)).toEqual(before);
  });

  it('makes the link check before it reads the setup text, so a text behind a link is never read', async () => {
    const links: Record<string, string> = {};
    const { deps } = await makeNode({ links });
    links[`${HOME}/setup/coordinator.md`] = '/outside/notes.md';
    deps.files.set(`${HOME}/setup/coordinator.md`, '<!-- factory:begin coordinator v1 sha256=abc -->\n');
    const error = refusal(await upgrade(deps));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('is a link');
  });

  describe.each(FOLDER_ORIGINS)('in %s', (_folder, origin) => {
    it.each(guardStatesOf(guardIds.fileLinkSafety).flatMap(([state, setup]) => [
      ['the backup folder', state, setup, `${HOME}/.factory/backups`, '.factory/backups'],
      ['the .gitignore of the state repo', state, setup, `${HOME}/.factory/.gitignore`, '.factory/.gitignore'],
    ] as const))('stops with exit 4 for a link at %s with every value of the file and link guard, here %s, because a later write check refuses the same link', async (_name, _state, setup, path, shown) => {
      const links: Record<string, string> = {};
      const { deps } = await makeNode({ links });
      const off = setup.off ?? [];
      registerRoot(deps, HOME, 'demo', [], origin);
      if (off.length > 0) deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify(Object.fromEntries(off.map((id) => [id, 'off'])))}\n`);
      if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));
      links[path] = '/outside/target';
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME], deps, sink)).toBe(4);
      expect(sink.errors.join('')).toContain(`${shown} is a link, so factory does not use it`);
      expect([...deps.files.keys()].some((file) => file.includes('/backups/'))).toBe(false);
    });
  });

  it('does not move a CLAUDE.md that is a link from the top of a root of schema 1', async () => {
    const links: Record<string, string> = {};
    const { handler } = gitHandler({ saves: { [`${HOME}/.factory`]: {} } });
    const deps = createFakeDeps({ cwd: '/w', env: { PATH: '/bin', ...INDEX_ENV }, run: handler, links });
    seedSchema1Node(deps, HOME);
    links[schema1Paths(HOME).claude] = '/outside/CLAUDE.md';
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(output.json['moves']).toEqual([
      { from: '.factory/protocol.md', to: '.factory/roles/worker.md' },
      { from: '.factory/briefs', to: '.factory/orders' },
    ]);
  });
});

describe('upgrade: a factory folder that breaks the folder rule (exit 4, before any write)', () => {
  /** Copy the node at HOME to another folder by hand, with its files and modes. The factory list does not hold the copy. */
  const copyNodeTo = (deps: FakeDeps, to: string): void => {
    for (const dir of [...deps.dirs]) {
      if (dir === HOME || dir.startsWith(`${HOME}/`)) deps.seedDir(dir.replace(HOME, to));
    }
    for (const [path, body] of [...deps.files]) {
      if (path.startsWith(`${HOME}/`)) deps.seed(path.replace(HOME, to), body);
    }
    for (const [path, mode] of [...deps.modes]) {
      if (path.startsWith(`${HOME}/`)) deps.modes.set(path.replace(HOME, to), mode);
    }
  };

  const run = (deps: FakeDeps, place: string, dryRun: boolean) =>
    runUpgrade(deps, { home: place, dryRun, overwrite: [], yes: true }, currentSpec);

  const assertStopped = async (deps: FakeDeps, place: string, reason: string): Promise<void> => {
    const before = wholeState(deps);
    for (const dryRun of [false, true]) {
      const result = await run(deps, place, dryRun);
      const error = refusal(result);
      expect(error.kind).toBe('safety');
      expect(error.message).toContain(reason);
    }
    expect(wholeState(deps)).toEqual(before);
    expect([...deps.files.keys()].some((file) => file.startsWith(`${place}/.factory/backups/`))).toBe(false);
  };

  it('stops for a factory folder inside a git work tree', async () => {
    const { deps } = await makeNode();
    deps.seedDir('/w/repo/.git');
    copyNodeTo(deps, '/w/repo/factory');
    await assertStopped(deps, '/w/repo/factory', 'the factory list has no entry for /w/repo/factory');
  });

  it('stops for a factory folder above one of its projects', async () => {
    const { deps } = await makeNode();
    deps.seedDir('/w/ws/web/.git');
    copyNodeTo(deps, '/w/ws');
    await assertStopped(deps, '/w/ws', 'the factory list has no entry for /w/ws');
  });

  it('stops for a factory folder inside another factory folder', async () => {
    const { deps } = await makeNode();
    copyNodeTo(deps, `${HOME}/inner`);
    await assertStopped(deps, `${HOME}/inner`, `the factory list has no entry for ${HOME}/inner`);
  });

  it('stops with the same exit code when the yes flag is set, because a schema 2 folder is never registered by upgrade', async () => {
    const { deps } = await makeNode();
    deps.seedDir('/w/repo/.git');
    copyNodeTo(deps, '/w/repo/factory');
    const error = refusal(await runUpgrade(deps, { home: '/w/repo/factory', dryRun: false, overwrite: [], yes: true }, currentSpec));
    expect(error.kind).toBe('safety');
    expect(error.hint).toBe('Run "factory init" in the factory folder /w/repo/factory.');
  });

  it('still upgrades the factory folder that init registered, next to the copies', async () => {
    const { deps } = await makeNode();
    copyNodeTo(deps, '/w/repo/factory');
    expect(success(await upgrade(deps, currentSpec, { dryRun: true })).lines.at(-1)?.text).toBe('Nothing to upgrade.');
  });
});

describe('upgrade: the setup text', () => {
  const SETUP = `${HOME}/setup/coordinator.md`;
  const SETUP_WORKER = `${HOME}/setup/roles/worker.md`;
  const blockBody = (file: string, name: string): string => {
    const start = file.indexOf(`<!-- factory:begin ${name} `);
    const end = file.indexOf(`<!-- factory:end ${name} -->`);
    return start < 0 || end < 0 ? '' : file.slice(file.indexOf('\n', start) + 1, end).trimEnd();
  };
  /** The owner accepts the setup text as it is now: the files that are there and not empty. */
  const accept = (deps: FakeDeps): Promise<void> =>
    acceptFiles(
      deps,
      HOME,
      'demo',
      ['setup/coordinator.md', 'setup/roles/worker.md'].filter((path) => deps.files.has(`${HOME}/${path}`)),
    );

  it('renders a changed setup file again into coordinator/CLAUDE.md, after the core blocks, and keeps the core blocks as they are', async () => {
    const { deps } = await makeNode();
    const before = text(deps, CLAUDE);
    deps.files.set(SETUP, 'My shared rules.\nSecond rule.\n');
    await accept(deps);
    const output = success(await upgrade(deps));
    const after = text(deps, CLAUDE);
    expect(blockBody(after, 'setup')).toBe('My shared rules.\nSecond rule.');
    expect(after.indexOf('<!-- factory:begin setup')).toBeGreaterThan(after.indexOf('<!-- factory:end safety -->'));
    expect(blockBody(after, 'coordinator')).toBe(blockBody(before, 'coordinator'));
    expect(blockBody(after, 'safety')).toBe(blockBody(before, 'safety'));
    expect(lineTexts(output)).toContain('block setup: render the text again, because the package or a setting changed it');
    expect(output.json).toMatchObject({ changed: true });
  });

  it('renders a changed worker text into the worker file', async () => {
    const { deps } = await makeNode();
    deps.files.set(SETUP_WORKER, 'Every worker keeps notes.\n');
    await accept(deps);
    success(await upgrade(deps));
    expect(blockBody(text(deps, WORKER), 'setup-worker')).toBe('Every worker keeps notes.');
    expect(text(deps, WORKER)).toContain('factory:begin worker v');
  });

  it('shows the render in a dry run and changes no file', async () => {
    const { deps } = await makeNode();
    deps.files.set(SETUP, 'Dry rules.\n');
    await accept(deps);
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain('block setup: render the text again, because the package or a setting changed it');
    expect(snapshot(deps)).toEqual(before);
  });

  it('keeps the text of the person around the blocks', async () => {
    const { deps } = await makeNode();
    deps.files.set(CLAUDE, `My own rules.\n\n${text(deps, CLAUDE)}\nMore of mine.\n`);
    deps.files.set(SETUP, 'Changed.\n');
    await accept(deps);
    success(await upgrade(deps));
    expect(text(deps, CLAUDE).startsWith('My own rules.\n')).toBe(true);
    expect(text(deps, CLAUDE).endsWith('\nMore of mine.\n')).toBe(true);
  });

  it('adds the setup block to a file that has none, without the overwrite flag', async () => {
    const { deps } = await makeNode();
    const claude = text(deps, CLAUDE);
    deps.files.set(CLAUDE, claude.slice(0, claude.indexOf('<!-- factory:begin setup')));
    const output = success(await upgrade(deps));
    expect(lineTexts(output)).toContain(`block setup: add version ${versionOf('setup')}`);
    expect(text(deps, CLAUDE)).toContain('<!-- factory:begin setup v');
    expect(output.warnings).toEqual([]);
  });

  it('adds the block when the setup file is new, and renders no block while the file is absent or empty', async () => {
    const absent = await makeNode();
    absent.deps.files.delete(SETUP);
    const claude = text(absent.deps, CLAUDE);
    absent.deps.files.set(CLAUDE, claude.slice(0, claude.indexOf('<!-- factory:begin setup')));
    await accept(absent.deps);
    const none = success(await upgrade(absent.deps));
    expect(lineTexts(none).filter((line) => line.startsWith('block setup'))).toEqual(['block setup-worker: version 1 is current']);
    expect(text(absent.deps, CLAUDE)).not.toContain('factory:begin setup');

    const empty = await makeNode();
    empty.deps.files.set(SETUP, '\n  \n');
    const emptyClaude = text(empty.deps, CLAUDE);
    empty.deps.files.set(CLAUDE, emptyClaude.slice(0, emptyClaude.indexOf('<!-- factory:begin setup')));
    await accept(empty.deps);
    success(await upgrade(empty.deps));
    expect(text(empty.deps, CLAUDE)).not.toContain('factory:begin setup');
  });

  it('exits 1 with a remedy line for a setup file that holds a block marker, and writes nothing', async () => {
    const { deps } = await makeNode();
    deps.files.set(SETUP, 'Fine.\n<!-- factory:begin safety v2 sha256=abc -->\n');
    const before = wholeState(deps);
    for (const dryRun of [false, true]) {
      const error = refusal(await upgrade(deps, currentSpec, { dryRun }));
      expect(error.kind).toBe('failure');
      expect(error.message).toBe('setup/coordinator.md holds a line that starts a managed block');
      expect(error.hint).toBe('Remove the marker lines from setup/coordinator.md, then run "factory doctor" again.');
    }
    expect(wholeState(deps)).toEqual(before);
  });

  it('exits 1 for a setup file over the size bound, and for a file with a control character', async () => {
    const { deps } = await makeNode();
    deps.files.set(SETUP, 'x'.repeat(65_537));
    expect(refusal(await upgrade(deps)).message).toBe('setup/coordinator.md is larger than 65536 bytes');
    deps.files.set(SETUP, 'a\u0000b');
    expect(refusal(await upgrade(deps)).message).toBe(
      'setup/coordinator.md is not plain text: it holds a control character or a hidden character',
    );
  });

  it('puts back an edited setup block with no flag and no warning, and keeps the edit in a backup file', async () => {
    const { deps } = await makeNode();
    deps.files.set(CLAUDE, text(deps, CLAUDE).replace('Write your own text', 'Changed by hand'));
    const output = success(await upgrade(deps));
    expect(output.warnings).toEqual([]);
    expect(text(deps, CLAUDE)).not.toContain('Changed by hand');
    expect(text(deps, CLAUDE)).toContain('Write your own text');
    expect(text(deps, `${HOME}/.factory/backups/2030-01-02T03-04-05-678Z-block-setup.md`)).toContain('Changed by hand');
  });

  it('has nothing to do the second time', async () => {
    const { deps } = await makeNode();
    deps.files.set(SETUP, 'Once.\n');
    await accept(deps);
    success(await upgrade(deps));
    await deps.fs.remove(`${HOME}/.factory/backups`);
    const second = success(await upgrade(deps));
    expect(second.lines.at(-1)?.text).toBe('Nothing to upgrade.');
  });
});

describe('upgrade: the setup text needs the owner', () => {
  const SETUP = `${HOME}/setup/coordinator.md`;
  const ACCEPT_COMMAND = 'Run "factory start" or "factory upgrade" in a terminal window outside a factory session.';
  const INIT_COMMAND = 'Run "factory init" in a terminal window and accept the files.';
  const blockBody = (file: string, name: string): string => {
    const start = file.indexOf(`<!-- factory:begin ${name} `);
    const end = file.indexOf(`<!-- factory:end ${name} -->`);
    return start < 0 || end < 0 ? '' : file.slice(file.indexOf('\n', start) + 1, end).trimEnd();
  };

  /** A node that init made, whose setup text a pull changed afterwards. */
  const changedNode = async (): Promise<Node> => {
    const made = await makeNode();
    made.deps.files.set(SETUP, 'Second rules.\n');
    return made;
  };

  /** The same deps with a person at a terminal window who gives this answer, and every question in `deps.prompts`. */
  const asking = (deps: FakeDeps, answer: string, extra: Partial<FakeDeps> = {}): FakeDeps => ({
    ...deps,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    prompt: async (question: string) => {
      deps.prompts.push(question);
      return ok(answer);
    },
    ...extra,
  });

  const storeOf = (deps: FakeDeps): string => text(deps, ACCEPTANCES);
  const hashesOf = (deps: FakeDeps): string[] =>
    (JSON.parse(storeOf(deps) || '{"acceptances":[]}') as { acceptances: { hash: string }[] }).acceptances.map((record) => record.hash);

  /** A run that must stop before any write: exit 4, one remedy line, no question, and no file or record changed. */
  const stoppedBeforeAnyWrite = async (
    deps: FakeDeps,
    run: FakeDeps,
    hint: string,
    options: { dryRun?: boolean; yes?: boolean } = {},
  ): Promise<void> => {
    const before = wholeState(deps);
    const error = refusal(await upgrade(run, currentSpec, options));
    expect(error.kind).toBe('safety');
    expect(error.hint).toBe(hint);
    expect(error.hint).not.toContain('\n');
    expect(deps.prompts).toEqual([]);
    expect(wholeState(deps)).toEqual(before);
    expect([...deps.files.keys()].some((file) => file.includes('/backups/'))).toBe(false);
  };

  describe('a change after an older acceptance', () => {
    it('shows the old and the new hash and the change on a terminal window, records the new hash after a yes and renders the text', async () => {
      const { deps } = await changedNode();
      const [oldHash] = hashesOf(deps);
      const output = success(await upgrade(asking(deps, 'y')));
      expect(deps.prompts).toHaveLength(1);
      const question = deps.prompts[0] ?? '';
      expect(question).toContain('Changed files:\n  setup/coordinator.md');
      expect(question).toContain('Second rules.');
      expect(question).toContain(`Hash of the files that you accepted before: ${oldHash}`);
      expect(hashesOf(deps)).toHaveLength(1);
      expect(hashesOf(deps)[0]).not.toBe(oldHash);
      expect(question).toContain(`Hash of all files: ${hashesOf(deps)[0]}`);
      expect(blockBody(text(deps, CLAUDE), 'setup')).toBe('Second rules.');
      expect(output.json).toMatchObject({ changed: true });
    });

    it('counts the acceptance as saved when only its lock file stays: the run goes on, renders the text and warns with the lock file', async () => {
      const { deps } = await changedNode();
      const [oldHash] = hashesOf(deps);
      const output = success(await upgrade(withFailingRemoves(asking(deps, 'y'), (path) => path === `${ACCEPTANCES}.lock`)));
      expect(hashesOf(deps)).toHaveLength(1);
      expect(hashesOf(deps)[0]).not.toBe(oldHash);
      expect(blockBody(text(deps, CLAUDE), 'setup')).toBe('Second rules.');
      expect(output.warnings.join('\n')).toContain(`${ACCEPTANCES}.lock`);
      expect(output.warnings.join('\n')).not.toContain('was not written');
    });

    it('renders the text from the bytes that it hashed, also when the file changes while the owner reads', async () => {
      const { deps } = await changedNode();
      const run = asking(deps, 'y', {
        prompt: async (question: string) => {
          deps.prompts.push(question);
          deps.files.set(SETUP, 'Third rules.\n');
          return ok('y');
        },
      });
      success(await upgrade(run));
      expect(blockBody(text(deps, CLAUDE), 'setup')).toBe('Second rules.');
    });

    it('asks no more once the owner accepted the change', async () => {
      const { deps } = await changedNode();
      success(await upgrade(asking(deps, 'y')));
      deps.prompts.length = 0;
      await deps.fs.remove(`${HOME}/.factory/backups`);
      expect(success(await upgrade(asking(deps, 'y'))).lines.at(-1)?.text).toBe('Nothing to upgrade.');
      expect(deps.prompts).toEqual([]);
    });

    it.each(['n', ''])('stops with exit 4 and one remedy line after the answer "%s", before any write', async (answer) => {
      const { deps } = await changedNode();
      const before = wholeState(deps);
      const error = refusal(await upgrade(asking(deps, answer)));
      expect(error.kind).toBe('safety');
      expect(error.hint).toBe(ACCEPT_COMMAND);
      expect(deps.prompts).toHaveLength(1);
      expect(wholeState(deps)).toEqual(before);
    });

    it('asks nothing in a factory session, also with yes, and writes no record', async () => {
      const { deps } = await changedNode();
      const run = asking(deps, 'y', { env: { ...deps.env, [env.session]: 'demo' } });
      for (const yes of [true, false]) await stoppedBeforeAnyWrite(deps, run, ACCEPT_COMMAND, { yes });
    });

    it('asks nothing in a dry run, writes no record and names the accept command', async () => {
      const { deps } = await changedNode();
      await stoppedBeforeAnyWrite(deps, asking(deps, 'y'), ACCEPT_COMMAND, { dryRun: true });
    });

    it('stops before any write with no terminal window, also with yes', async () => {
      const { deps } = await changedNode();
      for (const yes of [true, false]) await stoppedBeforeAnyWrite(deps, deps, ACCEPT_COMMAND, { yes });
    });

    it.each([
      ['a terminal window for input and none for output', { stdoutIsTTY: false }],
      ['a terminal window for output and none for input', { stdinIsTTY: false }],
    ])('shows no prompt with %s and writes no record', async (_name, window) => {
      const { deps } = await changedNode();
      await stoppedBeforeAnyWrite(deps, asking(deps, 'y', window), ACCEPT_COMMAND);
    });

    it('stops before any plan when a dry run meets a change, so the dry run reports what the real run refuses', async () => {
      const { deps } = await changedNode();
      deps.files.set(LOCAL, text(deps, LOCAL).replace('typed by', 'sent by'));
      await stoppedBeforeAnyWrite(deps, deps, ACCEPT_COMMAND, { dryRun: true });
    });
  });

  describe('no acceptance at all', () => {
    it.each([
      ['no terminal window', (deps: FakeDeps) => deps, {}],
      ['no terminal window and yes', (deps: FakeDeps) => deps, { yes: true }],
      ['a terminal window and a yes', (deps: FakeDeps) => asking(deps, 'y'), {}],
      ['a dry run', (deps: FakeDeps) => asking(deps, 'y'), { dryRun: true }],
    ])('exits 4 and names init in a terminal window, with %s, and writes no acceptance', async (_name, window, options) => {
      const { deps } = await makeNode();
      await deps.fs.remove(ACCEPTANCES);
      await stoppedBeforeAnyWrite(deps, window(deps), INIT_COMMAND, options);
      expect(deps.files.has(ACCEPTANCES)).toBe(false);
    });
  });

  describe('a subject that needs no acceptance', () => {
    it('changes nothing about a node whose setup text is accepted as it is', async () => {
      const { deps } = await makeNode();
      expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
      expect(deps.prompts).toEqual([]);
    });

    it('runs for a node with no setup file, and asks nothing', async () => {
      const { deps } = await makeNode();
      await deps.fs.remove(SETUP);
      await deps.fs.remove(`${HOME}/setup/roles/worker.md`);
      await deps.fs.remove(ACCEPTANCES);
      expect(success(await upgrade(asking(deps, 'y'), currentSpec, { dryRun: true })).lines.at(-1)?.text).toBe('Nothing to upgrade.');
      expect(deps.prompts).toEqual([]);
    });
  });

  describe('a root that came from another machine', () => {
    const FILE = 'scripts/run.sh';

    /** A node that the list holds as received, whose git repo tracks a script, and whose script the owner accepted. */
    const receivedNode = async (): Promise<Node> => {
      const made = await makeNode();
      const { deps } = made;
      const index = parseJsonText(text(deps, INDEX));
      const homes = index.ok ? (index.value as { homes: object[] }).homes : [];
      deps.seed(INDEX, JSON.stringify({ schema: 1, homes: homes.map((entry) => ({ ...entry, origin: 'received' })) }));
      deps.seed(`${HOME}/${FILE}`, 'echo one\n');
      await acceptFiles(deps, HOME, 'demo', [FILE, 'setup/coordinator.md', 'setup/roles/worker.md']);
      return made;
    };

    /** The same deps, with a git that lists the tracked files of the root. */
    const tracking = (deps: FakeDeps, tracked: readonly string[]): FakeDeps => {
      const git = gitHandler({ repos: { [HOME]: {} }, tracked: { [HOME]: tracked } });
      return {
        ...deps,
        run: async (command, args, options) =>
          args[0] === '-C' && args[1] === HOME && (args[2] === 'ls-files' || args[2] === 'rev-parse')
            ? git.handler({ command, args, cwd: options?.cwd })
            : deps.run(command, args, options),
      };
    };

    const TRACKED = [FILE, 'setup/coordinator.md', 'setup/roles/worker.md', 'factory.yaml'];

    it('upgrades when the owner accepted every file that git tracks', async () => {
      const { deps } = await receivedNode();
      expect(success(await upgrade(tracking(deps, TRACKED))).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    });

    it('stops before any write when a listed file changed and no terminal window can ask, and names the accept command', async () => {
      const { deps } = await receivedNode();
      deps.seed(`${HOME}/${FILE}`, 'echo two\n');
      await stoppedBeforeAnyWrite(deps, tracking(deps, TRACKED), ACCEPT_COMMAND);
    });

    it('asks on a terminal window when a listed file changed, and records the new hash after a yes', async () => {
      const { deps } = await receivedNode();
      deps.seed(`${HOME}/${FILE}`, 'echo two\n');
      const [before] = hashesOf(deps);
      success(await upgrade(asking(tracking(deps, TRACKED), 'y')));
      expect(deps.prompts[0]).toContain(`Changed files:\n  ${FILE}`);
      expect(hashesOf(deps)[0]).not.toBe(before);
    });

    it.each(guardStatesOf(guardIds.folderTrust))('in a received folder, stops when the root is not the top of a git work tree only while folder trust counts as on: %s', async (_state, setup, on) => {
      const { deps } = await receivedNode();
      const off = setup.off ?? [];
      if (off.length > 0) deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify(Object.fromEntries(off.map((id) => [id, 'off'])))}\n`);
      if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));
      const noWorkTree: FakeDeps = {
        ...deps,
        run: async (command, args, options) =>
          args[0] === '-C' && args[1] === HOME && args[2] === 'rev-parse' ? exited(128, '', 'fatal: not a git repository\n') : deps.run(command, args, options),
      };
      const sink = captureSink();
      expect(await runCli(['upgrade', '--home', HOME], noWorkTree, sink), sink.errors.join('')).toBe(on ? 4 : 0);
      expect(sink.errors.join('').includes('not the top folder of a git work tree')).toBe(on);
    });

    it('keeps the stop for a failed git read when folder trust is off', async () => {
      const { deps } = await receivedNode();
      deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: {${guardIds.folderTrust}: off}\n`);
      deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.folderTrust], deps.now()));
      const sink = captureSink();
      const code = await runCli(['upgrade', '--home', HOME], { ...deps,
        run: (command, args, options) => args[1] === HOME && args.includes('--is-inside-work-tree')
          ? Promise.resolve(exited(128, '', 'read failed')) : deps.run(command, args, options),
      }, sink);
      expect(code).toBe(4);
      expect(sink.errors.join('')).toContain('cannot list the files');
    });

    it('stops with the same remedy when git can not list the files of a root from another machine', async () => {
      const { deps } = await receivedNode();
      const noGit: FakeDeps = {
        ...deps,
        run: async (command, args, options) =>
          args[0] === '-C' && args[1] === HOME && (args[2] === 'ls-files' || args[2] === 'rev-parse')
            ? exited(128, '', 'fatal: not a git repository\n')
            : deps.run(command, args, options),
      };
      const error = refusal(await upgrade(noGit));
      expect(error.kind).toBe('safety');
      expect(error.message).toContain('not the top folder of a git work tree');
    });
  });
});

describe('upgrade: render a changed block again', () => {
  const prefixLine = (claude: string): string => claude.split('\n').find((line) => line.startsWith('- The owner prefix is')) ?? '';

  it('renders the intact safety block again after a change of the prefix in the local file, and keeps the block version', async () => {
    const { deps } = await makeNode();
    const before = text(deps, CLAUDE);
    expect(prefixLine(before)).toContain('typed by');
    deps.files.set(LOCAL, text(deps, LOCAL).replace('typed by', 'sent by'));
    const output = success(await upgrade(deps));
    const after = text(deps, CLAUDE);
    expect(prefixLine(after)).toContain('sent by');
    expect(prefixLine(after)).not.toContain('typed by');
    expect(lineTexts(output)).toContain('block safety: render the text again, because the package or a setting changed it');
    expect(after).toContain(`<!-- factory:begin safety v${versionOf('safety')} sha256=`);
    const statuses = await inspectBlocks(deps, HOME, layer1Blocks);
    expect(statuses.find((status) => status.template.name === 'safety')?.kind).toBe('intact');
  });

  it('renders both context blocks again after a change of a context limit in the shared file', async () => {
    const { deps } = await makeNode();
    for (const path of [CLAUDE, WORKER]) expect(text(deps, path)).toContain('At the 25% trigger');
    edit(deps, CONFIG, 'context_prepare_pct: 25', 'context_prepare_pct: 30');
    const before = text(deps, CONFIG);

    const output = success(await upgrade(deps));

    expect(text(deps, CONFIG)).toBe(before);
    for (const path of [CLAUDE, WORKER]) {
      expect(text(deps, path)).toContain('At the 30% trigger');
      expect(text(deps, path)).toContain('At the 40% cap');
    }
    expect(lineTexts(output)).toEqual(expect.arrayContaining([
      'block context: render the text again, because the package or a setting changed it',
      'block worker-context: render the text again, because the package or a setting changed it',
    ]));
  });

  it('keeps owner text without a warning while it renders the safety block again', async () => {
    const { deps } = await makeNode();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    deps.files.set(LOCAL, text(deps, LOCAL).replace('typed by', 'sent by'));
    const output = success(await upgrade(deps));
    expect(text(deps, CLAUDE)).toContain('Do as you like.');
    expect(prefixLine(text(deps, CLAUDE))).toContain('sent by');
    expect(output.warnings).toEqual([]);
  });

  it('stops for an edited safety block after a change of the prefix, and changes nothing', async () => {
    const { deps } = await makeNode();
    const claude = text(deps, CLAUDE);
    const start = claude.indexOf('<!-- factory:begin safety');
    deps.files.set(CLAUDE, `${claude.slice(0, start)}${claude.slice(start).replace(/\n([^<\n][^\n]*)\n/, '\nEdited safety line.\n')}`);
    deps.files.set(LOCAL, text(deps, LOCAL).replace('typed by', 'sent by'));
    const before = snapshot(deps);
    expect(refusal(await upgrade(deps)).kind).toBe('safety');
    expect(snapshot(deps)).toEqual(before);
  });

  it('renders nothing again when nothing changed, and changes no file', async () => {
    const { deps } = await makeNode();
    const before = snapshot(deps);
    const output = success(await upgrade(deps));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(snapshot(deps)).toEqual(before);
  });

  it('renders a block again once, so the second run has nothing to do', async () => {
    const { deps } = await makeNode();
    deps.files.set(LOCAL, text(deps, LOCAL).replace('typed by', 'sent by'));
    success(await upgrade(deps));
    await deps.fs.remove(`${HOME}/.factory/backups`);
    expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
  });
});

describe('upgrade: older role and safety blocks', () => {
  /** Put an earlier version of the block `name` into the file, with a text of its own, and record that version. */
  const makeOlder = (deps: FakeDeps, path: string, name: string, version: number): void => {
    const parsed = parseBlocks(text(deps, path));
    const block = parsed.ok ? parsed.value.find((candidate) => candidate.name === name) : undefined;
    const rendered = renderBlock({ name, version, body: `The ${name} text of an earlier version.` });
    expect(block).toBeDefined();
    expect(rendered.ok).toBe(true);
    if (block === undefined || !rendered.ok) return;
    deps.files.set(path, replaceBlock(text(deps, path), block, rendered.value));
    edit(deps, NODE_JSON, `"${name}": ${versionOf(name)}`, `"${name}": ${version}`);
  };

  const earlierNode = async (): Promise<FakeDeps> => {
    const { deps } = await makeNode();
    makeOlder(deps, WORKER, 'worker', 7);
    makeOlder(deps, CLAUDE, 'coordinator', 11);
    makeOlder(deps, CLAUDE, 'safety', 2);
    for (const [path, name] of [[CLAUDE, 'context'], [WORKER, 'worker-context']] as const) {
      cutBlock(deps, path, name);
      edit(deps, NODE_JSON, `    "${name}": 1,\n`, '');
    }
    edit(deps, CONFIG, 'context_prepare_pct: 25', 'context_prepare_pct: 30');
    return deps;
  };

  const changes = [
    'block coordinator: version 11 to 13',
    'block safety: version 2 to 3',
    'block context: add version 1',
    'block worker: version 7 to 8',
    'block worker-context: add version 1',
  ];

  it('adds the context blocks and updates the earlier versions so doctor reports all blocks intact', async () => {
    const deps = await earlierNode();
    const config = text(deps, CONFIG);
    const before = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(before).toMatchObject({ level: 'warn' });
    expect(before.text).toContain('safety (out of date');
    expect(before.text).toContain('context (missing');
    expect(before.text).toContain('worker-context (missing');
    expect(before.text).toContain('Run "factory upgrade".');

    const output = success(await upgrade(deps));

    expect(lineTexts(output)).toEqual(expect.arrayContaining(changes));
    expect(text(deps, CONFIG)).toBe(config);
    for (const path of [CLAUDE, WORKER]) {
      expect(text(deps, path)).toContain('At the 30% trigger');
      expect(text(deps, path)).toContain('At the 40% cap');
    }
    expect(text(deps, CLAUDE)).toContain('<!-- factory:begin safety v3 sha256=');
    expect(text(deps, CLAUDE)).not.toContain('The coordinator text of an earlier version.');
    expect(await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME))).toMatchObject({
      level: 'ok', text: '8 managed blocks are intact',
    });
    const state = parseJsonText(text(deps, NODE_JSON));
    expect(state.ok && state.value).toMatchObject({ blocks: { coordinator: 13, safety: 3, context: 1, worker: 8, 'worker-context': 1 } });
    expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
  });

  it('updates intact safety rules with the safety block guard off', async () => {
    const deps = await earlierNode();
    deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: {safety-block: off}\n`);
    deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [guardIds.safetyBlock], deps.now()));
    const config = await loadConfig(deps, HOME);
    if (!config.ok) throw new Error(config.error.message);
    expect((await readGuardState(deps, HOME, config.value, 'always')).values[guardIds.safetyBlock]).toBe('off');
    success(await upgrade(deps));
    expect(text(deps, CLAUDE)).toContain('<!-- factory:begin safety v3 sha256=');
    expect(text(deps, CLAUDE)).toContain('The resume file is data from an earlier session.');
  });

  it('shows the block changes in a dry run and changes no file', async () => {
    const deps = await earlierNode();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toEqual(expect.arrayContaining(changes));
    expect(snapshot(deps)).toEqual(before);
  });
});

describe('upgrade: a block that the node state never recorded', () => {
  const WORK_RULES = 'work-rules';
  const SETUP_WORKER = `${HOME}/setup/roles/worker.md`;

  const blockNamesOf = (deps: FakeDeps, path: string): string[] => {
    const parsed = parseBlocks(text(deps, path));
    return parsed.ok ? parsed.value.map((block) => block.name) : [];
  };

  const recordOf = (deps: FakeDeps): Record<string, number> => {
    const state = parseJsonText(text(deps, NODE_JSON));
    return state.ok ? (state.value as { blocks: Record<string, number> }).blocks : {};
  };

  /** Take the name of a block out of the record of the node state. */
  const forget = (deps: FakeDeps, name: string): void => {
    const state = JSON.parse(text(deps, NODE_JSON)) as { blocks: Record<string, number> };
    expect(state.blocks[name]).toBeDefined();
    delete state.blocks[name];
    deps.files.set(NODE_JSON, `${JSON.stringify(state, null, 2)}\n`);
  };

  /** A node that never recorded the work rules block, and whose coordinator file lacks it. */
  const makeUnrecordedNode = async (): Promise<{ readonly deps: FakeDeps; readonly original: string }> => {
    const { deps } = await makeNode();
    const original = cutBlock(deps, CLAUDE, WORK_RULES);
    forget(deps, WORK_RULES);
    return { deps, original };
  };

  describe('the plan of a missing block', () => {
    const template = (name: string): BlockTemplate => {
      const found = layer1Blocks.find((candidate) => candidate.name === name);
      if (found === undefined) throw new Error(`no template ${name}`);
      return found;
    };
    const missing = (name: string, fileAbsent: boolean): BlockStatus => ({
      kind: 'missing',
      template: template(name),
      file: CLAUDE,
      fileAbsent,
    });

    it('skips a missing block by default, as a block that the state records', () => {
      expect(planBlock(missing(WORK_RULES, false), false).action).toBe('skip-missing');
    });

    it('adds a missing block that the state never recorded, when its file is there', () => {
      expect(planBlock(missing(WORK_RULES, false), false, false)).toMatchObject({ action: 'add', from: null });
    });

    it('skips a missing block that the state never recorded, when its file is not there', () => {
      expect(planBlock(missing(WORK_RULES, true), false, false).action).toBe('skip-missing');
    });

    it('skips a missing block that the state records, also when its file is there', () => {
      expect(planBlock(missing(WORK_RULES, false), false, true).action).toBe('skip-missing');
    });

    it('adds a missing setup block to a file that is there, whether or not the state records it', () => {
      expect(planBlock(missing('setup', false), false, true).action).toBe('add');
      expect(planBlock(missing('setup', false), false, false).action).toBe('add');
    });

    it('skips a missing safety block that the state never recorded, also when its file is there', () => {
      expect(planBlock(missing('safety', false), false, false).action).toBe('skip-missing');
    });

    it('adds a missing safety block when the owner names it', () => {
      expect(planBlock(missing('safety', false), true, false).action).toBe('add');
      expect(planBlock(missing('safety', true), true, true).action).toBe('add');
    });
  });

  describe('the recorded names', () => {
    const renames = [{ from: 'coordinator', to: 'manager' }];

    it('are the keys of the blocks map of the state', () => {
      expect(recordedBlockNames({ blocks: { safety: 2, worker: 5 } }, [])).toEqual(new Set(['safety', 'worker']));
    });

    it('hold the new name of a block when the map holds its old name', () => {
      expect(recordedBlockNames({ blocks: { coordinator: 6 } }, renames)).toEqual(new Set(['coordinator', 'manager']));
      expect(recordedBlockNames({ blocks: { safety: 2 } }, renames)).toEqual(new Set(['safety']));
    });

    it.each([
      ['a state with no blocks map', { schema_version: 2 }],
      ['a blocks map that is a list', { blocks: ['safety'] }],
      ['a blocks map that is text', { blocks: 'safety' }],
      ['a blocks map that is null', { blocks: null }],
      ['a state that is not a mapping', 'text'],
    ])('are unknown for %s', (_name, raw) => {
      expect(recordedBlockNames(raw, renames)).toBeNull();
    });
  });

  it('adds the block before the setup block, records its version, and then has nothing left to do', async () => {
    const { deps, original } = await makeUnrecordedNode();
    const output = success(await upgrade(deps));
    expect(lineTexts(output)).toContain(`block ${WORK_RULES}: add version ${versionOf(WORK_RULES)}`);
    expect(output.warnings).toEqual([]);
    expect(blockNamesOf(deps, CLAUDE)).toEqual(['coordinator', 'safety', 'context', WORK_RULES, 'setup']);
    expect(text(deps, CLAUDE)).toContain(original);
    expect(recordOf(deps)).toMatchObject({ [WORK_RULES]: versionOf(WORK_RULES) });
    await deps.fs.remove(`${HOME}/.factory/backups`);
    expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
  });

  it('keeps the text of the owner around the added block', async () => {
    const { deps } = await makeUnrecordedNode();
    deps.files.set(CLAUDE, `My own rules.\n\n${text(deps, CLAUDE)}\nMore of mine.\n`);
    success(await upgrade(deps));
    const after = text(deps, CLAUDE);
    expect(after.startsWith('My own rules.\n\n<!-- factory:begin coordinator')).toBe(true);
    expect(after.endsWith('<!-- factory:end setup -->\n\nMore of mine.\n')).toBe(true);
    expect(blockNamesOf(deps, CLAUDE)).toEqual(['coordinator', 'safety', 'context', WORK_RULES, 'setup']);
  });

  it('puts the added block before a setup block that the same run adds', async () => {
    const { deps } = await makeUnrecordedNode();
    cutBlock(deps, CLAUDE, 'setup');
    const output = success(await upgrade(deps));
    expect(lineTexts(output)).toEqual(
      expect.arrayContaining([`block ${WORK_RULES}: add version ${versionOf(WORK_RULES)}`, `block setup: add version ${versionOf('setup')}`]),
    );
    expect(blockNamesOf(deps, CLAUDE)).toEqual(['coordinator', 'safety', 'context', WORK_RULES, 'setup']);
  });

  it('keeps a block that the state records but the file lacks, with a warning', async () => {
    const { deps } = await makeNode();
    cutBlock(deps, CLAUDE, WORK_RULES);
    const before = snapshot(deps);
    const output = success(await upgrade(deps));
    expect(output.warnings).toEqual([`block ${WORK_RULES} is missing. Run "factory upgrade --overwrite ${WORK_RULES}" to add it.`]);
    expect(output.json).toMatchObject({
      changed: false,
      blocks: expect.arrayContaining([{ name: WORK_RULES, action: 'skip-missing', from: null, to: versionOf(WORK_RULES), renamedFrom: null }]),
    });
    expect(snapshot(deps)).toEqual(before);
  });

  describe('a safety block that the file lacks and the state never recorded', () => {
    const makeUnrecordedSafetyNode = async (): Promise<FakeDeps> => {
      const { deps } = await makeNode();
      cutBlock(deps, CLAUDE, 'safety');
      forget(deps, 'safety');
      return deps;
    };
    const warning = 'block safety is missing. Run "factory upgrade --overwrite safety" to add it.';

    it('stays missing on a plain upgrade, with a warning that names the overwrite command', async () => {
      const deps = await makeUnrecordedSafetyNode();
      const before = snapshot(deps);
      const output = success(await upgrade(deps));
      expect(output.warnings).toEqual([warning]);
      expect(snapshot(deps)).toEqual(before);
    });

    it('stays missing on a plain upgrade in a session', async () => {
      const deps = await makeUnrecordedSafetyNode();
      const before = text(deps, CLAUDE);
      const inSession = { ...deps, env: { ...deps.env, FACTORY_SESSION: 'demo' } };
      const output = success(await upgrade(inSession));
      expect(output.warnings).toEqual([warning]);
      expect(text(deps, CLAUDE)).toBe(before);
    });

    it('is added when the owner names it', async () => {
      const deps = await makeUnrecordedSafetyNode();
      const output = success(await upgrade(deps, currentSpec, { overwrite: ['safety'] }));
      expect(lineTexts(output)).toContain(`block safety: add version ${versionOf('safety')}`);
      expect(blockNamesOf(deps, CLAUDE)).toContain('safety');
    });
  });

  describe('a block that got a new name', () => {
    /** The owner changed the layer by hand, so the manager block takes the place of the coordinator block. */
    const makeLayer2Node = async (): Promise<FakeDeps> => {
      const { deps } = await makeNode();
      edit(deps, CONFIG, 'layer: 1', 'layer: 2');
      return deps;
    };

    it('stays missing when the owner removed it and the state records its old name', async () => {
      const deps = await makeLayer2Node();
      cutBlock(deps, CLAUDE, 'coordinator');
      const before = text(deps, CLAUDE);
      const output = success(await upgrade(deps));
      expect(output.warnings).toEqual(['block manager is missing. Run "factory upgrade --overwrite manager" to add it.']);
      expect(text(deps, CLAUDE)).toBe(before);
      expect(recordOf(deps)).not.toHaveProperty('manager');
    });

    it('is added when the state records neither its name nor its old name', async () => {
      const deps = await makeLayer2Node();
      cutBlock(deps, CLAUDE, 'coordinator');
      forget(deps, 'coordinator');
      const output = success(await upgrade(deps));
      expect(lineTexts(output)).toContain(`block manager: add version ${managerVersion}`);
      expect(blockNamesOf(deps, CLAUDE)).toEqual(['safety', WORK_RULES, 'context', 'manager', 'setup']);
      expect(recordOf(deps)).toMatchObject({ manager: managerVersion });
    });
  });

  it('shows the add in a dry run, and writes nothing', async () => {
    const { deps } = await makeUnrecordedNode();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
    expect(lineTexts(output)).toContain(`block ${WORK_RULES}: add version ${versionOf(WORK_RULES)}`);
    expect(output.json).toMatchObject({
      dryRun: true,
      changed: true,
      blocks: expect.arrayContaining([{ name: WORK_RULES, action: 'add', from: null, to: versionOf(WORK_RULES), renamedFrom: null }]),
    });
    expect(snapshot(deps)).toEqual(before);
  });

  describe('a state with no usable map of the blocks', () => {
    /** A state of the next schema whose migration leaves the blocks as `blocks` says, or leaves no blocks key. */
    const stateWithBlocks = (blocks: readonly unknown[]): UpgradeFile => {
      const schema = z.looseObject({ schema_version: z.literal(S + 1) });
      const migration: Migration = {
        from: S,
        to: S + 1,
        apply: () => ok({ schema_version: S + 1, created_with: '0.1.0', ...(blocks.length === 0 ? {} : { blocks: blocks[0] }) }),
      };
      return {
        spec: { file: '.factory/node.json', key: 'schema_version', supported: S + 1, schema },
        parse: parseJsonText,
        migrations: [migration],
        finish: finisher(schema, jsonText),
      };
    };

    it.each([
      ['no blocks map', []],
      ['a blocks map that is a list', [['work-rules']]],
    ])('counts every block as recorded for %s', async (_name, blocks) => {
      const { deps } = await makeNode();
      cutBlock(deps, CLAUDE, WORK_RULES);
      const before = text(deps, CLAUDE);
      const output = success(await upgrade(deps, { ...currentSpec, state: stateWithBlocks(blocks) }));
      expect(output.warnings).toEqual([`block ${WORK_RULES} is missing. Run "factory upgrade --overwrite ${WORK_RULES}" to add it.`]);
      expect(text(deps, CLAUDE)).toBe(before);
    });
  });

  describe('the cap of the role text', () => {
    const FREE =
      roleText.maxChars - composeRoleText(layer1Blocks.filter(({ target, name }) => target === 'workerFile' && name !== 'setup-worker')).length - roleText.joiner.length;
    const warningFor = (size: number): string =>
      `${roleText.tooLargeText(size, 'characters')}. ${roleText.remedies.shorten(FREE, 'factory upgrade')}`;

    /** The owner accepts a worker setup text of this many characters. */
    const acceptWorkerText = async (deps: FakeDeps, length: number): Promise<void> => {
      deps.files.set(SETUP_WORKER, 'x'.repeat(length));
      await acceptFiles(deps, HOME, 'demo', ['setup/coordinator.md', 'setup/roles/worker.md']);
    };

    it('warns when the role text is above the cap, and still writes the files', async () => {
      const { deps } = await makeNode();
      await acceptWorkerText(deps, FREE + 100);
      const output = success(await upgrade(deps));
      expect(output.warnings).toEqual([warningFor(roleText.maxChars + 100)]);
      expect(text(deps, WORKER)).toContain('x'.repeat(FREE + 100));
      expect(output.json).toMatchObject({ changed: true });
    });

    it('warns in a dry run too, and writes nothing', async () => {
      const { deps } = await makeNode();
      await acceptWorkerText(deps, FREE + 1);
      const before = snapshot(deps);
      const output = success(await upgrade(deps, currentSpec, { dryRun: true }));
      expect(output.warnings).toEqual([warningFor(roleText.maxChars + 1)]);
      expect(snapshot(deps)).toEqual(before);
    });

    it('gives no warning for a role text of exactly the cap', async () => {
      const { deps } = await makeNode();
      await acceptWorkerText(deps, FREE);
      const output = success(await upgrade(deps));
      expect(output.warnings).toEqual([]);
      expect(text(deps, WORKER)).toContain('x'.repeat(FREE));
    });

    it('gives no warning for the setup text of a new node', async () => {
      const { deps } = await makeNode();
      expect(success(await upgrade(deps, currentSpec, { dryRun: true })).warnings).toEqual([]);
    });
  });
});

describe('upgrade: the blocks follow the effective modes', () => {
  const STORE = '/state/factory/owner-records.json';
  const DELEGATED_TEXT = 'delegated this point';

  const delegateInLocalFile = (deps: FakeDeps): void => {
    expect(text(deps, LOCAL)).toContain('merge: owner');
    deps.files.set(LOCAL, text(deps, LOCAL).replace('merge: owner', 'merge: delegated'));
  };

  const seedRecord = (deps: FakeDeps, mode: string): void =>
    deps.seed(
      STORE,
      `${JSON.stringify({
        schema: 1,
        records: [{ kind: 'delegation', node: 'demo', root: HOME, point: 'merge', mode, at: '2030-01-01T00:00:00.000Z' }],
      })}\n`,
    );

  it('changes no file for a delegated value that no record backs', async () => {
    const { deps } = await makeNode();
    delegateInLocalFile(deps);
    const before = snapshot(deps);
    expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(snapshot(deps)).toEqual(before);
    expect(text(deps, CLAUDE)).not.toContain(DELEGATED_TEXT);
  });

  it('changes no file when only a record file lies inside the folder', async () => {
    const { deps } = await makeNode();
    delegateInLocalFile(deps);
    deps.seed(`${HOME}/owner-records.json`, text(deps, INDEX));
    const before = snapshot(deps);
    expect(success(await upgrade(deps)).lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(snapshot(deps)).toEqual(before);
  });

  it('renders the coordinator and safety blocks with the text of the delegation when a delegation record backs the value', async () => {
    const { deps } = await makeNode();
    delegateInLocalFile(deps);
    seedRecord(deps, 'delegated');
    const output = success(await upgrade(deps));
    expect(text(deps, CLAUDE)).toContain(DELEGATED_TEXT);
    expect(lineTexts(output)).toContain('block safety: render the text again, because the package or a setting changed it');
    expect(lineTexts(output)).toContain('block coordinator: render the text again, because the package or a setting changed it');
  });

  it('renders the owner text again when a newer record ends the delegation', async () => {
    const { deps } = await makeNode();
    delegateInLocalFile(deps);
    seedRecord(deps, 'delegated');
    success(await upgrade(deps));
    expect(text(deps, CLAUDE)).toContain(DELEGATED_TEXT);
    await deps.fs.remove(`${HOME}/.factory/backups`);
    seedRecord(deps, 'owner');
    success(await upgrade(deps));
    expect(text(deps, CLAUDE)).not.toContain(DELEGATED_TEXT);
  });
});

describe('upgrade: the hook settings of the work copies and of the coordinator', () => {
  const COORDINATOR_SETTINGS = `${HOME}/coordinator/.claude/settings.local.json`;
  const COPIES = `${HOME}/work-copies/web`;
  const copySettings = (id: string): string => `${COPIES}/${id}/.claude/settings.local.json`;
  const ALL_FILES = [COORDINATOR_SETTINGS, copySettings('alpha'), copySettings('beta')];
  const denyRules = (file: string) => [
    'Edit(//w/node/factory.yaml)',
    'Edit(//w/node/factory.local.yaml)',
    'Edit(//state/factory/owner-records.json)',
    'Edit(//state/factory/owner-decisions.json)',
    'Edit(//state/factory/guard-records.json)',
    'Edit(//state/factory/setup-acceptances.json)',
    'Edit(//state/factory/apply-records.json)',
    `Edit(/${file})`,
  ];
  const ownSettingsAt = (file: string) => ({ ...ownSettingsEntries, permissions: { deny: denyRules(file) } });

  const settingsText = (settings: unknown): string => `${JSON.stringify(settings, null, 2)}\n`;
  const settingsAt = (deps: FakeDeps, path: string): unknown => JSON.parse(text(deps, path));

  /** The entries of a factory that wrote the first four events only. */
  const FOUR_EVENTS = {
    ...ownSettingsEntries,
    hooks: Object.fromEntries(hookNames.events.slice(0, 4).map((event) => [event, ownSettingsEntries.hooks[event]])),
  };
  const OLD_TEXT = settingsText(FOUR_EVENTS);

  const seedWorker = async (deps: FakeDeps, id: string, settings: string | null, workCopy = `${COPIES}/${id}`): Promise<void> => {
    const written = await writeWorkerRecord(deps, HOME, { id, project: 'web', workCopy, branch: `worker/${id}` });
    if (!written.ok) throw new Error(written.error.message);
    deps.seedDir(workCopy);
    if (settings !== null) deps.seed(`${workCopy}/.claude/settings.local.json`, settings);
  };

  /** A node whose coordinator and two work copies have the settings of a factory from before the two new events. */
  const olderFactory = async (options: { links?: Record<string, string> } = {}): Promise<Node> => {
    const node = await makeNode(options);
    node.deps.seed(COORDINATOR_SETTINGS, OLD_TEXT);
    await seedWorker(node.deps, 'alpha', OLD_TEXT);
    await seedWorker(node.deps, 'beta', OLD_TEXT);
    return node;
  };

  const onTerminal = (deps: FakeDeps, answers: readonly string[]): { readonly deps: FakeDeps; readonly asked: string[] } => {
    const asked: string[] = [];
    const replies = [...answers];
    return {
      asked,
      deps: {
        ...deps,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        prompt: async (question: string) => {
          asked.push(question);
          return ok(replies.shift() ?? 'n');
        },
      },
    };
  };

  it('init gives the coordinator the own Edit rules after consent', async () => {
    const { deps } = await makeNode();
    expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual(ownSettingsAt(COORDINATOR_SETTINGS));
  });

  it('asks for the absent Edit rules when the hook entries are current, then writes only after consent', async () => {
    const { deps } = await makeNode();
    deps.seed(COORDINATOR_SETTINGS, settingsText(ownSettingsEntries));
    const terminal = onTerminal(deps, ['n']);
    const before = snapshot(deps);
    const declined = success(await upgrade(terminal.deps, currentSpec, { yes: false }));
    expect(terminal.asked).toHaveLength(1);
    for (const rule of denyRules(COORDINATOR_SETTINGS)) expect(terminal.asked[0]).toContain(rule);
    expect(snapshot(deps)).toEqual(before);
    expect(declined.json).toMatchObject({ hookSettings: [] });
    const accepted = success(await upgrade(onTerminal(deps, ['y']).deps, currentSpec, { yes: false }));
    expect(accepted.json).toMatchObject({ hookSettings: [COORDINATOR_SETTINGS] });
    expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual(ownSettingsAt(COORDINATOR_SETTINGS));
  });

  it.each(['setup-acceptances', 'apply-records'])('asks for the %s rule alone and keeps the file until consent', async (store) => {
    const { deps } = await makeNode();
    const rule = `Edit(//state/factory/${store}.json)`;
    const settings = { ...ownSettingsEntries, permissions: { deny: denyRules(COORDINATOR_SETTINGS).filter((entry) => entry !== rule) } };
    deps.seed(COORDINATOR_SETTINGS, settingsText(settings));
    const before = snapshot(deps);
    const terminal = onTerminal(deps, ['n']);
    success(await upgrade(terminal.deps, currentSpec, { yes: false }));
    expect(terminal.asked).toEqual([`This changes the settings of Claude Code in ${COORDINATOR_SETTINGS}:\n  permissions.deny: add ${rule}\nWrite this change? [y/N] `]);
    expect(snapshot(deps)).toEqual(before);
    success(await upgrade(onTerminal(deps, ['y']).deps, currentSpec, { yes: false }));
    expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual({
      ...settings, permissions: { deny: [...settings.permissions.deny, rule] },
    });
  });

  const beforeIdleCompaction = (file: string) => settingsText({ hooks: ownSettingsEntries.hooks, statusLine: ownSettingsEntries.statusLine, permissions: { deny: denyRules(file) } });

  const beforeConfigSplit = (deps: FakeDeps): void => {
    const shared = parseYamlText(text(deps, CONFIG));
    const local = parseYamlText(text(deps, LOCAL));
    if (!shared.ok || !local.ok) throw new Error('expected valid config fixtures');
    const mixed = z.looseObject({ schema: z.number() }).parse(mixConfigValue(shared.value, local.value));
    deps.seed(CONFIG, settingsText({ ...mixed, schema: C - 1 }));
    deps.files.delete(LOCAL);
  };

  const migrateIdleCompactionTo = (idle: boolean): UpgradeSpec => ({
    ...currentSpec,
    config: {
      ...currentSpec.config,
      migrations: [
        {
          from: C - 1,
          to: C,
          apply: (raw) => {
            const parsed = z.looseObject({ session: z.record(z.string(), z.unknown()) }).safeParse(raw);
            return parsed.success
              ? ok({ ...parsed.data, schema: C, session: { ...parsed.data.session, idle_compaction: idle } })
              : failure('config migration needs a session object');
          },
        },
      ],
    },
  });

  it.each([false, true])('plans and applies the migrated idle compaction value %s with the same consent lines', async (idle) => {
    const { deps } = await makeNode();
    edit(deps, CONFIG, 'idle_compaction: false', `idle_compaction: ${!idle}`);
    beforeConfigSplit(deps);
    deps.seed(COORDINATOR_SETTINGS, beforeIdleCompaction(COORDINATOR_SETTINGS));
    await seedWorker(deps, 'alpha', beforeIdleCompaction(copySettings('alpha')));
    await seedWorker(deps, 'beta', beforeIdleCompaction(copySettings('beta')));
    const spec = migrateIdleCompactionTo(idle);
    const before = snapshot(deps);

    const dry = success(await upgrade(deps, spec, { dryRun: true, yes: false }));
    const changes = ALL_FILES.map((file) => [
      `This changes the settings of Claude Code in ${file}:`,
      `  idleCompaction: set to ${idle} (session.idle_compaction in factory.yaml)`,
    ]);
    expect(lineTexts(dry).filter((line) => line.includes('settings of Claude Code') || line.includes('idleCompaction:'))).toEqual(
      changes.flat(),
    );
    expect(dry.json).toMatchObject({ config: { from: C - 1, to: C }, dryRun: true, hookSettings: ALL_FILES });
    expect(snapshot(deps)).toEqual(before);

    const terminal = onTerminal(deps, ['y', 'y', 'y']);
    const output = success(await upgrade(terminal.deps, spec, { yes: false }));
    expect(terminal.asked).toEqual(changes.map((lines) => `${lines.join('\n')}\nWrite this change? [y/N] `));
    for (const file of ALL_FILES) expect(settingsAt(deps, file)).toEqual({ ...ownSettingsAt(file), idleCompaction: idle });
    const config = parseConfigTexts(text(deps, CONFIG), text(deps, LOCAL));
    expect(config).toMatchObject({ ok: true, value: { core: { session: { idle_compaction: idle } } } });
    expect(output.json).toMatchObject({ config: { from: C - 1, to: C }, hookSettings: ALL_FILES });
  });

  it.each([false, true])('keeps the planned value when consent changes the config, with a migration: %s', async (migrate) => {
    const { deps } = await olderFactory();
    for (const file of ALL_FILES) deps.seed(file, beforeIdleCompaction(file));
    if (migrate) beforeConfigSplit(deps);
    const terminal = onTerminal(deps, ['y', 'y', 'y']);
    const changingConfig: FakeDeps = {
      ...terminal.deps,
      prompt: async (question) => {
        if (terminal.asked.length === 0) edit(deps, CONFIG, 'idle_compaction: false', 'idle_compaction: true');
        return terminal.deps.prompt(question);
      },
    };

    const output = success(await upgrade(changingConfig, migrate ? migrateIdleCompactionTo(false) : currentSpec, { yes: false }));

    expect(terminal.asked).toHaveLength(3);
    for (const question of terminal.asked) {
      expect(question).toContain('  idleCompaction: set to false (session.idle_compaction in factory.yaml)');
    }
    for (const file of ALL_FILES) expect(settingsAt(deps, file)).toEqual(ownSettingsAt(file));
    expect(text(deps, CONFIG)).toContain('idle_compaction: true');
    expect(output.json).toMatchObject({ hookSettings: ALL_FILES });
  });

  it.each([false, true])('writes no settings file for an invalid idle compaction config, with a dry run: %s', async (dryRun) => {
    const { deps } = await olderFactory();
    deps.files.delete(COORDINATOR_SETTINGS);
    edit(deps, CONFIG, 'idle_compaction: false', 'idle_compaction: "false"');
    const before = snapshot(deps);
    const firstWrite = deps.atomicWrites.length;

    const error = refusal(await upgrade(deps, currentSpec, { dryRun, yes: true }));

    expect(error.kind).toBe('failure');
    expect(error.message).toContain('factory.yaml is invalid');
    expect(error.message).toContain('session.idle_compaction');
    expect(error.message).toContain('must be true or false');
    expect(deps.files.has(COORDINATOR_SETTINGS)).toBe(false);
    expect(snapshot(deps)).toEqual(before);
    expect(deps.atomicWrites.slice(firstWrite)).toEqual([]);
  });

  it.each(['coordinator', 'work copy'])('leaves the %s without the idle key when it has no own hook command', async (session) => {
    const { deps } = await olderFactory();
    const file = session === 'coordinator' ? COORDINATOR_SETTINGS : copySettings('alpha');
    const otherSettings = settingsText({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other-tool' }] }] } });
    deps.seed(file, otherSettings);

    const output = success(await upgrade(deps, currentSpec, { yes: true }));

    expect(text(deps, file)).toBe(otherSettings);
    expect(settingsAt(deps, file)).not.toHaveProperty('idleCompaction');
    expect(output.json).toMatchObject({ hookSettings: ALL_FILES.filter((path) => path !== file) });
    for (const changed of ALL_FILES.filter((path) => path !== file)) expect(settingsAt(deps, changed)).toEqual(ownSettingsAt(changed));
  });

  it('adds the two new events to the list of a factory that wrote four', () => {
    expect(hookNames.events.slice(4)).toEqual(['Notification', 'PreToolUse']);
    expect(Object.keys(FOUR_EVENTS.hooks)).toEqual(hookNames.events.slice(0, 4));
  });

  it('a dry run lists the two new events for the coordinator settings and each work copy, and writes nothing', async () => {
    const { deps } = await olderFactory();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { dryRun: true, yes: false }));
    const lines = lineTexts(output);
    for (const file of ALL_FILES) expect(lines).toContain(`This changes the settings of Claude Code in ${file}:`);
    expect(lines.filter((line) => line.includes('hooks.Notification: add the command'))).toHaveLength(3);
    expect(lines.filter((line) => line.includes('hooks.PreToolUse: add the command'))).toHaveLength(3);
    expect(lines.at(-1)).toBe('Dry run: no file was changed.');
    expect(output.json).toMatchObject({ changed: true, dryRun: true, hookSettings: ALL_FILES });
    expect(snapshot(deps)).toEqual(before);
  });

  it('with the yes flag it adds the events to the coordinator settings and each work copy, and a second run has nothing to do', async () => {
    const { deps } = await olderFactory();
    const output = success(await upgrade(deps, currentSpec, { yes: true }));
    for (const file of ALL_FILES) expect(settingsAt(deps, file)).toEqual(ownSettingsAt(file));
    expect(output.json).toMatchObject({ changed: true, hookSettings: ALL_FILES, backup: null, committed: false });
    expect(output.failed).toBe(false);
    const again = success(await upgrade(deps));
    expect(again.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(again.json).toMatchObject({ changed: false, hookSettings: [] });
  });

  it('keeps every other key of a settings file', async () => {
    const { deps } = await olderFactory();
    const permissions = { allow: ['Bash(ls)'] };
    deps.seed(copySettings('alpha'), settingsText({ ...FOUR_EVENTS, permissions }));
    success(await upgrade(deps, currentSpec, { yes: true }));
    expect(settingsAt(deps, copySettings('alpha'))).toEqual({ ...ownSettingsEntries, permissions: { ...permissions, deny: denyRules(copySettings('alpha')) } });
  });

  it('adds the hook settings in the same run as a change of the state, after the state is written', async () => {
    const { deps } = await olderFactory();
    const output = success(await upgrade(deps, blocksSpec(withBlock('coordinator', 'New coordinator text.')), { yes: true }));
    expect(text(deps, CLAUDE)).toContain('New coordinator text.');
    for (const file of ALL_FILES) expect(settingsAt(deps, file)).toEqual(ownSettingsAt(file));
    expect(output.json).toMatchObject({ committed: true, hookSettings: ALL_FILES });
    expect(output.json['backup']).not.toBeNull();
  });

  it('with no terminal and no yes flag it writes no hook settings, and warns with the remedy', async () => {
    const { deps } = await olderFactory();
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { yes: false }));
    expect(snapshot(deps)).toEqual(before);
    expect(output.json).toMatchObject({ changed: true, hookSettings: [] });
    const warning = output.warnings.join('\n');
    for (const file of ALL_FILES) expect(warning).toContain(file);
    expect(warning).toContain('no consent');
    expect(warning).toContain('--yes');
    expect(success(await upgrade(deps, currentSpec, { yes: false })).lines.at(-1)?.text).not.toBe('Nothing to upgrade.');
  });

  it('inside a factory session the yes flag gives no consent: nothing is written, and the warning names the rule', async () => {
    const { deps } = await olderFactory();
    const before = snapshot(deps);
    const inSession: FakeDeps = { ...deps, env: { ...deps.env, [env.session]: 'demo' } };
    const output = success(await upgrade(inSession, currentSpec, { yes: true }));
    expect(snapshot(deps)).toEqual(before);
    expect(output.json).toMatchObject({ hookSettings: [] });
    expect(output.warnings.join('\n')).toContain('gives no consent inside a');
  });

  describe.each(FOLDER_ORIGINS)('in %s, through the command', (_folder, origin) => {
    it.each(guardStatesOf(guardIds.sessionChecks))('inside a factory session the yes flag writes the hook settings only while the session-checks guard counts as off: %s', async (_state, setup, on) => {
      const { deps } = await olderFactory();
      const off = setup.off ?? [];
      registerRoot(deps, HOME, 'demo', [], origin);
      if (off.length > 0) deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify(Object.fromEntries(off.map((id) => [id, 'off'])))}\n`);
      if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));
      const sink = captureSink();
      const code = await runCli(['upgrade', '--home', HOME, '--yes', '--json'], { ...deps, env: { ...deps.env, [env.session]: 'demo' } }, sink);
      expect(code, sink.errors.join('')).toBe(0);
      expect(JSON.parse(sink.out.join(''))).toMatchObject({ hookSettings: on ? [] : ALL_FILES });
      expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual(on ? JSON.parse(OLD_TEXT) : ownSettingsAt(COORDINATOR_SETTINGS));
    });
  });

  it('on a terminal, a yes writes the file, and a no leaves the file and warns with the remedy', async () => {
    const { deps } = await olderFactory();
    const terminal = onTerminal(deps, ['y', 'n', 'y']);
    const output = success(await upgrade(terminal.deps, currentSpec, { yes: false }));
    expect(terminal.asked).toHaveLength(3);
    expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual(ownSettingsAt(COORDINATOR_SETTINGS));
    expect(settingsAt(deps, copySettings('alpha'))).toEqual(FOUR_EVENTS);
    expect(settingsAt(deps, copySettings('beta'))).toEqual(ownSettingsAt(copySettings('beta')));
    expect(output.json).toMatchObject({ hookSettings: [COORDINATOR_SETTINGS, copySettings('beta')] });
    const warning = output.warnings.join('\n');
    expect(warning).toContain(copySettings('alpha'));
    expect(warning).toContain('answered no');
    expect(warning).toContain('Run "factory upgrade" again');
  });

  it('skips a settings file with no factory hook entry, a work copy with no settings file and a work copy that is gone', async () => {
    const { deps } = await makeNode();
    await seedWorker(deps, 'alpha', settingsText({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other-tool' }] }] } }));
    await seedWorker(deps, 'beta', null);
    await seedWorker(deps, 'gamma', null);
    await deps.fs.remove(`${COPIES}/gamma`);
    const before = snapshot(deps);
    const output = success(await upgrade(deps, currentSpec, { yes: true }));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(output.json).toMatchObject({ changed: false, hookSettings: [] });
    expect(snapshot(deps)).toEqual(before);
  });

  it('skips the coordinator when it has no settings file', async () => {
    const { deps } = await makeNode();
    deps.files.delete(COORDINATOR_SETTINGS);
    const output = success(await upgrade(deps, currentSpec, { yes: true }));
    expect(output.lines.at(-1)?.text).toBe('Nothing to upgrade.');
    expect(deps.files.has(COORDINATOR_SETTINGS)).toBe(false);
  });

  it('touches no folder that a record does not own: a record with another work copy path is not followed', async () => {
    const { deps } = await makeNode();
    await seedWorker(deps, 'alpha', OLD_TEXT, '/elsewhere/alpha');
    const outside = '/elsewhere/alpha/.claude/settings.local.json';
    const output = success(await upgrade(deps, currentSpec, { yes: true }));
    expect(text(deps, outside)).toBe(OLD_TEXT);
    expect(output.json).toMatchObject({ hookSettings: [] });
  });

  it('stops with exit 4 for a settings file that is a link, before any write', async () => {
    const links: Record<string, string> = {};
    const { deps } = await olderFactory({ links });
    links[copySettings('beta')] = '/outside/settings.json';
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, blocksSpec(withBlock('coordinator', 'New coordinator text.')), { yes: true }));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain(copySettings('beta'));
    expect(snapshot(deps)).toEqual(before);
  });

  // The fake reads the text at the path of the link, as a read through a link does.
  describe.each(FOLDER_ORIGINS)('with the guard of the settings write in %s', (_folder, origin) => {
    it.each([true, false])('stops at a settings file that is a link before any state change (guard on: %s)', async (on) => {
      const links: Record<string, string> = {};
      const { deps, gitSince } = await olderFactory({ links });
      const off = on ? [] : [guardIds.settingsWrite];
      registerRoot(deps, HOME, 'demo', [], origin);
      if (!on) deps.seed(LOCAL, `${text(deps, LOCAL)}\nguards: ${JSON.stringify({ [guardIds.settingsWrite]: 'off' })}\n`);
      deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));
      deps.seed(`${HOME}/.factory/.gitignore`, '# The state ignore file needs an update.\n');
      links[copySettings('beta')] = '/outside/settings.json';
      const before = snapshot(deps);
      const sink = captureSink();
      const code = await runCli(['upgrade', '--yes', '--home', HOME], deps, sink);
      const err = sink.errors.join('');
      expect(code, err).toBe(4);
      expect(snapshot(deps)).toEqual(before);
      expect(gitSince().some((command) => command.startsWith('commit '))).toBe(false);
      expect(err).toContain(`the settings file ${copySettings('beta')} is a link`);
    });
  });

  it('stops with exit 1 for a settings file that is not a JSON object, before any write', async () => {
    const { deps } = await olderFactory();
    deps.seed(copySettings('beta'), '["not", "an", "object"]\n');
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, currentSpec, { yes: true }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(copySettings('beta'));
    expect(snapshot(deps)).toEqual(before);
  });

  it('stops with exit 1 for a settings file with an event that is not a list, before any write', async () => {
    const { deps } = await olderFactory();
    deps.seed(copySettings('beta'), settingsText({ hooks: { SessionStart: ownSettingsEntries.hooks['SessionStart'], Stop: 'x' } }));
    const before = snapshot(deps);
    const error = refusal(await upgrade(deps, blocksSpec(withBlock('coordinator', 'New coordinator text.')), { yes: true }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(copySettings('beta'));
    expect(error.message).toContain('hooks.Stop');
    expect(error.hint).toContain('Fix the file, or move it away');
    expect(snapshot(deps)).toEqual(before);
  });

  const settingsBackup = (name: string): string => `${BACKUPS_DIR}/2030-01-02T03-04-05-678Z-claude-settings-${name}.json`;
  const BACKUPS_DIR = `${HOME}/.factory/backups`;
  const OWNER_LINE = { type: 'command', command: `my-status ${'x'.repeat(200)}` };

  it('keeps the old settings file with mode 600 before it replaces an owner status line or idle value', async () => {
    const { deps } = await olderFactory();
    const status = settingsText({ ...FOUR_EVENTS, statusLine: OWNER_LINE });
    const idle = settingsText({ ...FOUR_EVENTS, idleCompaction: 'my value' });
    deps.seed(COORDINATOR_SETTINGS, status);
    deps.seed(copySettings('alpha'), idle);
    const output = success(await upgrade(deps, currentSpec, { yes: true }));
    expect(text(deps, settingsBackup('coordinator'))).toBe(status);
    expect(text(deps, settingsBackup('worker-alpha'))).toBe(idle);
    for (const name of ['coordinator', 'worker-alpha']) expect(deps.modes.get(settingsBackup(name))).toBe(0o600);
    const paths = [settingsBackup('coordinator'), settingsBackup('worker-alpha')].map((path) => relative(HOME, path));
    expect(lineTexts(output)).toContain(`Replaced your value of statusLine in ${COORDINATOR_SETTINGS}. Kept the old file in ${paths[0]}.`);
    expect(lineTexts(output)).toContain(`Replaced your value of idleCompaction in ${copySettings('alpha')}. Kept the old file in ${paths[1]}.`);
    expect(output.json).toMatchObject({ hookSettings: ALL_FILES, hookSettingsBackups: paths });
    expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual(ownSettingsAt(COORDINATOR_SETTINGS));
  });

  it('keeps no settings file when it only adds entries or sets another boolean, or when the answer is no', async () => {
    const { deps } = await olderFactory();
    deps.seed(copySettings('alpha'), settingsText({ ...FOUR_EVENTS, idleCompaction: !ownSettingsEntries.idleCompaction }));
    const output = success(await upgrade(deps, currentSpec, { yes: true }));
    expect(output.json).toMatchObject({ hookSettings: ALL_FILES });
    expect(output.json).not.toHaveProperty('hookSettingsBackups');
    deps.seed(COORDINATOR_SETTINGS, settingsText({ ...FOUR_EVENTS, statusLine: OWNER_LINE }));
    success(await upgrade(onTerminal(deps, ['n']).deps, currentSpec, { yes: false }));
    expect([...deps.files.keys()].filter((path) => path.includes('claude-settings'))).toEqual([]);
  });

  it('stops with exit 4 and leaves the settings file when an entry stands at the backup path', async () => {
    const { deps } = await olderFactory();
    const old = settingsText({ ...FOUR_EVENTS, statusLine: OWNER_LINE });
    deps.seed(COORDINATOR_SETTINGS, old);
    deps.seed(settingsBackup('coordinator'), 'mine');
    const error = refusal(await upgrade(deps, currentSpec, { yes: true }));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(relative(HOME, settingsBackup('coordinator')));
    expect(text(deps, COORDINATOR_SETTINGS)).toBe(old);
    expect(text(deps, settingsBackup('coordinator'))).toBe('mine');
  });

  it.each([
    ['a later settings write', copySettings('alpha'), `Kept the old file in ${relative(HOME, settingsBackup('coordinator'))}.`],
    ['the write of that file', COORDINATOR_SETTINGS, `A copy of the file is in ${settingsBackup('coordinator')}.`],
  ])('names the kept settings file when %s fails', async (_name, target, line) => {
    const { deps } = await olderFactory();
    const old = settingsText({ ...FOUR_EVENTS, statusLine: OWNER_LINE });
    deps.seed(COORDINATOR_SETTINGS, old);
    const error = refusal(await upgrade(renameFailing(deps, target), currentSpec, { yes: true }));
    expect(error.message).toContain(line);
    expect(text(deps, settingsBackup('coordinator'))).toBe(old);
  });

  it('keeps the 10 newest settings backups and each one of this run', async () => {
    const { deps } = await olderFactory();
    deps.seed(COORDINATOR_SETTINGS, settingsText({ ...FOUR_EVENTS, statusLine: OWNER_LINE }));
    const names = Array.from({ length: 10 }, (_unused, index) => `2031-01-${String(index + 1).padStart(2, '0')}T00-00-00-000Z-claude-settings-worker-a.json`);
    for (const name of names) deps.seed(`${BACKUPS_DIR}/${name}`, 'old');
    success(await upgrade(deps, currentSpec, { yes: true }));
    expect(deps.files.has(settingsBackup('coordinator'))).toBe(true);
    expect(names.filter((name) => !deps.files.has(`${BACKUPS_DIR}/${name}`))).toEqual([names[0]]);
  });

  const renameFailing = (deps: FakeDeps, target: string): FakeDeps => ({
    ...deps,
    fs: { ...deps.fs, rename: async (from, to) => (to === target ? failure('disk full') : deps.fs.rename(from, to)) },
  });

  it('a write failure is exit 1 and names the files that changed', async () => {
    const { deps } = await olderFactory();
    const error = refusal(await upgrade(renameFailing(deps, copySettings('alpha')), currentSpec, { yes: true }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('disk full');
    expect(error.message).toContain(COORDINATOR_SETTINGS);
    expect(error.message).not.toContain(copySettings('beta'));
    expect(error.hint).toContain('factory upgrade');
    expect(settingsAt(deps, COORDINATOR_SETTINGS)).toEqual(ownSettingsAt(COORDINATOR_SETTINGS));
    expect(settingsAt(deps, copySettings('alpha'))).toEqual(FOUR_EVENTS);
    expect(settingsAt(deps, copySettings('beta'))).toEqual(FOUR_EVENTS);
  });

  it('a write failure at the first file says that no file changed', async () => {
    const { deps } = await olderFactory();
    const error = refusal(await upgrade(renameFailing(deps, COORDINATOR_SETTINGS), currentSpec, { yes: true }));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('changed before the stop: none');
  });

  it('names the replaced guard hook when only the hook settings write fails', async () => {
    const { deps } = await olderFactory();
    const hook = `.factory/.git/${stateGuard.folder}/${stateGuard.hookFiles[0]}`;
    deps.seed(`${HOME}/${hook}`, 'old hook');
    const error = refusal(await upgrade(renameFailing(deps, COORDINATOR_SETTINGS), currentSpec, { yes: true }));
    expect(error.message).toContain('disk full');
    expect(error.message).toContain('It stays.');
    expect(error.message).toContain('The delete guard replaces or stops 1 path.');
    expect(JSON.stringify(error)).not.toContain(hook);
    const fresh = (await olderFactory()).deps;
    fresh.seed(`${HOME}/${hook}`, 'old hook');
    const sink = captureSink();
    expect(await runCli(['upgrade', '--home', HOME, '--yes'], renameFailing(fresh, COORDINATOR_SETTINGS), sink)).toBe(1);
    expect(sink.errors.join('')).toContain(`writes the delete guard: ${hook}.`);
    const jsonNode = (await olderFactory()).deps;
    jsonNode.seed(`${HOME}/${hook}`, 'old hook');
    const json = captureSink();
    expect(await runCli(['upgrade', '--home', HOME, '--yes', '--json'], renameFailing(jsonNode, COORDINATOR_SETTINGS), json)).toBe(1);
    expect(json.errors.join('')).not.toContain(hook);
    expect(JSON.parse(json.out.join(''))).toMatchObject({ error: { message: expect.stringContaining('The delete guard replaces or stops 1 path.') } });
    expect(json.out.join('')).not.toContain(hook);
    expect(text(deps, `${HOME}/${hook}`)).not.toBe('old hook');
    expect([...deps.files.keys()].some((file) => file.startsWith(`${BACKUP}/`))).toBe(false);
  });

  const STATE_BACKUP = '.factory/backups/2030-01-02T03-04-05-678Z';

  it('a write failure after the state upgrade names the backup, the kept block text and the commit', async () => {
    const { deps } = await olderFactory();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const spec = blocksSpec(withBlock('coordinator', 'New coordinator text.'));
    deps.seed(GITIGNORE, SHARE_LIST_PART.replace(SHARE_LIST_END, `!owner-only-rule\n${SHARE_LIST_END}`));
    const error = refusal(await upgrade(renameFailing(deps, copySettings('alpha')), spec, { yes: true, overwrite: ['coordinator'] }));
    expect(error.message).toContain('.gitignore: render the share list again and drop 1 line');
    expect(JSON.stringify(error)).not.toContain('owner-only-rule');
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('disk full');
    expect(error.message).toContain(`The state upgrade is done and committed. The backup is in ${STATE_BACKUP}.`);
    expect(error.message).toContain(`Kept the old text of block coordinator in ${STATE_BACKUP}-block-coordinator.md.`);
    expect(error.hint).toContain('Run "factory upgrade" again');
    expect(text(deps, CLAUDE)).toContain('New coordinator text.');
  });

  it('a write failure after a state upgrade with no commit does not say that a commit was made', async () => {
    const { deps } = await olderFactory();
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const error = refusal(
      await upgrade(renameFailing(deps, copySettings('alpha')), currentSpec, { yes: true, overwrite: ['coordinator'] }),
    );
    expect(error.message).toContain(`The state upgrade is done. The backup is in ${STATE_BACKUP}.`);
    expect(error.message).not.toContain('committed');
  });

  it('a write failure after the state upgrade names the delete guard that the run wrote', async () => {
    const { deps } = await olderFactory();
    expect(deps.files.delete(`${HOME}/.factory/.git/${stateGuard.folder}/${stateGuard.hookFiles[0]}`)).toBe(true);
    edit(deps, CLAUDE, COORDINATOR_LINE, 'Do as you like.');
    const error = refusal(
      await upgrade(renameFailing(deps, copySettings('alpha')), blocksSpec(withBlock('coordinator', 'New coordinator text.')), {
        yes: true,
        overwrite: ['coordinator'],
      }),
    );
    expect(error.message).toContain(`The state upgrade is done and committed. The backup is in ${STATE_BACKUP}.`);
    expect(error.message).toContain('Wrote the delete guard in .factory/.git/factory-guard.');
  });

  it('a stop for safety after the state upgrade is still exit 4, and names the backup', async () => {
    const { deps } = await olderFactory();
    const linkedAfterBackup: FakeDeps = {
      ...deps,
      fs: {
        ...deps.fs,
        lstat: async (path) =>
          path === copySettings('alpha') && [...deps.files.keys()].some((file) => file.startsWith(`${BACKUP}/`))
            ? ok('link')
            : deps.fs.lstat(path),
      },
    };
    const error = refusal(await upgrade(linkedAfterBackup, blocksSpec(withBlock('coordinator', 'New coordinator text.')), { yes: true }));
    expect(exitCodeOf[error.kind]).toBe(4);
    expect(error.message).toContain(copySettings('alpha'));
    expect(error.message).toContain(`The state upgrade is done and committed. The backup is in ${STATE_BACKUP}.`);
    expect(error.hint).toContain('factory upgrade');
  });
});
