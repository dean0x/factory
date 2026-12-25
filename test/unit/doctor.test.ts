import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256Hex, parseBlocks, renderBlock, replaceBlock } from '../../src/blocks/managed.js';
import { inspectBlocks } from '../../src/blocks/status.js';
import { failure } from '../../src/cli/errors.js';
import {
  checkAgentVersion,
  checkBlocks,
  checkBoardSize,
  checkConfig,
  checkConfigVersion,
  checkIndex,
  checkIdleCompaction,
  checkLessons,
  checkNodeId,
  checkInstructionFiles,
  checkLocalFile,
  checkNodeBlocks,
  checkProjects,
  checkProjectUrls,
  checkProxies,
  checkProxyEnv,
  checkRoleDelivery,
  checkRoles,
  checkRoot,
  checkSecrets,
  checkSetupText,
  checkState,
  checkStateGuard,
  checkStateRepo,
  checkTempFolders,
  checkTools,
  checkTracker,
  type CheckResult,
} from '../../src/commands/doctor.js';
import { renderConfig } from '../../src/config/render.js';
import { ownDenyRulesOf, ownSettingsEntries } from '../../src/core/claude-settings.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import type { Deps } from '../../src/core/deps.js';
import { instructionFileWarnings, scanInstructionFiles } from '../../src/core/instruction-files.js';
import { ok } from '../../src/core/result.js';
import { blockNames, boardWarnPercent, checkIds, childReasons, dirs, env, files, guardConfigWords, guardDoctorWords, guardIds, guardRecords, instructionFiles, lessonLimits, maxFileBytes, mergeLimits, roleText, workerRecord } from '../../src/names.js';
import { blockInputOf, blockTemplatesFor, workerFileTemplatesFor } from '../../src/templates/index.js';
import { composeRoleText } from '../../src/workers/role-text.js';
import { allOn } from '../../src/guards/effective.js';
import type { GuardValues } from '../../src/guards/types.js';
import { countReadsOf } from '../helpers/read-count.js';
import { layoutOf, workerPathsOf } from '../../src/state/layout.js';
import { inspectState } from '../../src/state/load.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { requireOwnHooks } from '../../src/workers/session-checks.js';
import { expectShortOutput } from '../helpers/short-output.js';
import { layer1Blocks, layer2Blocks } from '../helpers/blocks.js';
import { createFakeDeps, exited, registerRoot, withFsWatch, type FakeDeps, type FetchHandler } from '../helpers/fake-deps.js';
import { gitHandler, type GitFixture } from '../helpers/git-fake.js';
import { oldWordsIn } from '../helpers/old-words.js';
import { OWN_SETTINGS_TEXT, seedAcceptedSetup, seedOwnHooks, seedUnacceptedSetup, settingsFileOf } from '../helpers/role-delivery.js';
import { checkChildren, inspectConfig, runDoctor, runInit, runUpgrade } from '../helpers/package-registry.js';
import { tmuxHandler, type TmuxFixture } from '../helpers/tmux-fake.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { GUARD_STORE, guardStatesOf, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';
import { ACCEPTANCES, acceptFiles } from '../helpers/setup-acceptance.js';

const HOME = '/w/node';
const CLAUDE_MD = `${HOME}/coordinator/CLAUDE.md`;
const INDEX_FILE = '/state/factory/homes.json';
const TOOLS = ['git', 'tmux', 'gh', 'claude'];

interface Setup {
  readonly env?: Record<string, string | undefined>;
  readonly git?: GitFixture;
  readonly tmux?: TmuxFixture;
  readonly nodeVersion?: string;
  readonly fetch?: FetchHandler;
  readonly tools?: readonly string[];
  readonly cwd?: string;
  readonly os?: string;
  readonly links?: Record<string, string>;
  /** What `claude --version` prints, or null when the program ends with a failure. */
  readonly agentVersion?: string | null;
}

const AGENT_VERSION_TEXT = '2.1.224 (Claude Code)\n';

/**
 * The setting `core.hooksPath` as git reads it from the state folder after `init`. The git fake keeps a setting that init writes under
 * the staging folder, and the staging folder is renamed afterwards, so the fixture names the setting of the final folder.
 */
const GUARD_ON: GitFixture = { hooksPath: { [`${HOME}/.factory`]: `${HOME}/.factory/.git/factory-guard` } };

const makeDeps = (setup: Setup = {}): FakeDeps => {
  const git = gitHandler(setup.git ?? {});
  const tmux = tmuxHandler(setup.tmux);
  const agentVersion = setup.agentVersion === undefined ? AGENT_VERSION_TEXT : setup.agentVersion;
  const deps = createFakeDeps({
    cwd: setup.cwd ?? '/w',
    env: { PATH: '/bin', XDG_STATE_HOME: '/state', ...setup.env },
    run: (call) => {
      if (call.command === 'claude') return agentVersion === null ? exited(1, '', 'broken') : exited(0, agentVersion);
      return call.command === 'tmux' ? tmux.handler(call) : git.handler(call);
    },
    nodeVersion: setup.nodeVersion ?? 'v22.5.0',
    ...(setup.fetch === undefined ? {} : { fetch: setup.fetch }),
    ...(setup.os === undefined ? {} : { os: setup.os }),
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  for (const tool of setup.tools ?? TOOLS) deps.seed(`/bin/${tool}`, '');
  return deps;
};

const initialized = async (setup: Setup = {}): Promise<FakeDeps> => {
  const deps = makeDeps(setup);
  const result = await runInit(deps, {
    home: HOME,
    name: 'demo',
    ownerName: 'Test Owner',
    ownerGithub: undefined,
    projects: [],
    yes: true,
    recipe: undefined,
    layer: undefined,
    approval: [],
  });
  expect(result.ok).toBe(true);
  return deps;
};

const levelOf = (results: readonly CheckResult[], id: string): string | undefined =>
  results.find((result) => result.id === id)?.level;

/** Write both config files of the root and register it as the own root of the user, with the node id of the config. */
const writeConfig = (deps: FakeDeps, config: FactoryConfig): void => {
  seedConfig(deps, HOME, config);
  registerRoot(deps, HOME, config.core.node.id, [], 'own');
};

const doctor = async (deps: FakeDeps) => {
  const result = await runDoctor(deps, { home: HOME });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

describe('doctor: shared guard state', () => {
  const STORE = `/state/factory/${files.guardRecords}`;
  const guards: GuardValues = { [guardIds.installRules]: 'off', [guardIds.resumeRoutines]: 'off', 'approval-merge': 'off' };
  const withGuards = (values: GuardValues): FactoryConfig => {
    const config = sampleConfig();
    return { ...config, core: { ...config.core, guards: values } };
  };
  const seedBlocks = (deps: FakeDeps, config: FactoryConfig, values: GuardValues): void => {
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval, values));
    for (const target of ['claudeFile', 'workerFile'] as const) {
      const blocks = templates.filter((template) => template.target === target).map((template) => {
        const rendered = renderBlock(template);
        if (!rendered.ok) throw new Error(rendered.error.message);
        return rendered.value;
      });
      deps.seed(target === 'claudeFile' ? CLAUDE_MD : layoutOf(HOME).workerMd, blocks.join('\n\n'));
    }
  };

  it('uses one effective state for the rendered blocks and delivered worker text', async () => {
    const deps = makeDeps();
    const config = withGuards(guards);
    writeConfig(deps, config);
    seedBlocks(deps, config, guards);
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: config.core.node.id, root: HOME, prefix: null,
      values: Object.fromEntries(Object.entries(guards).map(([id, value]) => [id, { value, at: '2030-01-02T03:04:05.678Z' }])),
    }] }));
    const counted = countReadsOf(deps, STORE);
    const result = await runDoctor(counted.deps, { home: HOME });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const size = composeRoleText(workerFileTemplatesFor(config, null, guards)).length;
    expect(result.value.json).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ id: checkIds.blocks, level: 'ok' }),
      expect.objectContaining({ id: checkIds.roleDelivery, level: 'ok', text: expect.stringContaining(`role text ${size} of`) }),
    ]) });
    expect(counted.count()).toBe(1);
  });

  const guardCheck = async (deps: FakeDeps) => {
    const output = await doctor(deps);
    const checks = (output.json['checks'] as CheckResult[]).filter((entry) => entry.id === checkIds.guards);
    expect(checks).toHaveLength(1);
    expectShortOutput(`${output.lines[0]?.text ?? ''}\n${checks[0]?.text ?? ''}`);
    return checks[0];
  };

  it.each([false, true])('gives one remedy for all unmatched off values, with a prior on record: %s', async (prior) => {
    const deps = await initialized();
    if (prior) deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, prefix: null,
      values: { 'install-rules': { value: 'on', at: deps.now().toISOString() } },
    }] }));
    const found = await guardCheck(deps);
    expect(found).toMatchObject({ level: 'warn' });
    expect(found?.text).toContain('30 off values do not take effect. Run "factory guard set --all off" to turn the guards off.');
    expect(found?.text.match(/factory guard set --all off/g) ?? []).toHaveLength(1);
    expect(found?.text).not.toMatch(/unmatched [a-z]+-/);
    expect(found?.text).toContain('0 off; 0 with H');
  });

  it('reports zero off guards and the no-key notice at the ok level', async () => {
    const deps = await initialized();
    writeConfig(deps, sampleConfig());
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: {},
      prefix: { hash: sha256Hex(sampleConfig().core.owner.prefix), at: '2030-01-02T03:04:05.678Z' },
    }] }));
    const found = await guardCheck(deps);
    expect(found).toMatchObject({ level: 'ok', text: expect.stringContaining('0 off; 0 with H') });
    expect(found?.text).toContain('No guards key: every guard is on.');
  });

  it('reports off counts, direct proxies and the record time in json', async () => {
    const deps = await initialized();
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, guards: { 'approval-merge': 'off' },
      proxies: [{ id: 'relay', base_url: 'http://localhost:8080', health: '/', on_fail: 'direct' }] } });
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME,
      prefix: { hash: sha256Hex(config.core.owner.prefix), at: '2030-01-02T03:04:05.678Z' },
      values: { 'approval-merge': { value: 'off', at: '2030-01-02T03:04:05.678Z' } },
    }] }));
    const found = await guardCheck(deps);
    expect(found).toMatchObject({ level: 'ok', since: { 'approval-merge': '2030-01-02T03:04:05.678Z' } });
    expect(found?.text).toContain('1 off; 1 with H');
    expect(found?.text).toContain('direct proxy relay');
    expect(found?.text).not.toContain('No guards key');
  });

  it.each(['local-off', 'record-off'] as const)('names the remedy for an unmatched value: %s', async (direction) => {
    const deps = await initialized();
    const config = withGuards({ 'install-rules': direction === 'local-off' ? 'off' : 'on' });
    writeConfig(deps, config);
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, prefix: null,
      values: { 'install-rules': { value: direction === 'local-off' ? 'on' : 'off', at: '2030-01-02T03:04:05.678Z' } },
    }] }));
    const found = await guardCheck(deps);
    expect(found?.level).toBe('warn');
    expect(found?.text).toContain('unmatched install-rules');
    expect(found?.text).toContain('factory guard set install-rules on');
    expect(found?.text).toContain('factory guard confirm');
  });

  it.each(['local', 'shared'] as const)('warns for a key of a fixed guard in the %s file and keeps the guard on', async (file) => {
    const deps = await initialized();
    const config = sampleConfig();
    const id = guardIds.cloneRules;
    writeConfig(deps, { ...config, core: { ...config.core, ...(file === 'local' ? { guards: { [id]: 'off' } } : { shared_guards: { [id]: 'on' } }) } });
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: { [id]: { value: 'off', at: '2030-01-02T03:04:05.678Z' } },
      prefix: { hash: sha256Hex(config.core.owner.prefix), at: '2030-01-02T03:04:05.678Z' },
    }] }));
    const found = await guardCheck(deps);
    expect(found?.level).toBe('warn');
    expect(found?.text).toContain('0 off; 0 with H');
    expect(found?.text).toContain(file === 'local'
      ? guardConfigWords.fixedKey(files.localConfig, 'guards', id)
      : guardConfigWords.fixedKey(files.config, 'shared_guards', id));
    expect(found?.text).not.toContain('not settable');
  });

  it('warns when only the setup acceptance rule is absent', async () => {
    const deps = await initialized();
    const file = `${HOME}/coordinator/.claude/settings.local.json`;
    const deny = await ownDenyRulesOf(deps, HOME, `${HOME}/coordinator`);
    if (!deny.ok) throw new Error(deny.error.message);
    const rules = deny.value.rules.filter((rule) => rule !== 'Edit(//state/factory/setup-acceptances.json)');
    deps.seed(file, JSON.stringify({ ...ownSettingsEntries, permissions: { deny: rules } }));
    expect((await guardCheck(deps))?.text).toContain('Own file Edit rules are incomplete.');
  });

  it('names every path with no exact rule', async () => {
    const deps = await initialized({ env: { XDG_STATE_HOME: '/state/[local]' } });
    const deny = await ownDenyRulesOf(deps, HOME, `${HOME}/coordinator`);
    if (!deny.ok) throw new Error(deny.error.message);
    const found = await guardCheck(deps);
    expect(found?.level).toBe('warn');
    expect(deny.value.skipped.length).toBeGreaterThan(0);
    for (const path of deny.value.skipped) expect(found?.text).toContain(path);
  });

  it.each([[899, 'ok'], [900, 'warn'], [999, 'warn'], [1000, 'fail']] as const)(
    'reports %s guard records at the %s level with the reset step', async (count, level) => {
      const deps = await initialized();
      const config = sampleConfig();
      writeConfig(deps, config);
      const records = Array.from({ length: count }, (_, index) => ({
        node: index === 0 ? 'demo' : `node-${index}`, root: index === 0 ? HOME : `/old/node-${index}`, values: {},
        prefix: { hash: sha256Hex(config.core.owner.prefix), at: '2030-01-02T03:04:05.678Z' },
      }));
      const text = JSON.stringify({ schema: guardRecords.schema, records });
      deps.seed(STORE, text);
      const found = await guardCheck(deps);
      expect(found?.level).toBe(level);
      expect(found?.text).toContain(`The guard store holds ${count} of 1000 records.`);
      if (level !== 'ok') {
        expect(found?.text).toContain(level === 'fail' ? 'at its record cap' : 'near its record cap');
        expect(found?.text).toContain(STORE);
        expect(found?.text).toContain('move the file away');
        expect(found?.text).toContain('every guard on');
        expect(found?.text).toContain('prefix records of every node');
      }
      expect(deps.files.get(STORE)).toBe(text);
    },
  );

  it.each([HOME, '/alias-state'])(
    'gives the state-folder step for a store place at %s', async (stateHome) => {
      const deps = await initialized({ links: { '/alias-state': HOME } });
      const changed = { ...deps, env: { ...deps.env, [env.stateHome]: stateHome } };
      registerRoot(changed, HOME, 'demo', [], 'own');
      const found = await guardCheck(changed);
      expect(found?.level).toBe('fail');
      expect(found?.text).toContain('Set XDG_STATE_HOME to another absolute folder');
      expect(found?.text).not.toContain('move the file away');
    },
  );

  it('fails on a store fault and states the recovery effect', async () => {
    const deps = await initialized();
    deps.seed(STORE, 'invalid');
    const found = await guardCheck(deps);
    expect(found?.level).toBe('fail');
    expect(found?.text).toContain(STORE);
    expect(found?.text).toContain('30 off values do not take effect.');
    expect(found?.text).not.toContain('factory guard set --all off');
    expect(found?.text).toContain('move the file away');
    expect(found?.text).toContain('every guard on');
    expect(found?.text).toContain('prefix records of every node');
  });

  it('fails when the owner prefix differs from its record', async () => {
    const deps = await initialized();
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: {},
      prefix: { hash: sha256Hex(sampleConfig().core.owner.prefix), at: '2030-01-02T03:04:05.678Z' },
    }] }));
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, owner: { ...config.core.owner, prefix: `${config.core.owner.prefix} Extra` } } });
    expect(await guardCheck(deps)).toMatchObject({ level: 'fail', text: expect.stringContaining('owner prefix differs') });
  });

  it('reads the guard store once even with all guards on', async () => {
    const deps = await initialized();
    deps.seed(STORE, JSON.stringify({ schema: 1, records: [] }));
    const counted = countReadsOf(deps, STORE);
    expect((await runDoctor(counted.deps, { home: HOME })).ok).toBe(true);
    expect(counted.count()).toBe(1);
  });

  it('keeps both text checks on when the guard store cannot be read', async () => {
    const deps = makeDeps();
    const config = withGuards(guards);
    writeConfig(deps, config);
    seedBlocks(deps, config, {});
    deps.seed(STORE, 'invalid');
    const counted = countReadsOf(deps, STORE);
    const result = await runDoctor(counted.deps, { home: HOME });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const size = composeRoleText(workerFileTemplatesFor(config, null, allOn)).length;
    expect(result.value.json).toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ id: checkIds.blocks, level: 'ok' }),
      expect.objectContaining({ id: checkIds.roleDelivery, level: 'ok', text: expect.stringContaining(`role text ${size} of`) }),
    ]) });
    expect(counted.count()).toBe(1);
  });
});

describe('doctor: config, version and state', () => {
  it('reports a valid config and current versions', async () => {
    const deps = await initialized();
    const config = await inspectConfig(deps, HOME);
    expect(checkConfig(config)).toEqual({ id: 'config', level: 'ok', text: 'factory.yaml and factory.local.yaml are valid' });
    expect(checkConfigVersion(config)).toMatchObject({ id: 'config-version', level: 'ok' });
    expect(checkState(await inspectState(deps, HOME))).toMatchObject({ id: 'state', level: 'ok' });
  });

  it('fails when the config is missing, does not parse or is invalid', async () => {
    const deps = await initialized();
    deps.files.delete(`${HOME}/factory.yaml`);
    expect(checkConfig(await inspectConfig(deps, HOME))).toMatchObject({ level: 'fail', text: 'factory.yaml not found' });

    deps.files.set(`${HOME}/factory.yaml`, 'a: [1\n');
    expect(checkConfig(await inspectConfig(deps, HOME))).toMatchObject({ level: 'fail' });

    deps.files.set(`${HOME}/factory.yaml`, renderConfig(sampleConfig()).shared.replace('effort: high', 'effort: wild'));
    const invalid = checkConfig(await inspectConfig(deps, HOME));
    expect(invalid.level).toBe('fail');
    expect(invalid.text).toContain('session.effort');
  });

  it('fails, and names init, when the local file is missing next to the shared file', async () => {
    const deps = await initialized();
    deps.files.delete(`${HOME}/factory.local.yaml`);
    const state = await inspectConfig(deps, HOME);
    const result = checkConfig(state);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('factory.local.yaml not found');
    expect(result.text).toContain('factory init');
    expect(checkConfigVersion(state)).toMatchObject({ level: 'warn', text: 'not checked: factory.local.yaml is not valid' });
  });

  it('fails, and names the local file, when the local file is invalid', async () => {
    const deps = await initialized();
    const path = `${HOME}/factory.local.yaml`;
    deps.files.set(path, (deps.files.get(path) ?? '').replace('proxy: none', 'proxy: nowhere'));
    const result = checkConfig(await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('factory.local.yaml is invalid');
    expect(result.text).toContain('session.proxy');
  });

  it('fails, and names the key and the local file, for a local key in the shared file', async () => {
    const deps = await initialized();
    const path = `${HOME}/factory.yaml`;
    deps.files.set(path, `${deps.files.get(path) ?? ''}proxies: []\n`);
    const result = checkConfig(await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('proxies: is a local key');
    expect(result.text).toContain('factory.local.yaml');
  });

  it('fails the version check for a schema that is newer, and warns when it cannot check', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'schema: 3\n');
    const newer = await inspectConfig(deps, HOME);
    expect(checkConfig(newer).level).toBe('ok');
    expect(checkConfigVersion(newer)).toMatchObject({ level: 'fail' });
    expect(checkConfigVersion(newer).text).toContain('Upgrade factory.');

    deps.files.set(`${HOME}/factory.yaml`, 'a: [1\n');
    expect(checkConfigVersion(await inspectConfig(deps, HOME)).level).toBe('warn');
  });

  it('fails the version check for a schema 1 file and points to the upgrade command', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'schema: 1\n');
    const older = await inspectConfig(deps, HOME);
    expect(checkConfigVersion(older)).toMatchObject({ level: 'fail' });
    expect(checkConfigVersion(older).text).toContain('factory upgrade');
  });

  it('fails the state check for a missing, broken or newer node.json', async () => {
    const deps = await initialized();
    const path = `${HOME}/.factory/node.json`;
    const original = deps.files.get(path) ?? '';

    deps.files.delete(path);
    expect(checkState(await inspectState(deps, HOME))).toMatchObject({ level: 'fail', text: '.factory/node.json not found' });
    deps.files.set(path, '{');
    expect(checkState(await inspectState(deps, HOME)).level).toBe('fail');
    deps.files.set(path, original.replace(/"schema_version": \d+/, '"schema_version": 5'));
    const newer = checkState(await inspectState(deps, HOME));
    expect(newer.level).toBe('fail');
    expect(newer.text).toContain('Upgrade factory.');
  });
});

describe('doctor: blocks', () => {
  it('is ok when all managed blocks are intact', async () => {
    const deps = await initialized();
    expect(checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks))).toMatchObject({
      id: 'blocks',
      level: 'ok',
      text: '8 managed blocks are intact',
    });
  });

  it('reports ok for owner text when the marker hash matches', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, (deps.files.get(CLAUDE_MD) ?? '').replace('Coordinate. Do not produce.', 'Do as you like.'));

    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));

    expect(result).toMatchObject({ id: 'blocks', level: 'ok', text: '8 managed blocks need no update' });
  });

  it('warns about an edited role with a different marker hash and names upgrade', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, (deps.files.get(CLAUDE_MD) ?? '').replace('Coordinate. Do not produce.', 'Do as you like.'));
    const next = layer1Blocks.map((block) => block.name === 'coordinator' ? { ...block, body: `${block.body}\nNew package text.\n` } : block);

    const result = checkBlocks(await inspectBlocks(deps, HOME, next));

    expect(result).toMatchObject({
      id: 'blocks', level: 'warn', text: `coordinator (edited, in ${CLAUDE_MD}). Run "factory upgrade".`,
    });
  });

  it('warns when a role block or its file is missing', async () => {
    const deps = await initialized();
    deps.files.delete(`${HOME}/.factory/roles/worker.md`);
    const missing = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks));
    expect(missing.level).toBe('warn');
    expect(missing.text).toContain('worker (missing');
  });

  describe('a block that the file lacks', () => {
    const NODE_JSON = `${HOME}/.factory/node.json`;

    /** Cut the work rules block out of the coordinator file. */
    const cutWorkRules = (deps: FakeDeps): void => {
      const text = deps.files.get(CLAUDE_MD) ?? '';
      const parsed = parseBlocks(text);
      const block = parsed.ok ? parsed.value.find((candidate) => candidate.name === 'work-rules') : undefined;
      expect(block).toBeDefined();
      if (block !== undefined) deps.files.set(CLAUDE_MD, `${text.slice(0, block.start)}${text.slice(block.end)}`);
    };

    /** Take the name of a block out of the record of the node state. */
    const forget = (deps: FakeDeps, name: string): void => {
      const state = JSON.parse(deps.files.get(NODE_JSON) ?? '{}') as { blocks: Record<string, number> };
      expect(state.blocks[name]).toBeDefined();
      delete state.blocks[name];
      deps.files.set(NODE_JSON, `${JSON.stringify(state, null, 2)}\n`);
    };

    const allNames = layer1Blocks.map((template) => template.name);

    it('names the upgrade command when the state never recorded the block', async () => {
      const deps = await initialized();
      cutWorkRules(deps);
      const result = checkBlocks(
        await inspectBlocks(deps, HOME, layer1Blocks),
        new Set(allNames.filter((name) => name !== 'work-rules')),
      );
      expect(result.level).toBe('warn');
      expect(result.text).toContain('work-rules (missing');
      expect(result.text).toContain('Run "factory upgrade".');
      expect(result.text).not.toContain('--overwrite work-rules');
    });

    it('names the overwrite command when the state never recorded the block and its file is not there', async () => {
      const deps = await initialized();
      deps.files.delete(CLAUDE_MD);
      const result = checkBlocks(
        await inspectBlocks(deps, HOME, layer1Blocks),
        new Set(allNames.filter((name) => name !== 'work-rules')),
      );
      expect(result.text).toContain('work-rules (missing');
      expect(result.text).toContain('Run "factory upgrade --overwrite work-rules" to add it.');
    });

    it('names the overwrite command for a safety block that the state never recorded', async () => {
      const deps = await initialized();
      const text = deps.files.get(CLAUDE_MD) ?? '';
      const parsed = parseBlocks(text);
      const block = parsed.ok ? parsed.value.find((candidate) => candidate.name === 'safety') : undefined;
      expect(block).toBeDefined();
      if (block !== undefined) deps.files.set(CLAUDE_MD, `${text.slice(0, block.start)}${text.slice(block.end)}`);
      const result = checkBlocks(
        await inspectBlocks(deps, HOME, layer1Blocks),
        new Set(allNames.filter((name) => name !== 'safety')),
      );
      expect(result.level).toBe('fail');
      expect(result.text).toContain('safety (missing');
      expect(result.text).toContain('Run "factory upgrade --overwrite safety" to add it.');
      expect(result.text).not.toContain('Run "factory upgrade".');
    });

    it('keeps the overwrite command when the state records the block', async () => {
      const deps = await initialized();
      cutWorkRules(deps);
      const result = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks), new Set(allNames));
      expect(result.text).toContain('work-rules (missing');
      expect(result.text).toContain('Run "factory upgrade --overwrite work-rules" to add it.');
    });

    it('counts every block as recorded when no record is known', async () => {
      const deps = await initialized();
      cutWorkRules(deps);
      const result = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks), null);
      expect(result.text).toContain('Run "factory upgrade --overwrite work-rules" to add it.');
    });

    it('reads the record from the state file of the node', async () => {
      const deps = await initialized();
      cutWorkRules(deps);
      const recorded = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
      expect(recorded.text).toContain('Run "factory upgrade --overwrite work-rules" to add it.');
      forget(deps, 'work-rules');
      const forgotten = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
      expect(forgotten.level).toBe('warn');
      expect(forgotten.text).toContain('work-rules (missing');
      expect(forgotten.text).toContain('Run "factory upgrade".');
      expect(forgotten.text).not.toContain('--overwrite work-rules');
    });
  });

  it('fails when the markers of the file that holds the safety block are broken', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, '<!-- factory:begin x v1 sha256=zz -->\n');
    const broken = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks));
    expect(broken.level).toBe('fail');
    expect(broken.text).toContain('coordinator (malformed');
    expect(broken.text).toContain('safety (malformed');
  });

  describe('the safety block', () => {
    const editSafety = (deps: FakeDeps): void => {
      const claude = deps.files.get(CLAUDE_MD) ?? '';
      const at = claude.indexOf('<!-- factory:begin safety');
      expect(at).toBeGreaterThan(-1);
      deps.files.set(CLAUDE_MD, `${claude.slice(0, at)}${claude.slice(at).replace('Never skip permissions', 'Skip permissions')}`);
    };

    it('fails when the text does not match the hash of its marker, and names the command that puts it back and keeps the old text', async () => {
      const deps = await initialized();
      editSafety(deps);
      const result = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('safety (edited, in /w/node/coordinator/CLAUDE.md)');
      expect(result.text).toContain('Run "factory upgrade --overwrite safety" to replace the text. It keeps the old text in a backup file.');
    });

    it('fails when the file has no safety block', async () => {
      const deps = await initialized();
      const claude = deps.files.get(CLAUDE_MD) ?? '';
      const at = claude.indexOf('<!-- factory:begin safety');
      const end = claude.indexOf('<!-- factory:end safety -->') + '<!-- factory:end safety -->'.length;
      deps.files.set(CLAUDE_MD, `${claude.slice(0, at)}${claude.slice(end)}`);
      const result = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('safety (missing, in /w/node/coordinator/CLAUDE.md)');
      expect(result.text).toContain('Run "factory upgrade --overwrite safety" to add it.');
    });

    it('fails when the file is not there', async () => {
      const deps = await initialized();
      deps.files.delete(CLAUDE_MD);
      const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('safety (missing');
    });

    it('fails the node check and the whole run for an edited block, and names the command in one line', async () => {
      const deps = await initialized();
      editSafety(deps);
      const output = await doctor(deps);
      expect(output.failed).toBe(true);
      const blocks = output.lines.find((line) => line.text.startsWith('blocks '));
      expect(blocks?.level).toBe('fail');
      expect(blocks?.text).toContain('factory upgrade --overwrite safety');
    });

    it('fails for an edited prefix line, because the owner prefix is part of the block', async () => {
      const deps = await initialized();
      const claude = deps.files.get(CLAUDE_MD) ?? '';
      expect(claude).toContain('- The owner prefix is');
      deps.files.set(CLAUDE_MD, claude.replace(/- The owner prefix is `[^`]*`/, '- The owner prefix is `[From anyone]`'));
      const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('safety (edited');
    });

    it('warns about a newer edited role block even when the marker hash matches', async () => {
      const deps = await initialized();
      const claude = (deps.files.get(CLAUDE_MD) ?? '')
        .replace(/(factory:begin coordinator v)(\d+)/, (_, marker: string, version: string) => `${marker}${Number(version) + 1}`)
        .replace('Coordinate. Do not produce.', 'Do as you like.');
      deps.files.set(CLAUDE_MD, claude);

      const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));

      expect(result.level).toBe('warn');
      expect(result.text).toContain('coordinator (edited');
    });
  });

  it('keeps the text of the owner out of the verdict', async () => {
    const deps = await initialized();
    const path = CLAUDE_MD;
    deps.files.set(path, `My own rules.\n\n${deps.files.get(path) ?? ''}\nMore of my rules.\n`);
    expect(checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks)).level).toBe('ok');
  });
});

describe('doctor: the blocks of a layer', () => {
  const setLayer = (deps: FakeDeps, layer: number): void => {
    const path = `${HOME}/factory.yaml`;
    deps.files.set(path, (deps.files.get(path) ?? '').replace('layer: 1', `layer: ${layer}`));
  };

  const nodeBlocks = async (deps: FakeDeps) => checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));

  it('checks the core and setup blocks of a node on layer 1', async () => {
    const deps = await initialized();
    expect(await nodeBlocks(deps)).toMatchObject({ id: 'blocks', level: 'ok', text: '8 managed blocks are intact' });
  });

  it('warns that the role block does not match when the layer was changed by hand', async () => {
    const deps = await initialized();
    setLayer(deps, 2);
    const result = await nodeBlocks(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('coordinator (intact, in /w/node/coordinator/CLAUDE.md)');
    expect(result.text).toContain('needs the block manager');
  });

  const WORKER_FILE = `${HOME}/.factory/roles/worker.md`;

  /** The text of the file that holds the blocks of this target, as `init` writes it. */
  const fileOf = (target: 'claudeFile' | 'workerFile'): string => {
    const blocks = layer2Blocks
      .filter((block) => block.target === target)
      .map((block) => {
        const rendered = renderBlock(block);
        if (!rendered.ok) throw new Error(rendered.error.message);
        return rendered.value;
      });
    return `${blocks.join('\n\n')}\n`;
  };

  it('is ok for the core and setup blocks of layer 2', async () => {
    const deps = await initialized();
    setLayer(deps, 2);
    deps.files.set(CLAUDE_MD, fileOf('claudeFile'));
    deps.files.set(WORKER_FILE, fileOf('workerFile'));
    expect(await nodeBlocks(deps)).toMatchObject({ level: 'ok', text: '7 managed blocks are intact' });
  });

  it('warns that a node on layer 2 from before has no worker file, and names the commands that add it', async () => {
    const deps = await initialized();
    setLayer(deps, 2);
    deps.files.set(CLAUDE_MD, fileOf('claudeFile'));
    deps.files.delete(WORKER_FILE);
    const result = await nodeBlocks(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`worker (missing, in ${WORKER_FILE})`);
    expect(result.text).toContain('Run "factory upgrade --overwrite worker" to add it.');
    expect(result.text).toContain('Run "factory upgrade".');
  });

  it('does not check the blocks when the config is not valid', async () => {
    const deps = await initialized();
    deps.files.delete(`${HOME}/factory.yaml`);
    expect(await nodeBlocks(deps)).toMatchObject({ id: 'blocks', level: 'warn', text: 'not checked: factory.yaml is not valid' });
  });

  describe('with a delegated value in the local file', () => {
    const STORE = '/state/factory/owner-records.json';

    const delegateInLocalFile = (deps: FakeDeps): void => {
      const path = `${HOME}/factory.local.yaml`;
      const text = deps.files.get(path) ?? '';
      expect(text).toContain('merge: owner');
      deps.files.set(path, text.replace('merge: owner', 'merge: delegated'));
    };

    const record = (point: string, mode: string): string =>
      `${JSON.stringify({ schema: 1, records: [{ kind: 'delegation', node: 'demo', root: HOME, point, mode, at: '2030-01-01T00:00:00.000Z' }] })}\n`;

    it('checks the blocks against the owner text when no record backs the value', async () => {
      const deps = await initialized();
      delegateInLocalFile(deps);
      expect(await nodeBlocks(deps)).toMatchObject({ id: 'blocks', level: 'ok', text: '8 managed blocks are intact' });
    });

    it('checks the blocks against the owner text when a record file lies inside the folder only', async () => {
      const deps = await initialized();
      delegateInLocalFile(deps);
      deps.seed(`${HOME}/owner-records.json`, record('merge', 'delegated'));
      expect(await nodeBlocks(deps)).toMatchObject({ level: 'ok' });
    });

    it('checks the blocks against the delegated text when a delegation record backs the value', async () => {
      const deps = await initialized();
      delegateInLocalFile(deps);
      deps.seed(STORE, record('merge', 'delegated'));
      const result = await nodeBlocks(deps);
      expect(result.level).toBe('warn');
      expect(result.text).toContain('coordinator');
    });

    it('checks the blocks against the owner text when the newest record has the mode owner', async () => {
      const deps = await initialized();
      delegateInLocalFile(deps);
      deps.seed(STORE, record('merge', 'owner'));
      expect(await nodeBlocks(deps)).toMatchObject({ level: 'ok' });
    });
  });
});

describe('doctor: secrets', () => {
  const secret = FAKE_GITHUB_TOKEN;

  it('is ok for a clean config', async () => {
    const deps = await initialized();
    expect(checkSecrets(await inspectConfig(deps, HOME))).toMatchObject({ id: 'secrets', level: 'ok' });
  });

  it('is ok for a long mixed-case doc folder path with digits', async () => {
    const deps = await initialized();
    const local = `${HOME}/factory.local.yaml`;
    deps.seed(local, `${deps.files.get(local)}\ndoc_folders: { guides: /Users/example/Work/Project2024/DesignNotes2 }\n`);
    expect(checkSecrets(await inspectConfig(deps, HOME))).toMatchObject({ id: 'secrets', level: 'ok' });
  });

  it('fails and names the key, never the value', async () => {
    const deps = await initialized();
    const sample = sampleConfig();
    const project = { ...sample.recipe.projects[0]!, heavy_test: `curl -H ${secret}` };
    writeConfig(deps, { ...sample, recipe: { ...sample.recipe, projects: [project] } });
    const result = checkSecrets(await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('recipe.projects.0.heavy_test');
    expect(result.text).not.toContain('ghp_');
  });

  describe('the address of a node link', () => {
    const withLinks = (parent: string, child: string): FactoryConfig => {
      const config = sampleConfig();
      return {
        ...config,
        core: {
          ...config.core,
          node: { id: 'mgr', layer: 2 },
          parent: { id: 'up', address: parent },
          children: [{ id: 'web', address: child }],
        },
      };
    };

    it('is ok for a long file address of this machine', async () => {
      const deps = await initialized();
      const address = 'file:///Users/example/Work/payments-team-factory-2';
      writeConfig(deps, withLinks(address, address));
      expect(checkSecrets(await inspectConfig(deps, HOME))).toMatchObject({ id: 'secrets', level: 'ok' });
    });

    it('fails and names the key when the address holds a token, never the value', async () => {
      const deps = await initialized();
      writeConfig(deps, withLinks('file:///w/up', `file:///Users/example/${secret}`));
      const result = checkSecrets(await inspectConfig(deps, HOME));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('children.0.address');
      expect(result.text).not.toContain('ghp_');
    });
  });

  it('scans a config that is invalid for other reasons', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, `schema: 1\nextra: ${secret}\n`);
    const result = checkSecrets(await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('extra');
  });

  it('warns when the config does not parse', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, `a: [${secret}\n`);
    expect(checkSecrets(await inspectConfig(deps, HOME)).level).toBe('warn');
  });
});

describe('doctor: root checks and the settings of the session folders', () => {
  const BYPASS = '{"permissions":{"defaultMode":"bypassPermissions"}}';
  const ROOT_CHECKS = ['root-repo', 'root-files', 'project-paths', 'permission-mode', 'delegations'];

  const checksOf = async (deps: FakeDeps): Promise<readonly CheckResult[]> => (await doctor(deps)).json['checks'] as CheckResult[];

  const textOfCheck = (results: readonly CheckResult[], id: string): string => results.find((result) => result.id === id)?.text ?? '';

  /** The config with a proxy that the session uses. The root stays the own root that init registered. */
  const useProxy = (deps: FakeDeps): void => {
    const sample = sampleConfig();
    seedConfig(deps, HOME, {
      ...sample,
      core: {
        ...sample.core,
        session: { ...sample.core.session, proxy: 'local' },
        proxies: [{ id: 'local', base_url: 'http://127.0.0.1:8787/v1', health: '/health', on_fail: 'stop' }],
      },
    });
  };

  it('has the five root checks, all ok, on a fresh node with no settings folder', async () => {
    const deps = await initialized();
    const results = await checksOf(deps);
    for (const id of ROOT_CHECKS) expect(levelOf(results, id)).toBe('ok');
  });

  it.each([
    ['bypassPermissions as the default mode', BYPASS],
    ['the skip flag in a command', '{"env":{"X":"--dangerously-skip-permissions"}}'],
    ['the skip prompt setting', '{"skipDangerousModePermissionPrompt": true}'],
  ])('fails for %s in settings.local.json', async (_name, json) => {
    const deps = await initialized();
    deps.seed(`${HOME}/.claude/settings.local.json`, json);
    const output = await doctor(deps);
    const results = output.json['checks'] as CheckResult[];
    expect(levelOf(results, 'permission-mode')).toBe('fail');
    expect(textOfCheck(results, 'permission-mode')).toContain('.claude/settings.local.json');
    expect(output.failed).toBe(true);
  });

  it('checks settings.json too, and ignores other files and safe settings', async () => {
    const deps = await initialized();
    deps.seed(`${HOME}/.claude/settings.json`, '{"permissions":{"disableBypassPermissionsMode":"disable"}}');
    deps.seed(`${HOME}/.claude/notes.txt`, 'bypassPermissions');
    expect(levelOf(await checksOf(deps), 'permission-mode')).toBe('ok');
    deps.seed(`${HOME}/.claude/settings.json`, BYPASS);
    expect(textOfCheck(await checksOf(deps), 'permission-mode')).toContain('.claude/settings.json');
  });

  it('checks the coordinator folder and names the file', async () => {
    const deps = await initialized();
    deps.seed(`${HOME}/coordinator/.claude/settings.local.json`, BYPASS);
    const results = await checksOf(deps);
    expect(levelOf(results, 'permission-mode')).toBe('fail');
    expect(textOfCheck(results, 'permission-mode')).toContain('coordinator/.claude/settings.local.json');
  });

  it('checks a Claude settings path that the root repo tracks, at any depth', async () => {
    const tracked = 'tools/deep/.claude/settings.json';
    const deps = await initialized({ git: { tracked: { [HOME]: [tracked] } } });
    deps.seed(`${HOME}/${tracked}`, BYPASS);
    const results = await checksOf(deps);
    expect(levelOf(results, 'permission-mode')).toBe('fail');
    expect(textOfCheck(results, 'permission-mode')).toContain(tracked);
  });

  it('fails for the proxy variable and for a hook in the settings of a session folder', async () => {
    const proxy = await initialized();
    proxy.seed(`${HOME}/coordinator/.claude/settings.local.json`, '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:1"}}');
    const proxyResults = await checksOf(proxy);
    expect(levelOf(proxyResults, 'permission-mode')).toBe('fail');
    expect(textOfCheck(proxyResults, 'permission-mode')).toContain('ANTHROPIC_BASE_URL');

    const hook = await initialized();
    hook.seed(`${HOME}/coordinator/.claude/settings.local.json`, '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}');
    const hookResults = await checksOf(hook);
    expect(levelOf(hookResults, 'permission-mode')).toBe('fail');
    expect(textOfCheck(hookResults, 'permission-mode')).toContain('hooks');
  });

  it('fails, and names the command that fixes it, when git can not answer the ignore question', async () => {
    const deps = await initialized();
    const broken: FakeDeps = {
      ...deps,
      run: async (command, args, options) =>
        args.includes('check-ignore') ? exited(128, '', 'fatal: check-ignore failed') : deps.run(command, args, options),
    };
    const output = await doctor(broken);
    expect(levelOf(output.json['checks'] as CheckResult[], 'root-repo')).toBe('fail');
    expect(textOfCheck(output.json['checks'] as CheckResult[], 'root-repo')).toContain('run "factory doctor"');
    expect(output.failed).toBe(true);
  });

  it('fails when the root repo tracks the local file', async () => {
    const deps = await initialized({ git: { tracked: { [HOME]: ['factory.local.yaml', 'factory.yaml'] } } });
    const output = await doctor(deps);
    const results = output.json['checks'] as CheckResult[];
    expect(levelOf(results, 'root-repo')).toBe('fail');
    expect(textOfCheck(results, 'root-repo')).toContain('git rm --cached');
    expect(output.failed).toBe(true);
  });

  it('fails when the tracked files of a received root have no setup acceptance at all, and names init', async () => {
    const deps = await initialized({ git: { tracked: { [HOME]: ['scripts/run.sh', 'factory.yaml'] } } });
    registerRoot(deps, HOME, 'demo', [], 'received');
    deps.seed(`${HOME}/scripts/run.sh`, 'echo hi\n');
    await deps.fs.remove(ACCEPTANCES);
    const results = await checksOf(deps);
    expect(levelOf(results, 'root-repo')).toBe('fail');
    expect(textOfCheck(results, 'root-repo')).toContain('Run "factory init" in a terminal window');
    expect(textOfCheck(results, 'root-repo')).toContain('scripts/run.sh');
  });

  it('fails when the tracked files of a received root changed after an older acceptance, and names the accept command', async () => {
    const deps = await initialized({ git: { tracked: { [HOME]: ['scripts/run.sh', 'factory.yaml'] } } });
    registerRoot(deps, HOME, 'demo', [], 'received');
    deps.seed(`${HOME}/scripts/run.sh`, 'echo hi\n');
    const results = await checksOf(deps);
    expect(levelOf(results, 'root-repo')).toBe('fail');
    expect(textOfCheck(results, 'root-repo')).toContain(
      'Run "factory start" or "factory upgrade" in a terminal window outside a factory session.',
    );
    expect(textOfCheck(results, 'root-repo')).toContain('scripts/run.sh');
  });

  it.each([
    ['a changed tracked file', 'scripts/run.sh', 'echo one\n', 'echo two\n'],
    ['a changed tracked MCP config file', '.mcp.json', '{"mcpServers":{}}\n', '{"mcpServers":{"a":{}}}\n'],
  ])('fails for %s on a received root and never accepts it, also on a terminal window', async (_name, path, before, after) => {
    const deps = await initialized({ git: { tracked: { [HOME]: [path, 'factory.yaml'] } } });
    registerRoot(deps, HOME, 'demo', [], 'received');
    deps.seed(`${HOME}/${path}`, before);
    await acceptFiles(deps, HOME, 'demo', [path]);
    deps.seed(`${HOME}/${path}`, after);
    const stored = deps.files.get(ACCEPTANCES);
    const asking = { ...deps, stdinIsTTY: true, stdoutIsTTY: true, prompt: async () => ok('y') };
    const results = (await runDoctor(asking, { home: HOME }).then((result) => (result.ok ? result.value : null)))?.json['checks'] as CheckResult[];
    expect(levelOf(results, 'root-repo')).toBe('fail');
    expect(textOfCheck(results, 'root-repo')).toContain(path);
    expect(textOfCheck(results, 'root-repo')).toContain('Run "factory start" or "factory upgrade"');
    expect(deps.prompts).toEqual([]);
    expect(deps.files.get(ACCEPTANCES)).toBe(stored);
  });

  it('fails for a change of the setup text of an own root with the same line, and for a text with no acceptance at all', async () => {
    const deps = await initialized();
    deps.seed(`${HOME}/setup/coordinator.md`, 'A changed rule.\n');
    const changed = await checksOf(deps);
    expect(levelOf(changed, 'root-repo')).toBe('fail');
    expect(textOfCheck(changed, 'root-repo')).toContain('the setup text changed since the owner accepted it: setup/coordinator.md');
    expect(textOfCheck(changed, 'root-repo')).toContain('Run "factory start" or "factory upgrade" in a terminal window outside a factory session.');
    await deps.fs.remove(ACCEPTANCES);
    const none = await checksOf(deps);
    expect(textOfCheck(none, 'root-repo')).toContain('the owner has not accepted the setup text');
    expect(textOfCheck(none, 'root-repo')).toContain('Run "factory init" in a terminal window and accept the files.');
  });

  it('passes for the setup text that init accepted, and for a root with no setup text', async () => {
    const deps = await initialized();
    expect(levelOf(await checksOf(deps), 'root-repo')).toBe('ok');
    await deps.fs.remove(`${HOME}/setup`);
    await deps.fs.remove(ACCEPTANCES);
    expect(levelOf(await checksOf(deps), 'root-repo')).toBe('ok');
  });

  it('prints the mode of each approval point on the delegations line', async () => {
    const results = await checksOf(await initialized());
    expect(levelOf(results, 'delegations')).toBe('ok');
    expect(textOfCheck(results, 'delegations')).toContain('merge: owner');
    expect(textOfCheck(results, 'delegations')).toContain('release: owner');
  });

  it('sends no proxy health request when a root check fails, and the proxy line gives the reason', async () => {
    const deps = await initialized();
    useProxy(deps);
    deps.seed(`${HOME}/.claude/settings.local.json`, BYPASS);
    const results = await checksOf(deps);
    expect(deps.fetched).toEqual([]);
    expect(levelOf(results, 'proxy')).toBe('warn');
    expect(textOfCheck(results, 'proxy')).toContain('a check of the factory folder failed');
  });

  it('still sends the proxy health request when the root checks pass', async () => {
    const deps = await initialized();
    useProxy(deps);
    await checksOf(deps);
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health']);
  });
});

describe('doctor: proxy variable in the shell', () => {
  it('warns when the variable is set, and names only the variable', () => {
    const value = 'http://user:topsecret@proxy.example.com:9';
    const result = checkProxyEnv(makeDeps({ env: { ANTHROPIC_BASE_URL: value } }));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('ANTHROPIC_BASE_URL');
    expect(result.text).not.toContain('topsecret');
    expect(result.text).not.toContain('proxy.example.com');
  });

  it('is ok when the variable is not set or is empty', () => {
    expect(checkProxyEnv(makeDeps()).level).toBe('ok');
    expect(checkProxyEnv(makeDeps({ env: { ANTHROPIC_BASE_URL: '' } })).level).toBe('ok');
  });
});

describe('doctor: proxies', () => {
  const withProxies = (onFail: 'stop' | 'direct', workers: FactoryConfig['core']['workers'] = {}): FactoryConfig => {
    const sample = sampleConfig();
    return {
      ...sample,
      core: {
        ...sample.core,
        session: { ...sample.core.session, proxy: 'local' },
        proxies: [
          { id: 'local', base_url: 'http://127.0.0.1:8787/v1', health: '/health', on_fail: onFail },
          { id: 'spare', base_url: 'http://127.0.0.1:9999', health: '/health', on_fail: 'stop' },
        ],
        workers,
      },
    };
  };

  const stateOf = async (deps: FakeDeps, config: FactoryConfig) => {
    writeConfig(deps, config);
    return inspectConfig(deps, HOME);
  };

  it('says that no proxy is in use when the session names none', async () => {
    const deps = await initialized();
    const results = await checkProxies(deps, await inspectConfig(deps, HOME));
    expect(results).toEqual([{ id: 'proxy', level: 'ok', text: 'no proxy is in use' }]);
  });

  it('is ok when the proxy answers below 500, and sends one request to the health URL', async () => {
    const deps = makeDeps({ fetch: () => ok({ status: 404 }) });
    const results = await checkProxies(deps, await stateOf(deps, withProxies('stop')));
    expect(results).toEqual([{ id: 'proxy:local', level: 'ok', text: 'local (127.0.0.1:8787) answers' }]);
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health']);
  });

  it('fails when the proxy is down and on_fail is stop', async () => {
    const deps = makeDeps();
    const [result] = await checkProxies(deps, await stateOf(deps, withProxies('stop')));
    expect(result?.level).toBe('fail');
    expect(result?.text).toContain('local (127.0.0.1:8787) does not answer');
  });

  it('warns when the proxy is down and on_fail is direct', async () => {
    const deps = makeDeps({ fetch: () => ok({ status: 500 }) });
    const [result] = await checkProxies(deps, await stateOf(deps, withProxies('direct')));
    expect(result?.level).toBe('warn');
    expect(result?.text).toContain('on_fail is direct');
  });

  const proxyStates = guardStatesOf(guardIds.proxy).flatMap(([state, setup, on]) =>
    (['stop', 'direct'] as const).map((onFail) => [state, onFail, setup, on] as const));
  it.each(proxyStates)('names what a launch does with a proxy that is down while the proxy guard is %s and on_fail is %s', async (_state, onFail, setup, on) => {
    const deps = await initialized({ git: { committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    const off = setup.off ?? [];
    const proxied = withGuardsOff(withProxies(onFail), off);
    writeConfig(deps, { ...proxied, recipe: { ...proxied.recipe, projects: [] } });
    if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText(proxied.core.node.id, HOME, off, deps.now()));
    const found = ((await doctor(deps)).json['checks'] as CheckResult[]).find((entry) => entry.id === 'proxy:local');
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health']);
    if (!on) {
      expect(found).toMatchObject({ level: 'warn', text: expect.stringContaining(guardDoctorWords.proxyOff) });
      expect(guardDoctorWords.proxyOff).toBe('The guard proxy is off, so sessions start with this proxy and no health check.');
    } else if (onFail === 'direct') {
      expect(found).toMatchObject({ level: 'warn', text: expect.stringContaining('on_fail is direct: sessions start without it.') });
    } else {
      expect(found).toMatchObject({ level: 'fail', text: expect.stringContaining('Start the proxy') });
    }
    if (on) expect(found?.text).not.toContain(guardDoctorWords.proxyOff);
    else expect(found?.text).not.toContain('without it');
  });

  it('keeps separate results in text and JSON when two proxy ids use one address', async () => {
    let requests = 0;
    const deps = await initialized({ fetch: () => ok({ status: ++requests === 1 ? 200 : 503 }) });
    const sample = withProxies('stop', { 'web-search': { proxy: 'spare' } });
    const proxies = sample.core.proxies.map((proxy) => ({ ...proxy, base_url: 'http://127.0.0.1:8787/v1' }));
    writeConfig(deps, { ...sample, core: { ...sample.core, proxies }, recipe: { ...sample.recipe, projects: [] } });
    const output = await doctor(deps);
    const expected = [
      { id: 'proxy:local', level: 'ok', text: 'local (127.0.0.1:8787) answers' },
      { id: 'proxy:spare', level: 'fail', text: 'spare (127.0.0.1:8787) does not answer. Start the proxy, or set proxy to none for the session.' },
    ];
    const checks = output.json['checks'] as readonly CheckResult[];
    expect(checks.filter(({ id }) => id.startsWith('proxy:'))).toEqual(expected);
    const width = Math.max(...checks.map(({ id }) => id.length));
    expect(output.lines.filter(({ text }) => text.startsWith('proxy:'))).toEqual(
      expected.map(({ id, level, text }) => ({ level, text: `${id.padEnd(width)}  ${text}` })),
    );
    expect(requests).toBe(2);
  });

  it('checks a proxy that only a worker uses, and skips a proxy that nothing uses', async () => {
    const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
    const used = withProxies('stop', { 'web-search': { proxy: 'spare' } });
    const config = { ...used, core: { ...used.core, session: { ...sampleConfig().core.session } } };
    const results = await checkProxies(deps, await stateOf(deps, config));
    expect(results.map((result) => result.id)).toEqual(['proxy:spare']);
  });

  describe('the host of the proxy', () => {
    const withBaseUrl = (baseUrl: string, onFail: 'stop' | 'direct' = 'stop'): FactoryConfig => {
      const config = withProxies(onFail);
      return {
        ...config,
        core: {
          ...config.core,
          proxies: config.core.proxies.map((proxy) => (proxy.id === 'local' ? { ...proxy, base_url: baseUrl } : proxy)),
        },
      };
    };

    it('warns with the fix when the host of a proxy in use is not loopback', async () => {
      const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
      const results = await checkProxies(deps, await stateOf(deps, withBaseUrl('https://proxy.example.com/secret-path')));
      expect(results).toHaveLength(1);
      const [result] = results;
      expect(result?.id).toBe('proxy:local');
      expect(result?.level).toBe('warn');
      expect(result?.text).toContain('local (proxy.example.com:443) answers');
      expect(result?.text).toContain('is not 127.0.0.1, ::1 or localhost');
      expect(result?.text).toContain('set proxy to none for the session');
      expect(result?.text).not.toContain('secret-path');
      expect(result?.text).not.toContain('https://');
    });

    it.each([
      'http://127.0.0.1:8787/v1',
      'http://[::1]:8787',
      'http://localhost:8787',
      'http://LOCALHOST:8787',
      'http://127.1:8787',
      'http://[0:0:0:0:0:0:0:1]:8787',
    ])(
      'gives no host warning for the loopback proxy %s',
      async (baseUrl) => {
        const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
        const [result] = await checkProxies(deps, await stateOf(deps, withBaseUrl(baseUrl)));
        expect(result?.level).toBe('ok');
        expect(result?.text).not.toContain('is not 127.0.0.1');
      },
    );

    it.each(['http://localhost.example.com:8787', 'http://127.0.0.1.nip.io:8787', 'http://localhost.:8787'])(
      'warns for the host of %s, which only looks local',
      async (baseUrl) => {
        const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
        const [result] = await checkProxies(deps, await stateOf(deps, withBaseUrl(baseUrl)));
        expect(result?.level).toBe('warn');
        expect(result?.text).toContain('is not 127.0.0.1, ::1 or localhost');
      },
    );

    it('still fails a proxy that is down with on_fail stop, and adds the host warning', async () => {
      const deps = makeDeps();
      const [result] = await checkProxies(deps, await stateOf(deps, withBaseUrl('http://10.0.0.5:8787')));
      expect(result?.level).toBe('fail');
      expect(result?.text).toContain('local (10.0.0.5:8787) does not answer');
      expect(result?.text).toContain('is not 127.0.0.1, ::1 or localhost');
      expect(result?.text.match(/set proxy to none/g)).toHaveLength(1);
    });

    it('keeps the warning of a proxy that is down with on_fail direct, and adds the host warning', async () => {
      const deps = makeDeps();
      const [result] = await checkProxies(deps, await stateOf(deps, withBaseUrl('http://10.0.0.5:8787', 'direct')));
      expect(result?.level).toBe('warn');
      expect(result?.text).toContain('on_fail is direct');
      expect(result?.text).toContain('is not 127.0.0.1, ::1 or localhost');
    });

    it('gives no host warning for a proxy that nothing uses', async () => {
      const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
      const config = withProxies('stop');
      const remoteSpare = {
        ...config,
        core: {
          ...config.core,
          proxies: config.core.proxies.map((proxy) => (proxy.id === 'spare' ? { ...proxy, base_url: 'https://proxy.example.com' } : proxy)),
        },
      };
      const results = await checkProxies(deps, await stateOf(deps, remoteSpare));
      expect(results).toEqual([{ id: 'proxy:local', level: 'ok', text: 'local (127.0.0.1:8787) answers' }]);
    });
  });

  it('warns that it did not check when the config is not valid', async () => {
    const deps = makeDeps();
    deps.seed(`${HOME}/factory.yaml`, 'schema: 1\n');
    const results = await checkProxies(deps, await inspectConfig(deps, HOME));
    expect(results).toEqual([{ id: 'proxy', level: 'warn', text: 'not checked: factory.yaml is not valid' }]);
  });

  describe('in the doctor command, by where the config comes from', () => {
    const PROXY_URL = 'http://127.0.0.1:8787/v1/health';

    const nodeWithProxy = async (cwd: string, env: Setup['env'] = {}): Promise<FakeDeps> => {
      const deps = await initialized({
        cwd,
        env,
        fetch: () => ok({ status: 200 }),
        git: { committed: [`${HOME}/.factory`] },
      });
      deps.seedDir(`${HOME}/.factory/.git`);
      const proxied = withProxies('stop');
      writeConfig(deps, { ...proxied, recipe: { ...proxied.recipe, projects: [] } });
      return deps;
    };

    const run = async (deps: FakeDeps, home: string | undefined) => {
      const result = await runDoctor(deps, { home });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    };

    it('sends the request when the home comes from --home', async () => {
      const deps = await nodeWithProxy('/elsewhere');
      const output = await run(deps, HOME);
      expect(deps.fetched).toEqual([PROXY_URL]);
      expect(levelOf(output.json['checks'] as CheckResult[], 'proxy:local')).toBe('ok');
      expect(output.lines[0]).toEqual({ level: 'text', text: `Config: ${HOME}/factory.yaml` });
    });

    it('sends the request when the config is in the current folder', async () => {
      const deps = await nodeWithProxy(HOME);
      const output = await run(deps, undefined);
      expect(deps.fetched).toEqual([PROXY_URL]);
      expect(levelOf(output.json['checks'] as CheckResult[], 'proxy:local')).toBe('ok');
      expect(output.lines[0]).toEqual({ level: 'text', text: `Config: ${HOME}/factory.yaml` });
    });

    it('sends the request when the config is in a parent folder of a registered root', async () => {
      const deps = await nodeWithProxy(`${HOME}/deep/er`);
      const output = await run(deps, undefined);
      expect(deps.fetched).toEqual([PROXY_URL]);
      expect(levelOf(output.json['checks'] as CheckResult[], 'proxy:local')).toBe('ok');
      expect(output.lines[0]).toEqual({ level: 'text', text: `Config: ${HOME}/factory.yaml` });
      expect(output.failed).toBe(false);
    });

    it('sends the request when only FACTORY_HOME names the home of a registered root', async () => {
      const deps = await nodeWithProxy('/elsewhere', { FACTORY_HOME: HOME });
      const output = await run(deps, undefined);
      expect(deps.fetched).toEqual([PROXY_URL]);
      expect(levelOf(output.json['checks'] as CheckResult[], 'proxy:local')).toBe('ok');
    });

    it('sends the request when the registered root comes from the index, by a project folder', async () => {
      const deps = await nodeWithProxy('/w/web/src');
      registerRoot(deps, HOME, 'demo', ['/w/web']);
      deps.seedDir('/w/web/src');
      const output = await run(deps, undefined);
      expect(deps.fetched).toEqual([PROXY_URL]);
      expect(output.json['home']).toBe(HOME);
    });

    it.each([
      ['--home', '/elsewhere', HOME, {}],
      ['the current folder', HOME, undefined, {}],
      ['a parent folder', `${HOME}/deep/er`, undefined, {}],
      ['FACTORY_HOME', '/elsewhere', undefined, { FACTORY_HOME: HOME }],
    ])('exits 4 and sends no request when the root with the proxy is not registered, from %s', async (_name, cwd, home, env) => {
      const deps = await nodeWithProxy(cwd, env);
      deps.files.delete(INDEX_FILE);
      const result = await runDoctor(deps, { home });
      expect(result).toMatchObject({ ok: false, error: { kind: 'safety', hint: expect.stringContaining('factory init') } });
      expect(deps.fetched).toEqual([]);
    });

    it('exits 4 and sends no request from a clone that holds its own config file with a proxy', async () => {
      const deps = await nodeWithProxy(`${HOME}/web/src`);
      registerRoot(deps, HOME, 'demo', [`${HOME}/web`]);
      seedConfig(deps, `${HOME}/web`, withProxies('stop'));
      deps.seedDir(`${HOME}/web/src`);
      const result = await runDoctor(deps, { home: undefined });
      expect(result).toMatchObject({ ok: false, error: { kind: 'safety' } });
      if (!result.ok) {
        expect(result.error.message).toContain(`${HOME}/web/factory.yaml`);
        expect(result.error.hint).toBe(`Go to the factory folder ${HOME}, or name it with --home ${HOME}. Then run "factory doctor".`);
      }
      expect(deps.fetched).toEqual([]);
    });

    it('sends the request when FACTORY_HOME names the current folder', async () => {
      const deps = await nodeWithProxy(HOME, { FACTORY_HOME: HOME });
      await run(deps, undefined);
      expect(deps.fetched).toEqual([PROXY_URL]);
    });

    it('takes --home before FACTORY_HOME, and sends the request', async () => {
      const deps = await nodeWithProxy('/elsewhere', { FACTORY_HOME: '/not/a/node' });
      const output = await run(deps, HOME);
      expect(deps.fetched).toEqual([PROXY_URL]);
      expect(output.lines[0]).toEqual({ level: 'text', text: `Config: ${HOME}/factory.yaml` });
    });

    describe('when the registered home is not the top folder of a git work tree', () => {
      /** The files of a node with a proxy, copied into deps where the home is a folder inside a work tree. */
      const inWorkTree = async (cwd: string): Promise<FakeDeps> => {
        const made = await nodeWithProxy(cwd);
        const deps = makeDeps({
          cwd,
          fetch: () => ok({ status: 200 }),
          git: { repos: { [HOME]: { topLevel: false } }, committed: [`${HOME}/.factory`] },
        });
        for (const dir of made.dirs) deps.seedDir(dir);
        for (const [path, text] of made.files) deps.seed(path, text);
        return deps;
      };

      it.each([
        ['the current folder', HOME, undefined],
        ['--home', '/elsewhere', HOME],
      ])('sends the request for a home inside a git work tree that comes from %s, and the root check warns', async (_name, cwd, home) => {
        const deps = await inWorkTree(cwd);
        const output = await run(deps, home);
        expect(deps.fetched).toEqual([PROXY_URL]);
        const checks = output.json['checks'] as CheckResult[];
        expect(levelOf(checks, 'root')).toBe('warn');
        expect(levelOf(checks, 'proxy:local')).toBe('ok');
        expect(output.failed).toBe(false);
      });

      it('fails the root check and sends no request for a received home that is not the top of a work tree', async () => {
        const deps = await inWorkTree(HOME);
        registerRoot(deps, HOME, 'demo', [], 'received');
        const output = await run(deps, undefined);
        const checks = output.json['checks'] as CheckResult[];
        expect(levelOf(checks, 'root-repo')).toBe('fail');
        expect(levelOf(checks, 'proxy')).toBe('warn');
        expect(deps.fetched).toEqual([]);
        expect(output.failed).toBe(true);
      });

      it('reports that no proxy is in use when none is, even for a home that is not the top of a work tree', async () => {
        const deps = await inWorkTree(HOME);
        writeConfig(deps, sampleConfig());
        const output = await run(deps, undefined);
        const checks = output.json['checks'] as CheckResult[];
        expect(checks.find((result) => result.id === 'proxy')).toEqual({ id: 'proxy', level: 'ok', text: 'no proxy is in use' });
      });
    });
  });
});

describe('doctor: tools', () => {
  it('fails for Node.js older than 22', async () => {
    const result = await checkTools(makeDeps({ nodeVersion: 'v20.11.1' }));
    expect(result).toMatchObject({ id: 'tools', level: 'fail' });
    expect(result.text).toContain('Node.js 22');
  });

  it('is ok when all programs are on PATH', async () => {
    expect((await checkTools(makeDeps())).level).toBe('ok');
  });

  it('warns for a missing program and names the commands that need it', async () => {
    const result = await checkTools(makeDeps({ tools: ['git', 'claude'] }));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('tmux (the "factory start" command)');
    expect(result.text).toContain('gh (the GitHub commands)');
    expect(result.text).not.toContain('git (');
  });

  it.each([['tmux 3.0'], ['tmux 3.5a'], ['tmux next-3.7'], ['tmux 4.1']])('is ok for %s', async (version) => {
    expect(await checkTools(makeDeps({ tmux: { version } }))).toMatchObject({ id: 'tools', level: 'ok' });
  });

  it.each([
    ['tmux 2.9a', 'tmux 2.9'],
    ['tmux 1.8', 'tmux 1.8'],
    ['tmux 2.99', 'tmux 2.99'],
  ])('warns for %s and names the start command', async (version, shown) => {
    const result = await checkTools(makeDeps({ tmux: { version } }));
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`${shown} is older than 3.0`);
    expect(result.text).toContain('"factory start"');
  });

  it('warns when the version of tmux cannot be read', async () => {
    const result = await checkTools(makeDeps({ tmux: { version: 'tmux master' } }));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('cannot read the version of tmux');
  });

  it('does not read the version of a tmux that is missing, and names it once', async () => {
    const result = await checkTools(makeDeps({ tools: ['git', 'gh', 'claude'] }));
    expect(result.text.match(/tmux/g)).toHaveLength(1);
  });

  it('keeps the failure for Node.js older than 22 before any other result', async () => {
    const result = await checkTools(makeDeps({ nodeVersion: 'v20.1.0', tmux: { version: 'tmux 1.8' } }));
    expect(result.level).toBe('fail');
  });

  it('warns for every program when PATH is empty', async () => {
    const result = await checkTools(makeDeps({ env: { PATH: undefined } }));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('git (');
  });

  describe('the version of git', () => {
    const versionCalls = (deps: FakeDeps) => deps.calls.filter((call) => call.command === 'git' && call.args[0] === '--version');

    it.each([
      ['git version 2.26.0\n'],
      ['git version 2.26\n'],
      ['git version 2.45.1\n'],
      ['git version 2.100.0\n'],
      ['git version 3.0.0\n'],
      ['git version 2.39.5 (Apple Git-154)\n'],
      ['git version 2.45.1.windows.1\n'],
    ])('is ok for %j', async (version) => {
      expect(await checkTools(makeDeps({ git: { version } }))).toMatchObject({ id: 'tools', level: 'ok' });
    });

    it.each([
      ['git version 2.25.1\n', 'git 2.25'],
      ['git version 2.9.5\n', 'git 2.9'],
      ['git version 1.8.3.1\n', 'git 1.8'],
      ['git version 1.99.0\n', 'git 1.99'],
    ])('fails for %j, names both versions and the fix', async (version, shown) => {
      const result = await checkTools(makeDeps({ git: { version } }));
      expect(result).toMatchObject({ id: 'tools', level: 'fail' });
      expect(result.text).toContain(`${shown} is older than 2.26`);
      expect(result.text).toContain('factory needs git 2.26 or later');
      expect(result.text).toContain('update git');
    });

    it.each([
      ['an empty output', ''],
      ['text with no version', 'hello\n'],
      ['a version word with no number', 'git version\n'],
      ['a number with no minor', 'git version 2\n'],
      ['a number that is no version', 'git version x.y.z\n'],
      ['digits that are too long for a version', 'git version 99999.1.0\n'],
      ['a version in a long output', `git version 2.45.1${' '.repeat(300)}`],
    ])('fails closed, and says so, for %s', async (_name, version) => {
      const result = await checkTools(makeDeps({ git: { version } }));
      expect(result).toMatchObject({ id: 'tools', level: 'fail' });
      expect(result.text).toContain('cannot read the version of git');
    });

    it('fails closed when the version command of git ends with a failure', async () => {
      const result = await checkTools(makeDeps({ git: { versionExit: 1 } }));
      expect(result).toMatchObject({ id: 'tools', level: 'fail' });
      expect(result.text).toContain('cannot read the version of git');
    });

    it('fails, and still names a missing program, when git is old and tmux is missing', async () => {
      const result = await checkTools(makeDeps({ tools: ['git', 'gh', 'claude'], git: { version: 'git version 2.25.1\n' } }));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('missing: tmux');
      expect(result.text).toContain('git 2.25 is older than 2.26');
    });

    it('does not read the version of a git that is missing, and names it once', async () => {
      const deps = makeDeps({ tools: ['tmux', 'gh', 'claude'] });
      const result = await checkTools(deps);
      expect(result.level).toBe('warn');
      expect(result.text.match(/git/g)).toHaveLength(1);
      expect(versionCalls(deps)).toEqual([]);
    });

    it('reads the version with one call that has no folder', async () => {
      const deps = makeDeps();
      await checkTools(deps);
      expect(versionCalls(deps).map((call) => call.args)).toEqual([['--version']]);
    });
  });
});

describe('doctor: the version of the agent', () => {
  const agentCheck = async (setup: Setup = {}) => {
    const deps = await initialized(setup);
    return { deps, result: await checkAgentVersion(deps, await inspectConfig(deps, HOME)) };
  };

  it.each([['2.1.224'], ['2.1.224 (Claude Code)\n'], ['2.2.0 (Claude Code)'], ['3.0.1']])('passes for %j', async (agentVersion) => {
    const { result } = await agentCheck({ agentVersion });
    expect(result).toMatchObject({ id: 'agent-version', level: 'ok' });
    expect(result.text).toContain('claude');
  });

  it.each([['2.1.223 (Claude Code)', '2.1.223'], ['2.0.999', '2.0.999'], ['1.0.0', '1.0.0']])(
    'warns for %j and names both versions',
    async (agentVersion, shown) => {
      const { result } = await agentCheck({ agentVersion });
      expect(result.level).toBe('warn');
      expect(result.text).toContain(`claude ${shown} is older than 2.1.224`);
      expect(result.text).toContain('messages between sessions');
    },
  );

  it.each([
    ['text with no version', 'unknown\n'],
    ['an empty output', ''],
    ['a version with more text', '2.1.224 (Claude Code) and more'],
    ['a version in a long output', `2.1.224${' '.repeat(300)}`],
    ['a failure of the program', null],
  ])('warns for %s', async (_name, agentVersion) => {
    const { result } = await agentCheck({ agentVersion });
    expect(result.level).toBe('warn');
    expect(result.text).toContain('cannot read the version of claude');
  });

  it('runs the agent program of the config with its version flag', async () => {
    const { deps } = await agentCheck();
    const config = await inspectConfig(deps, HOME);
    const agent = config.kind === 'valid' ? config.value.core.session.agent : '';
    expect(agent).not.toBe('');
    expect(deps.calls.filter((call) => call.command === agent).map((call) => call.args)).toEqual([['--version']]);
  });

  it('is not checked, and runs no program, when the config is not valid', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'schema: 2\n');
    const before = deps.calls.length;
    const result = await checkAgentVersion(deps, await inspectConfig(deps, HOME));
    expect(result).toEqual({ id: 'agent-version', level: 'warn', text: 'not checked: factory.yaml is not valid' });
    expect(deps.calls.length).toBe(before);
  });

  it('is not checked, and runs no program, when the agent is not on PATH', async () => {
    const { deps, result } = await agentCheck({ tools: ['git', 'tmux', 'gh'] });
    expect(result).toEqual({ id: 'agent-version', level: 'warn', text: 'not checked: claude is missing' });
    expect(deps.calls.filter((call) => call.command === 'claude')).toEqual([]);
  });
});

describe('doctor: the root', () => {
  const GITIGNORE = `${HOME}/.gitignore`;

  /** A root that init made, in a fake git that finds a work tree at the top of the root. */
  const rooted = (setup: Setup = {}): Promise<FakeDeps> => initialized({ ...setup, git: { repos: { [HOME]: {} } } });

  it('is ok for the top folder of its own work tree that holds the share list', async () => {
    expect(await checkRoot(await rooted(), HOME)).toEqual({
      id: 'root',
      level: 'ok',
      text: 'the factory folder is the top folder of its own git work tree and holds the share list',
    });
  });

  it('stays ok when a person adds lines after the share list', async () => {
    const deps = await rooted();
    deps.files.set(GITIGNORE, `${deps.files.get(GITIGNORE) ?? ''}\n!/notes.md\n`);
    expect((await checkRoot(deps, HOME)).level).toBe('ok');
  });

  it('warns, and does not fail, when the root is a folder inside another work tree', async () => {
    const deps = await initialized({ git: { repos: { [HOME]: { topLevel: false } } } });
    const result = await checkRoot(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`${HOME} is not the top folder of a git work tree of its own`);
  });

  it('warns when the root is in no work tree', async () => {
    const result = await checkRoot(await initialized({ git: { noWorkTree: [HOME] } }), HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('is not the top folder of a git work tree of its own');
  });

  it.each([
    ['is missing', undefined, 'run "factory upgrade".'],
    ['holds no share list', '!/notes.md\n', 'run "factory upgrade".'],
    ['holds a share list that was changed', '# factory:begin share list\n/old\n# factory:end share list\n', 'run "factory upgrade".'],
    ['holds a marker line with no pair', '# factory:begin share list\n/*\n', 'Copy the part from the .gitignore'],
  ])('warns when .gitignore %s, and names the step that repairs it', async (_name, text, remedy) => {
    const deps = await rooted();
    if (text === undefined) deps.files.delete(GITIGNORE);
    else deps.files.set(GITIGNORE, text);
    const result = await checkRoot(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('.gitignore has no intact share list');
    expect(result.text).toContain(remedy);
    expect(oldWordsIn(result.text)).toEqual([]);
  });

  it('does not check the root when git is missing', async () => {
    const deps = await rooted({ tools: ['tmux', 'gh', 'claude'] });
    expect(await checkRoot(deps, HOME)).toEqual({ id: 'root', level: 'warn', text: 'not checked: git is missing' });
  });
});

describe('doctor: the temp folders of a stopped init', () => {
  it('is ok when the root holds no temp folder', async () => {
    expect(await checkTempFolders(await initialized(), HOME)).toEqual({
      id: 'temp-folder',
      level: 'ok',
      text: 'no temp folder of a stopped init in the factory folder',
    });
  });

  it('warns with the words "temp folder" for each leftover, and removes nothing', async () => {
    const deps = await initialized();
    const first = `${HOME}/.factory.tmp-4242`;
    const second = `${HOME}/.factory.tmp-77`;
    deps.seedDir(first);
    deps.seedDir(second);
    const result = await checkTempFolders(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`temp folder ${first}`);
    expect(result.text).toContain(`temp folder ${second}`);
    expect(oldWordsIn(result.text)).toEqual([]);
    expect(deps.dirs.has(first)).toBe(true);
    expect(deps.dirs.has(second)).toBe(true);
  });

  it('does not take the state folder or a folder with another name for a temp folder', async () => {
    const deps = await initialized();
    deps.seedDir(`${HOME}/.factory.tmp-x`);
    deps.seedDir(`${HOME}/web`);
    expect((await checkTempFolders(deps, HOME)).level).toBe('ok');
  });
});

describe('doctor: the role of the layer', () => {
  const stateWithLayer = async (layer: number) => {
    const deps = await initialized();
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, node: { id: 'demo', layer } } });
    return inspectConfig(deps, HOME);
  };

  it.each([
    [1, 'coordinator'],
    [2, 'manager'],
  ])('is ok for layer %i, and names the role template', async (layer, role) => {
    expect(checkRoles(await stateWithLayer(layer))).toEqual({
      id: 'roles',
      level: 'ok',
      text: `layer ${layer} has the ${role} role template`,
    });
  });

  it.each([3, 16])('warns for layer %i, which has no role template, and names the layer', async (layer) => {
    const result = checkRoles(await stateWithLayer(layer));
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`layer ${layer} has no role template`);
    expect(result.text).toContain('CLAUDE.md holds the safety and context blocks');
  });

  it('is not checked when the config is not valid', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'x: 1\n');
    expect(checkRoles(await inspectConfig(deps, HOME))).toMatchObject({ level: 'warn', text: expect.stringContaining('not checked') });
  });

  it('shows in the doctor run of a layer-3 node as a warning, not as a failure', async () => {
    const deps = await initialized({ git: { committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    const text = deps.files.get(`${HOME}/factory.yaml`) ?? '';
    expect(text).toContain('layer: 1');
    deps.files.set(`${HOME}/factory.yaml`, text.replace('layer: 1', 'layer: 3'));
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    expect(levelOf(checks, 'roles')).toBe('warn');
    expect(output.failed).toBe(false);
  });
});

describe('doctor: the home index', () => {
  const INDEX = '/state/factory/homes.json';
  const env = { XDG_STATE_HOME: '/state', HOME: '/users/example' };
  const indexOf = (...homes: string[]): string =>
    JSON.stringify({ schema: 1, homes: homes.map((home, i) => ({ home, id: `h${i}`, projects: ['/w/web'] })) });

  it('is ok when no variable names a folder for the index', async () => {
    const deps = makeDeps({ env: { XDG_STATE_HOME: undefined, HOME: undefined } });
    expect(await checkIndex(deps)).toMatchObject({ id: 'index', level: 'ok', text: expect.stringContaining('no factory list is used') });
  });

  it('is ok when every home in the index is present', async () => {
    const deps = makeDeps({ env });
    deps.seed(INDEX, indexOf(HOME));
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    expect(await checkIndex(deps)).toMatchObject({ level: 'ok', text: '1 entry in the factory list, all present' });
  });

  it('is ok when there is no index file yet', async () => {
    expect(await checkIndex(makeDeps({ env }))).toMatchObject({ level: 'ok', text: '0 entries in the factory list, all present' });
  });

  it('warns on an entry whose home is gone, and names the home and the file', async () => {
    const deps = makeDeps({ env });
    deps.seed(INDEX, indexOf(HOME, '/w/gone'));
    deps.seed(`${HOME}/factory.yaml`, 'schema: 2\n');
    const result = await checkIndex(deps);
    expect(result).toMatchObject({ level: 'warn' });
    expect(result.text).toContain('/w/gone');
    expect(result.text).not.toContain(`${HOME},`);
    expect(result.text).toContain(INDEX);
  });

  it('warns when the file cannot be read', async () => {
    const deps = makeDeps({ env });
    deps.seed(INDEX, 'broken');
    expect(await checkIndex(deps)).toMatchObject({ level: 'warn', text: expect.stringContaining(`${INDEX} cannot be read`) });
  });

  it('warns when the place of the index is inside the folder of Claude Code', async () => {
    const deps = makeDeps({ env: { HOME: '/users/example', XDG_STATE_HOME: '/users/example/.claude/state' } });
    expect(await checkIndex(deps)).toMatchObject({ level: 'warn' });
  });

  it('exits 4 in the command when the index does not list the home, and names the remedy', async () => {
    const deps = await initialized({ env });
    deps.files.delete(INDEX);
    const result = await runDoctor(deps, { home: HOME });
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety', hint: `Run "factory init" in the factory folder ${HOME}.` } });
  });

  it('is ok in the command right after init, because init lists the home', async () => {
    const deps = await initialized({ env });
    const result = await runDoctor(deps, { home: HOME });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(levelOf(result.value.json['checks'] as CheckResult[], 'index')).toBe('ok');
  });

  it('runs from a project folder through the index, and checks the proxy, because the root is registered', async () => {
    const deps = await initialized({ env, cwd: '/w/web/src', fetch: () => ok({ status: 200 }) });
    registerRoot(deps, HOME, 'demo', ['/w/web']);
    const local = deps.files.get(`${HOME}/factory.local.yaml`) ?? '';
    deps.seed(
      `${HOME}/factory.local.yaml`,
      local.replace('proxy: none', 'proxy: local').replace('proxies: []', 'proxies:\n  - id: local\n    base_url: "http://127.0.0.1:8787"\n    health: /health\n    on_fail: stop'),
    );
    const result = await runDoctor(deps, { home: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.json['home']).toBe(HOME);
    expect(deps.fetched).toHaveLength(1);
    expect(levelOf(result.value.json['checks'] as CheckResult[], 'proxy:local')).toBe('ok');
  });
});

describe('doctor: the node id in the factory list', () => {
  const OTHER = '/w/other-node';

  it('is ok when no other factory in the list has the node id', async () => {
    const deps = await initialized();
    registerRoot(deps, OTHER, 'web');
    expect(await checkNodeId(deps, HOME, await inspectConfig(deps, HOME))).toEqual({
      id: 'node-id',
      level: 'ok',
      text: 'no other factory in the factory list has the node id demo',
    });
  });

  it('warns when another factory in the list has the node id, and names that factory', async () => {
    const deps = await initialized();
    registerRoot(deps, OTHER, 'demo');
    deps.seed(`${OTHER}/factory.yaml`, 'schema: 2\n');
    const result = await checkNodeId(deps, HOME, await inspectConfig(deps, HOME));
    expect(result).toMatchObject({ id: 'node-id', level: 'warn' });
    expect(result.text).toContain(OTHER);
    expect(result.text).toContain('demo');
    expect(result.text).not.toContain(`${HOME},`);
  });

  it('is ok for an entry with the node id whose folder is gone: the index check reports that entry', async () => {
    const deps = await initialized();
    registerRoot(deps, OTHER, 'demo');
    expect(await checkNodeId(deps, HOME, await inspectConfig(deps, HOME))).toMatchObject({ id: 'node-id', level: 'ok' });
  });

  it('is ok for a second entry of this folder through a link', async () => {
    const deps = await initialized({ links: { '/link/node': HOME } });
    registerRoot(deps, '/link/node', 'demo');
    expect(await checkNodeId(deps, HOME, await inspectConfig(deps, HOME))).toMatchObject({ id: 'node-id', level: 'ok' });
  });

  it('is ok on macOS for a second entry of this folder in other letter case', async () => {
    const deps = await initialized({ os: 'darwin' });
    registerRoot(deps, HOME.toUpperCase(), 'demo');
    // The fake file system knows case, so the folder in capitals gets a config: the entry is not gone.
    deps.seed(`${HOME.toUpperCase()}/factory.yaml`, 'schema: 2\n');
    expect(await checkNodeId(deps, HOME, await inspectConfig(deps, HOME))).toMatchObject({ id: 'node-id', level: 'ok' });
  });

  it('does not check when the config is not valid', async () => {
    const deps = await initialized();
    deps.seed(`${HOME}/factory.yaml`, 'schema: [\n');
    expect(await checkNodeId(deps, HOME, await inspectConfig(deps, HOME))).toMatchObject({
      id: 'node-id',
      level: 'warn',
      text: expect.stringContaining('not checked'),
    });
  });

  it('is ok when no variable names a folder for the list', async () => {
    const deps = await initialized();
    const bare = { ...deps, env: { ...deps.env, XDG_STATE_HOME: undefined, HOME: undefined } };
    expect(await checkNodeId(bare, HOME, await inspectConfig(deps, HOME))).toMatchObject({ id: 'node-id', level: 'ok' });
  });
});

describe('doctor: the tracker', () => {
  const hosted = (kind: 'github' | 'jira'): FactoryConfig => {
    const config = sampleConfig();
    return { ...config, core: { ...config.core, tracker: { kind, items: 'acme/items', decisions: 'acme/decisions', watch_interval: '5m' } } };
  };

  it('is ok for the local tracker', async () => {
    const deps = await initialized();
    expect(checkTracker(await inspectConfig(deps, HOME))).toEqual({
      id: 'tracker',
      level: 'ok',
      text: 'tracker.kind is local',
    });
  });

  it.each([['github'], ['jira']] as const)('warns for %s: its connector comes in a later version', async (kind) => {
    const deps = await initialized();
    writeConfig(deps, hosted(kind));
    const result = checkTracker(await inspectConfig(deps, HOME));
    expect(result.level).toBe('warn');
    expect(result.text).toBe(`tracker.kind is ${kind}: its connector comes in a later version of factory`);
  });

  it('warns that it cannot check when the config is not valid', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'x: 1\n');
    expect(checkTracker(await inspectConfig(deps, HOME)).level).toBe('warn');
  });
});

describe('doctor: idle compaction', () => {
  const coordinator = layoutOf(HOME).coordinatorDir;
  const copy = `${HOME}/work-copies/web/alpha`;
  const findingOf = async (deps: FakeDeps): Promise<CheckResult | undefined> =>
    ((await doctor(deps)).json['checks'] as CheckResult[]).find((result) => result.id === 'idle-compaction');
  const withWorker = async (deps: FakeDeps): Promise<void> => {
    expect((await writeWorkerRecord(deps, HOME, { id: 'alpha', project: 'web', workCopy: copy, branch: 'worker/alpha' })).ok).toBe(true);
  };
  const seedValue = (deps: FakeDeps, folder: string, idleCompaction: unknown): void =>
    deps.seed(settingsFileOf(folder), JSON.stringify({ ...ownSettingsEntries, idleCompaction }));

  it.each([false, true])('shows the config value %s when every own session file agrees', async (idle) => {
    const deps = await initialized();
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, session: { ...config.core.session, idle_compaction: idle } } });
    await withWorker(deps);
    seedValue(deps, coordinator, idle);
    seedValue(deps, copy, idle);
    const before = new Map(deps.files);
    expect(await findingOf(deps)).toEqual({ id: 'idle-compaction', level: 'ok', text: `session.idle_compaction is ${idle}` });
    expect(deps.files).toEqual(before);
  });

  it.each([
    ['the coordinator', coordinator, 'factory reboot'],
    ['worker alpha', copy, 'factory restart alpha'],
  ])('warns for another, absent or non-boolean value in %s and gives its remedy', async (name, folder, restart) => {
    const deps = await initialized();
    await withWorker(deps);
    seedValue(deps, copy, false);
    for (const value of [true, undefined, 'private-file-text' + String.fromCodePoint(0x1b, 0x200b), 0, null, {}, []]) {
      seedValue(deps, folder, value);
      const finding = await findingOf(deps);
      expect(finding).toMatchObject({ id: 'idle-compaction', level: 'warn' });
      expect(finding?.text).toContain(name);
      expect(finding?.text).toContain(`Run "factory upgrade", then "${restart}"`);
      expect(finding?.text).not.toContain(HOME);
      expect(finding?.text).not.toContain('private-file-text');
    }
  });

  it('clears the idle warning after upgrade writes the absent value with consent outside a factory session', async () => {
    const deps = await initialized();
    deps.seed(settingsFileOf(coordinator), JSON.stringify({ hooks: ownSettingsEntries.hooks }));
    expect(deps.env['FACTORY_SESSION']).toBeUndefined();
    expect(await findingOf(deps)).toMatchObject({ level: 'warn', text: expect.stringContaining('the coordinator') });
    expect((await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], yes: true })).ok).toBe(true);
    expect(JSON.parse(deps.files.get(settingsFileOf(coordinator)) ?? '{}')).toMatchObject({ idleCompaction: false });
    expect(await findingOf(deps)).toEqual({ id: 'idle-compaction', level: 'ok', text: 'session.idle_compaction is false' });
  });

  it('warns when the config is true and the session file holds false', async () => {
    const deps = await initialized();
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, session: { ...config.core.session, idle_compaction: true } } });
    expect(await findingOf(deps)).toMatchObject({ level: 'warn', text: expect.stringContaining('the coordinator') });
  });

  it.each([undefined, {}, { idleCompaction: true }, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other hook' }] }] } }])(
    'skips a session file with no own hook (case %#)',
    async (settings) => {
      const deps = await initialized();
      await withWorker(deps);
      if (settings === undefined) deps.files.delete(settingsFileOf(copy));
      else deps.seed(settingsFileOf(copy), JSON.stringify(settings));
      deps.seed(settingsFileOf(coordinator), JSON.stringify({ idleCompaction: true }));
      expect(await findingOf(deps)).toEqual({ id: 'idle-compaction', level: 'ok', text: 'session.idle_compaction is false' });
    },
  );

  it('uses the own command under any matcher even when other events are absent', async () => {
    const deps = await initialized();
    deps.seed(settingsFileOf(coordinator), JSON.stringify({
      hooks: { Notification: [{ matcher: 'other-notice', hooks: [{ type: 'command', command: 'factory hook Notification' }] }] },
      idleCompaction: true,
    }));
    expect(await findingOf(deps)).toMatchObject({ level: 'warn', text: expect.stringContaining('the coordinator') });
  });

  it.each(['not json', '[]', '{"hooks": []}', '{"hooks": {"Stop": "x"}}', ' '.repeat(maxFileBytes + 1)])(
    'lists a session file that does not parse as not read (case %#)',
    async (text) => {
      const deps = await initialized();
      await withWorker(deps);
      deps.seed(settingsFileOf(coordinator), text);
      deps.seed(settingsFileOf(copy), text);
      const finding = await findingOf(deps);
      expect(finding).toMatchObject({ level: 'warn' });
      expect(finding?.text).toContain('the coordinator: not read');
      expect(finding?.text).toContain('worker alpha: not read');
    },
  );

  it.each([coordinator, copy])('lists a read fault as not read without its error text (case %#)', async (folder) => {
    const deps = await initialized();
    await withWorker(deps);
    seedValue(deps, copy, false);
    const broken = { ...deps, fs: { ...deps.fs, readTextLimited: async (path: string, max: number) =>
      path === settingsFileOf(folder) ? failure(`private-file-text at ${path}`) : deps.fs.readTextLimited(path, max) } };
    const finding = await findingOf(broken);
    expect(finding).toMatchObject({ level: 'warn', text: expect.stringContaining('not read') });
    expect(finding?.text).not.toContain('private-file-text');
    expect(finding?.text).not.toContain(HOME);
  });

  it.each([coordinator, `${coordinator}/.claude`, settingsFileOf(coordinator), copy, `${copy}/.claude`, settingsFileOf(copy)])(
    'lists a link as not read and never reads through it (case %#)',
    async (path) => {
      const source = await initialized();
      await withWorker(source);
      seedValue(source, copy, false);
      const deps = makeDeps({ links: { [path]: '/elsewhere/private-file-text' } });
      for (const [file, text] of source.files) deps.seed(file, text);
      for (const dir of source.dirs) deps.seedDir(dir);
      const reads: string[] = [];
      const watched = withFsWatch(deps, (method, file) => { if (method === 'readTextLimited') reads.push(file); });
      const finding = await findingOf(watched);
      expect(finding).toMatchObject({ level: 'warn', text: expect.stringContaining('not read') });
      expect(finding?.text).not.toContain('/elsewhere');
      expect(finding?.text).not.toContain(HOME);
      expect(reads).not.toContain(settingsFileOf(path.startsWith(copy) ? copy : coordinator));
    },
  );

  it('does not check an invalid config and reads no session settings file', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'schema: 2\n');
    const state = await inspectConfig(deps, HOME);
    const reads: string[] = [];
    const watched = withFsWatch(deps, (_method, file) => { reads.push(file); });
    expect(await checkIdleCompaction(watched, HOME, state)).toEqual({ id: 'idle-compaction', level: 'warn', text: 'not checked: factory.yaml is not valid' });
    expect(reads).toEqual([]);
  });

  it('fails when the worker list cannot be read', async () => {
    const deps = await initialized({ links: { [layoutOf(HOME).workersDir]: '/elsewhere/workers' } });
    expect(await findingOf(deps)).toMatchObject({ level: 'fail' });
  });

  it('fails when the worker list exceeds its record bound', async () => {
    const deps = await initialized();
    const bounded = { ...deps, fs: { ...deps.fs, list: async (path: string) => path === layoutOf(HOME).workersDir
      ? ok(Array.from({ length: workerRecord.maxEntries + 1 }, (_, index) => `worker-${index}`)) : deps.fs.list(path) } };
    deps.seedDir(layoutOf(HOME).workersDir);
    expect(await findingOf(bounded)).toMatchObject({
      level: 'fail', text: `cannot list the workers: ${layoutOf(HOME).workersDir} holds more than ${workerRecord.maxEntries} entries.`,
    });
  });

  it('keeps file text and paths out of the check in text and JSON', async () => {
    const deps = await initialized();
    await withWorker(deps);
    seedValue(deps, coordinator, 'private-file-text' + String.fromCodePoint(0x1b, 0x200b));
    seedValue(deps, copy, true);
    const output = await doctor(deps);
    const finding = (output.json['checks'] as CheckResult[]).find((result) => result.id === 'idle-compaction');
    expect(finding).toMatchObject({ level: 'warn' });
    const line = output.lines.find((entry) => entry.text.startsWith('idle-compaction '));
    expect(line).toBeDefined();
    for (const text of [JSON.stringify(finding), JSON.stringify(line)]) {
      expect(text).not.toContain(HOME);
      expect(text).not.toContain('settings.local.json');
      expect(text).not.toContain('private-file-text');
      expect(text).toContain('the coordinator');
      expect(text).toContain('worker alpha');
    }
  });
});

describe('doctor: the children', () => {
  const layer2With = (children: FactoryConfig['core']['children']): FactoryConfig => {
    const config = sampleConfig();
    return { ...config, core: { ...config.core, node: { id: 'mgr', layer: 2 }, children } };
  };

  const childAt = (deps: FakeDeps, path: string, id: string, layer: number): void => {
    const config = sampleConfig();
    seedConfig(deps, path, { ...config, core: { ...config.core, node: { id, layer } } });
  };

  const probe = async (deps: FakeDeps) => checkChildren(deps, HOME, await inspectConfig(deps, HOME));

  it('is ok for a node without children', async () => {
    const deps = await initialized();
    expect(await probe(deps)).toEqual({ id: 'children', level: 'ok', text: 'no child is configured' });
  });

  it('is ok when each child answers and is on the layer below', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }, { id: 'api', address: 'file:///w/api-factory' }]));
    childAt(deps, '/w/web-factory', 'web', 1);
    childAt(deps, '/w/api-factory', 'api', 1);
    expect(await probe(deps)).toEqual({ id: 'children', level: 'ok', text: '2 children answer, all on layer 1' });
  });

  it('warns for a child that is unknown, and names the child and the reason', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }]));
    const result = await probe(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toBe('unknown: web (no factory.yaml found there)');
  });

  it('fails for a child that holds another id, and names the child and the fixed reason only', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }]));
    childAt(deps, '/w/web-factory', 'stranger', 1);
    const result = await probe(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toBe(`mismatch: web (${childReasons.otherId})`);
  });

  it('fails and lists both problems when one child holds another id and another is unknown', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }, { id: 'api', address: 'file:///w/api-factory' }]));
    childAt(deps, '/w/web-factory', 'stranger', 1);
    const result = await probe(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toBe(`mismatch: web (${childReasons.otherId}); unknown: api (no factory.yaml found there)`);
  });

  it('fails for a child on the wrong layer, and names the layer that is needed', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }]));
    childAt(deps, '/w/web-factory', 'web', 3);
    const result = await probe(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toBe('wrong layer: web is on layer 3, but layer 1 is needed');
  });

  it('fails and lists both problems when one child has the wrong layer and another is unknown', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }, { id: 'api', address: 'file:///w/api-factory' }]));
    childAt(deps, '/w/web-factory', 'web', 2);
    const result = await probe(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('wrong layer: web is on layer 2');
    expect(result.text).toContain('unknown: api (');
  });

  it('fails for a child on layer 1 under a node on layer 1, because workers are layer 0', async () => {
    const deps = makeDeps();
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, children: [{ id: 'web', address: 'file:///w/web-factory' }] } });
    childAt(deps, '/w/web-factory', 'web', 1);
    expect((await probe(deps)).level).toBe('fail');
  });

  it('warns that it cannot check when the config is not valid', async () => {
    const deps = makeDeps();
    deps.seed(`${HOME}/factory.yaml`, 'x: 1\n');
    expect((await probe(deps)).level).toBe('warn');
  });

  describe('one id space for workers and children', () => {
    const webChild = [{ id: 'web', address: 'file:///w/web-factory' }];

    it('fails for a child with the id of a worker that has a record, and names the id', async () => {
      const deps = makeDeps();
      writeConfig(deps, layer2With(webChild));
      childAt(deps, '/w/web-factory', 'web', 1);
      const written = await writeWorkerRecord(deps, HOME, {
        id: 'web',
        project: 'web',
        workCopy: `${HOME}/work-copies/web/web`,
        branch: 'worker/web',
      });
      expect(written.ok).toBe(true);
      expect(await probe(deps)).toEqual({
        id: 'children',
        level: 'fail',
        text: 'id overlap: web is the id of a child and of a worker',
      });
    });

    it('fails for a child with the id of a worker that the config names', async () => {
      const deps = makeDeps();
      const config = layer2With(webChild);
      writeConfig(deps, { ...config, core: { ...config.core, workers: { web: { proxy: 'none' } } } });
      childAt(deps, '/w/web-factory', 'web', 1);
      expect(await probe(deps)).toMatchObject({ level: 'fail', text: 'id overlap: web is the id of a child and of a worker' });
    });

    it('fails for a child with the name of a worker folder that holds a record that is not valid', async () => {
      const deps = makeDeps();
      writeConfig(deps, layer2With(webChild));
      childAt(deps, '/w/web-factory', 'web', 1);
      deps.seed(workerPathsOf(HOME, 'web').recordFile, 'not json');
      expect((await probe(deps)).level).toBe('fail');
    });

    it('stays ok when the worker ids and the child ids differ', async () => {
      const deps = makeDeps();
      writeConfig(deps, layer2With(webChild));
      childAt(deps, '/w/web-factory', 'web', 1);
      const written = await writeWorkerRecord(deps, HOME, {
        id: 'alpha',
        project: 'web',
        workCopy: `${HOME}/work-copies/web/alpha`,
        branch: 'worker/alpha',
      });
      expect(written.ok).toBe(true);
      expect((await probe(deps)).level).toBe('ok');
    });
  });
});

describe('doctor: state repository', () => {
  it('fails when the state folder is not a git repository', async () => {
    const deps = await initialized();
    expect((await deps.fs.remove(`${HOME}/.factory/.git`)).ok).toBe(true);
    expect(await checkStateRepo(deps, HOME)).toMatchObject({ id: 'state-repo', level: 'fail' });
  });

  it('is ok with a commit and an identity', async () => {
    const deps = await initialized({ git: { committed: [`${HOME}/.factory`] } });
    expect((await checkStateRepo(deps, HOME)).level).toBe('ok');
  });

  it('warns about a missing commit and a missing identity, and repeats both', async () => {
    const deps = await initialized({ git: { identity: false } });
    const result = await checkStateRepo(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('no commit yet');
    expect(result.text).toContain('no git identity');
  });

  it('warns with the words of git when git refuses the folder', async () => {
    const deps = await initialized({ git: { committed: [`${HOME}/.factory`] } });
    const run: typeof deps.run = async (command, args, options) =>
      args.at(-1) === '--git-dir' ? exited(128, '', 'fatal: refused\n') : deps.run(command, args, options);
    expect(await checkStateRepo({ ...deps, run }, HOME)).toMatchObject({ level: 'warn', text: expect.stringContaining('fatal: refused') });
  });

  it('warns when git is missing', async () => {
    const deps = await initialized({ tools: ['tmux'] });
    expect((await checkStateRepo(deps, HOME)).text).toContain('git is missing');
  });
});

describe('doctor: the delete guard of the state repository', () => {
  const HOOK = `${HOME}/.factory/.git/factory-guard/pre-commit`;

  it('is ok when init left the guard on', async () => {
    const deps = await initialized({ git: GUARD_ON });
    expect(await checkStateGuard(deps, HOME)).toMatchObject({ id: 'state-guard', level: 'ok' });
  });

  it('warns with the reason and the remedy when the guard is off, and never fails', async () => {
    const deps = await initialized({ git: GUARD_ON });
    deps.files.set(HOOK, '#!/bin/sh\nexit 0\n');
    const result = await checkStateGuard(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('The delete guard of .factory is off');
    expect(result.text).toContain('differs from the text of the package');
    expect(result.text).toContain('Run "factory upgrade".');
    const output = await doctor(deps);
    expect(levelOf(output.json['checks'] as CheckResult[], 'state-guard')).toBe('warn');
    expect(output.failed).toBe(false);
  });

  it.each(guardStatesOf(guardIds.deleteGuard))('says that the check did not run only while the delete guard counts as off: %s', async (_state, setup, on) => {
    const deps = await initialized({ git: GUARD_ON });
    deps.files.set(HOOK, '#!/bin/sh\nexit 0\n');
    const off = setup.off ?? [];
    const config = withGuardsOff(sampleConfig(), off);
    writeConfig(deps, config);
    if (setup.record !== false) deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, deps.now()));
    const found = (await doctor(deps)).json['checks'] as CheckResult[];
    expect(found.find((entry) => entry.id === checkIds.stateGuard)).toMatchObject(on
      ? { level: 'warn', text: expect.stringContaining('The delete guard of .factory is off') }
      : { level: 'ok', text: guardDoctorWords.notChecked(guardIds.deleteGuard) });
  });

  it('names the cause and the step by hand, and not factory upgrade, when the .git entry of the state folder is a link', async () => {
    const deps = await initialized({ git: GUARD_ON });
    const linked: Deps = {
      ...deps,
      fs: { ...deps.fs, lstat: async (path) => (path === `${HOME}/.factory/.git` ? ok('link' as const) : deps.fs.lstat(path)) },
    };
    const result = await checkStateGuard(linked, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('The delete guard of .factory is off: the git folder of .factory is not the folder .git inside it.');
    expect(result.text).toContain('Make .factory/.git the git folder of .factory.');
    expect(result.text).not.toContain('factory upgrade');
  });

  it('warns when the setting that names the guard folder is not set', async () => {
    const deps = await initialized();
    const unset: Deps = {
      ...deps,
      run: async (command, args, options) =>
        command === 'git' && args.at(-2) === 'config' && args.at(-1) === 'core.hooksPath' ? exited(1) : deps.run(command, args, options),
    };
    const result = await checkStateGuard(unset, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('core.hooksPath is not set');
  });

  it('says that it did not check when the state folder is not a git repository', async () => {
    const deps = await initialized();
    expect((await deps.fs.remove(`${HOME}/.factory/.git`)).ok).toBe(true);
    expect(await checkStateGuard(deps, HOME)).toMatchObject({ id: 'state-guard', level: 'warn', text: expect.stringContaining('not checked') });
  });

  it('says that it did not check when git is missing', async () => {
    const deps = await initialized({ tools: ['tmux'] });
    expect(await checkStateGuard(deps, HOME)).toMatchObject({ level: 'warn', text: expect.stringContaining('git is missing') });
  });

  it('warns that it cannot check, and does not call the guard on, when git fails', async () => {
    const deps = await initialized();
    const broken = { ...deps, run: async () => failure('cannot run git: EACCES') };
    const result = await checkStateGuard(broken, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('The delete guard of .factory is not checked');
    expect(result.text).toContain('EACCES');
  });
});

describe('doctor: the size of the board files', () => {
  const STATE = `${HOME}/.factory`;
  const PATHS = {
    board: `${STATE}/${files.board}`,
    waiting: `${STATE}/${files.waiting}`,
    decisionLog: `${STATE}/${files.decisionLog}`,
  } as const;
  /** The first size that reaches the share of the cap, and the last size below it. */
  const WARN_AT = Math.ceil((maxFileBytes * boardWarnPercent) / 100);
  const bytes = (size: number): string => 'x'.repeat(size);

  it('passes with the board files that init made', async () => {
    const deps = await initialized();
    expect(await checkBoardSize(deps, HOME)).toMatchObject({ id: 'board-size', level: 'ok' });
  });

  it('passes for a board file one byte below 80 percent of the cap', async () => {
    const deps = await initialized();
    deps.files.set(PATHS.board, bytes(WARN_AT - 1));
    expect(await checkBoardSize(deps, HOME)).toMatchObject({ level: 'ok' });
  });

  it('warns for a board file at 80 percent of the cap, and names it', async () => {
    const deps = await initialized();
    deps.files.set(PATHS.board, bytes(WARN_AT));
    const result = await checkBoardSize(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`${files.board} is ${WARN_AT} bytes (80 percent of the cap)`);
    expect(result.text).not.toContain(files.waiting);
    expect(result.text).not.toContain(files.decisionLog);
  });

  it.each([
    ['the waiting file', 'waiting', files.waiting],
    ['the decision log', 'decisionLog', files.decisionLog],
  ] as const)('warns for %s at 80 percent of the cap, and names only that file', async (_label, key, name) => {
    const deps = await initialized();
    deps.files.set(PATHS[key], bytes(WARN_AT));
    const result = await checkBoardSize(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(name);
    expect(result.text.match(/\.json/g)).toHaveLength(1);
  });

  it('names each of the three files that reach 80 percent of the cap', async () => {
    const deps = await initialized();
    for (const path of Object.values(PATHS)) deps.files.set(path, bytes(WARN_AT));
    const result = await checkBoardSize(deps, HOME);
    expect(result.level).toBe('warn');
    for (const name of [files.board, files.waiting, files.decisionLog]) expect(result.text).toContain(name);
  });

  it('warns for a board file above the cap, which no command can read', async () => {
    const deps = await initialized();
    deps.files.set(PATHS.board, bytes(maxFileBytes + 1));
    const result = await checkBoardSize(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(`${files.board} is ${maxFileBytes + 1} bytes`);
  });

  it('passes for a factory with no board files', async () => {
    const deps = await initialized();
    for (const path of Object.values(PATHS)) expect((await deps.fs.remove(path)).ok).toBe(true);
    expect(await checkBoardSize(deps, HOME)).toMatchObject({ level: 'ok' });
  });

  it('warns that it did not check, and does not fail, when the size of a file cannot be read', async () => {
    const deps = await initialized();
    const broken: Deps = { ...deps, fs: { ...deps.fs, statInfo: async () => failure('cannot read the size: EACCES') } };
    const result = await checkBoardSize(broken, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('not checked');
    expect(result.text).toContain('EACCES');
  });

  it('shows as a warning in the command, and the command is not failed', async () => {
    const deps = await initialized();
    deps.files.set(PATHS.board, bytes(WARN_AT));
    const output = await doctor(deps);
    expect(levelOf(output.json['checks'] as CheckResult[], 'board-size')).toBe('warn');
    expect(output.json).toMatchObject({ summary: { fail: 0 } });
    expect(output.failed).toBe(false);
  });
});

describe('doctor: the lessons file of the coordinator', () => {
  const LESSONS = `${HOME}/.factory/${files.lessons}`;
  /** `count` entries: each has a Rule line, a Why line and a How line. */
  const entries = (count: number): string =>
    Array.from({ length: count }, (_unused, index) => `${lessonLimits.entryMark} rule ${index}\nWhy: a reason\nHow: a step\n`).join('\n');

  it('passes when there is no lessons file yet', async () => {
    const deps = await initialized();
    expect(await checkLessons(deps, HOME)).toMatchObject({ id: 'lessons', level: 'ok' });
  });

  it('still fails a file past its limits while the guard work-conduct is off, because the limits bound the standing instructions', async () => {
    const deps = await initialized();
    const config = sampleConfig();
    writeConfig(deps, { ...config, core: { ...config.core, guards: { [guardIds.workConduct]: 'off' } } });
    deps.seed(`/state/factory/${files.guardRecords}`, JSON.stringify({ schema: 1, records: [{ node: config.core.node.id, root: HOME, prefix: null,
      values: { [guardIds.workConduct]: { value: 'off', at: '2030-01-02T03:04:05.678Z' } },
    }] }));
    deps.files.set(LESSONS, entries(lessonLimits.maxEntries + 1));
    const checks = (await doctor(deps)).json['checks'] as CheckResult[];
    expect(checks.find((entry) => entry.id === checkIds.guards)?.text).toContain('1 off');
    expect(checks.find((entry) => entry.id === checkIds.lessons)).toMatchObject({ level: 'fail' });
  });

  it('passes for a file with 40 entries, and counts the lines that start with Rule: only', async () => {
    const deps = await initialized();
    deps.files.set(LESSONS, entries(lessonLimits.maxEntries));
    expect(await checkLessons(deps, HOME)).toMatchObject({ level: 'ok' });
  });

  it('fails for a file with 41 entries, names the limit and the remedy, and leaves the file as it was', async () => {
    const deps = await initialized();
    const text = entries(lessonLimits.maxEntries + 1);
    deps.files.set(LESSONS, text);
    const result = await checkLessons(deps, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain(`${dirs.state}/${files.lessons} holds 41 entries`);
    expect(result.text).toContain(`more than ${lessonLimits.maxEntries}`);
    expect(result.text).toContain('Remove old entries');
    expect(deps.files.get(LESSONS)).toBe(text);
  });

  it('passes for a file of exactly the size cap, and fails for a file of one byte more', async () => {
    const deps = await initialized();
    const atCap = `${entries(1)}${'x'.repeat(lessonLimits.maxBytes - entries(1).length)}`;
    expect(atCap.length).toBe(lessonLimits.maxBytes);
    deps.files.set(LESSONS, atCap);
    expect(await checkLessons(deps, HOME)).toMatchObject({ level: 'ok' });
    deps.files.set(LESSONS, `${atCap}x`);
    const result = await checkLessons(deps, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain(`${lessonLimits.maxBytes + 1} bytes`);
    expect(result.text).toContain(`more than ${lessonLimits.maxBytes} bytes`);
    expect(deps.files.get(LESSONS)).toBe(`${atCap}x`);
  });

  it('fails for a link, also when the target is a good file, and reads nothing through the link', async () => {
    const TARGET = '/elsewhere/lessons.md';
    const deps = await initialized({ links: { [LESSONS]: TARGET } });
    deps.seed(TARGET, entries(1));
    const result = await checkLessons(deps, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain(`${dirs.state}/${files.lessons} is a link`);
    expect(result.text).toContain('Replace it with a plain file');
    expect(deps.files.get(TARGET)).toBe(entries(1));
  });

  it('fails for a folder at the path of the file', async () => {
    const deps = await initialized();
    deps.seedDir(LESSONS);
    const result = await checkLessons(deps, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('is not a plain file');
  });

  it('fails, and does not pass, when the file cannot be looked at', async () => {
    const deps = await initialized();
    const broken: Deps = { ...deps, fs: { ...deps.fs, lstatInfo: async () => failure('cannot look at the file: EACCES') } };
    const result = await checkLessons(broken, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('EACCES');
  });

  it('fails, and does not pass, when the file cannot be read', async () => {
    const deps = await initialized();
    deps.files.set(LESSONS, entries(1));
    const broken: Deps = { ...deps, fs: { ...deps.fs, readTextLimited: async () => failure('cannot read the file: EIO') } };
    const result = await checkLessons(broken, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('EIO');
  });

  it('shows as a failure in the command, and the command is failed', async () => {
    const deps = await initialized();
    deps.files.set(LESSONS, entries(lessonLimits.maxEntries + 1));
    const output = await doctor(deps);
    expect(levelOf(output.json['checks'] as CheckResult[], 'lessons')).toBe('fail');
    expect(output.failed).toBe(true);
  });
});

describe('doctor: projects', () => {
  const withProject = (deps: FakeDeps) => {
    writeConfig(deps, sampleConfig());
    return inspectConfig(deps, HOME);
  };

  it('is ok when each project path is a git work tree', async () => {
    const deps = makeDeps({ git: { repos: { '/w/node/web': {} } } });
    expect(await checkProjects(deps, HOME, await withProject(deps))).toMatchObject({ id: 'projects', level: 'ok' });
  });

  it('fails and names the project when the path is not a git work tree', async () => {
    const deps = makeDeps();
    const result = await checkProjects(deps, HOME, await withProject(deps));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('web (web)');
  });

  it('is ok for a config without projects, and warns when the config is not valid', async () => {
    const deps = await initialized();
    expect((await checkProjects(deps, HOME, await inspectConfig(deps, HOME))).text).toBe('no project is configured');
    deps.files.set(`${HOME}/factory.yaml`, 'x: 1\n');
    expect((await checkProjects(deps, HOME, await inspectConfig(deps, HOME))).level).toBe('warn');
  });
});

describe('doctor: projects that the factory can not share', () => {
  const WEB = sampleConfig().recipe.projects[0]!;
  const configWith = (projects: readonly Record<string, unknown>[], sources: Record<string, string> = {}): FactoryConfig => {
    const sample = sampleConfig();
    return {
      entry: sample.entry,
      core: { ...sample.core, sources },
      recipe: { ...sample.recipe, projects: projects as unknown as FactoryConfig['recipe']['projects'] },
    };
  };
  const stateOf = async (config: FactoryConfig) => {
    const deps = makeDeps();
    writeConfig(deps, config);
    return { deps, state: await inspectConfig(deps, HOME) };
  };
  const noUrl = (id: string, path: string): Record<string, unknown> => {
    const { url: _url, ...rest } = WEB;
    return { ...rest, id, path };
  };

  it('is ok when each project has a URL that a host serves', async () => {
    const { state } = await stateOf(configWith([WEB]));
    expect(checkProjectUrls(state)).toEqual([
      { id: 'project-urls', level: 'ok', text: '1 project has a URL that can be shared' },
    ]);
  });

  it('is ok for a config without projects', async () => {
    const { state } = await stateOf(configWith([]));
    expect(checkProjectUrls(state)).toEqual([{ id: 'project-urls', level: 'ok', text: 'no project is configured' }]);
  });

  it('warns once per project with no URL, and names the project and the fix', async () => {
    const { state } = await stateOf(configWith([noUrl('lib', 'lib'), WEB, noUrl('tool', 'tool')]));
    const results = checkProjectUrls(state);
    expect(results.map((result) => [result.id, result.level])).toEqual([
      ['project-urls:lib', 'warn'],
      ['project-urls:tool', 'warn'],
    ]);
    expect(results[0]?.text).toContain('cannot be shared with the repo of the project lib');
    expect(results[0]?.text).toContain('Add an origin to the repo and set url for the project in factory.yaml');
    expect(results[0]?.text).toContain('factory doctor');
  });

  it.each([
    ['a file URL', 'file:///srv/acme/web.git', 'is a file URL'],
    ['a path of this machine', '/srv/acme/web', 'is a path of one machine'],
  ])('warns for %s in the url key', async (_name, url, reason) => {
    const { state } = await stateOf(configWith([{ ...WEB, url }]));
    const [result] = checkProjectUrls(state);
    expect(result).toMatchObject({ id: 'project-urls:web', level: 'warn' });
    expect(result?.text).toContain(reason);
  });

  it('names the local source from the local file in the fix, never in a tracked file', async () => {
    const { state, deps } = await stateOf(configWith([noUrl('lib', 'lib')], { lib: '/srv/code/lib' }));
    const [result] = checkProjectUrls(state);
    expect(result?.text).toContain('Add an origin to the repo (/srv/code/lib) and set url');
    expect(deps.files.get(`${HOME}/factory.yaml`)).not.toContain('/srv/code/lib');
  });

  it('finds the source when the key writes the project path another way', async () => {
    const { state } = await stateOf(configWith([noUrl('lib', 'lib')], { 'lib/': '/srv/code/lib' }));
    expect(checkProjectUrls(state)[0]?.text).toContain('(/srv/code/lib)');
  });

  it('is not checked when the config is not valid', async () => {
    const deps = makeDeps();
    deps.files.set(`${HOME}/factory.yaml`, 'x: 1\n');
    expect(checkProjectUrls(await inspectConfig(deps, HOME))).toMatchObject([{ id: 'project-urls', level: 'warn' }]);
  });

  it('warns in the command, does not fail it, and sets no exit code', async () => {
    const deps = makeDeps({ git: { repos: { '/w/node/lib': {} } } });
    writeConfig(deps, configWith([noUrl('lib', 'lib')]));
    const output = await doctor(deps);
    expect(levelOf(output.json['checks'] as CheckResult[], 'project-urls:lib')).toBe('warn');
    expect(output.lines.some((line) => line.level === 'warn' && line.text.includes('cannot be shared'))).toBe(true);
    expect(output.exitCode).toBeUndefined();
  });

  it('fails the config check for a URL with a token, and prints no part of the token', async () => {
    const deps = makeDeps();
    writeConfig(deps, sampleConfig());
    const path = `${HOME}/factory.yaml`;
    const text = deps.files.get(path) ?? '';
    expect(text).toContain('https://github.com/acme/web.git');
    deps.files.set(path, text.replace('https://github.com/', `https://${FAKE_GITHUB_TOKEN}@github.com/`));
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    expect(levelOf(checks, 'config')).toBe('fail');
    expect(checks.find((check) => check.id === 'config')?.text).toContain('recipe.projects.0.url');
    expect(output.failed).toBe(true);
    expect(JSON.stringify(output)).not.toContain(FAKE_GITHUB_TOKEN);
  });
});

describe('doctor: a pulled change in the shared file of a registered root (S-S1)', () => {
  const ADDRESS = '203.0.113.9:8080';
  const PROXY_ENTRY = `proxies:\n  - id: pulled\n    base_url: "http://${ADDRESS}/v1"\n    health: /health\n`;

  /** A registered root whose shared file got a change from a pull. The fake fetch answers 200 to any request. */
  const pulledRoot = async (change: (shared: string) => string): Promise<FakeDeps> => {
    const deps = await initialized({ fetch: () => ok({ status: 200 }), git: { committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    const path = `${HOME}/factory.yaml`;
    deps.files.set(path, change(deps.files.get(path) ?? ''));
    return deps;
  };

  it.each([
    ['a proxies entry', (shared: string) => `${shared}${PROXY_ENTRY}`, 'proxies: is a local key'],
    [
      'the proxy of the session',
      (shared: string) => shared.replace('  model: default\n', `  model: default\n  proxy: pulled\n`),
      'session.proxy: is a local key',
    ],
  ])('fails the config check for %s, names the key and the local file, sends no request and prints no address', async (_name, change, key) => {
    const deps = await pulledRoot(change);
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    const config = checks.find((check) => check.id === 'config');
    expect(config?.level).toBe('fail');
    expect(config?.text).toContain(key);
    expect(config?.text).toContain('factory.local.yaml');
    expect(output.failed).toBe(true);
    expect(deps.fetched).toEqual([]);
    expect(checks.find((check) => check.id === 'proxy')).toMatchObject({
      level: 'warn',
      text: 'not checked: a check of the factory folder failed, so no health check went to a proxy',
    });
    expect(checks.find((check) => check.id === 'root-repo')?.text).toContain(
      'the setup text cannot be checked against the setup acceptance, because factory.yaml is not valid',
    );
    expect(checks.some((check) => check.id.startsWith('proxy:'))).toBe(false);
    const everything = JSON.stringify(output) + output.lines.map((line) => line.text).join('\n');
    expect(everything).not.toContain(ADDRESS);
    expect(everything).not.toContain('pulled');
  });
});

describe('doctor: instruction files at the root and above it', () => {
  /** The user home is another folder, so that the names in `.claude` count at every level above the root. */
  const withFiles = (...paths: readonly string[]): FakeDeps => {
    const deps = makeDeps({ env: { HOME: '/elsewhere/u' } });
    deps.seedDir(HOME);
    for (const path of paths) deps.seed(path, '');
    return deps;
  };
  const levels = [HOME, '/w', '/'];
  const spots = instructionFiles.flatMap((name) => levels.map((folder) => [name, folder] as const));

  it('is ok when no listed file is at the root or above it', async () => {
    const result = await checkInstructionFiles(withFiles(), HOME);
    expect(result).toMatchObject({ id: 'instruction-files', level: 'ok' });
  });

  it.each(spots)('warns with the check id for %s in %s', async (name, folder) => {
    const path = join(folder, name);
    const result = await checkInstructionFiles(withFiles(path), HOME);
    expect(result.id).toBe(checkIds.instructionFiles);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(path);
  });

  it('names every file, from the root up, in one warning', async () => {
    const root = `${HOME}/CLAUDE.local.md`;
    const parent = '/w/AGENTS.md';
    const top = '/GEMINI.md';
    const result = await checkInstructionFiles(withFiles(top, parent, root), HOME);
    expect(result.level).toBe('warn');
    const positions = [root, parent, top].map((path) => result.text.indexOf(path));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('warns and does not fail when a folder above the root can not be read', async () => {
    const deps = withFiles();
    const unreadable: Deps = {
      ...deps,
      fs: { ...deps.fs, lstat: async (path) => (dirname(path) === '/w' ? failure(`cannot stat ${path}: EACCES`) : deps.fs.lstat(path)) },
    };
    const result = await checkInstructionFiles(unreadable, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('/w');
    expect(result.text).toContain('EACCES');
  });

  it('warns that the walk stopped at 64 folders', async () => {
    const deep = `/${Array.from({ length: 70 }, (_, index) => `d${index}`).join('/')}`;
    const deps = withFiles();
    deps.seedDir(deep);
    const result = await checkInstructionFiles(deps, deep);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('64');
  });

  it('does not look inside the user Claude folder', async () => {
    const deps = makeDeps({ env: { HOME: '/w' } });
    deps.seedDir(HOME);
    deps.seed('/w/.claude/CLAUDE.md', '');
    deps.seed('/w/.claude/settings.json', '');
    const seen: string[] = [];
    const result = await checkInstructionFiles(withFsWatch(deps, (_method, path) => seen.push(path)), HOME);
    expect(result.level).toBe('ok');
    expect(seen.filter((path) => path === '/w/.claude' || path.startsWith('/w/.claude/'))).toEqual([]);
  });

  it('shows a warning line in the doctor command that does not fail it', async () => {
    const deps = await initialized({ env: { HOME: '/elsewhere/u' } });
    deps.seed('/w/AGENTS.md', '');
    deps.seedDir(`${HOME}/.factory/.git`);
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    expect(levelOf(checks, 'instruction-files')).toBe('warn');
    expect(output.lines.some((line) => line.level === 'warn' && line.text.startsWith('instruction-files') && line.text.includes('/w/AGENTS.md'))).toBe(true);
    expect(output.failed).toBe(false);
    expect(output.json['summary']).toMatchObject({ fail: 0 });
  });

  it('gives the same text as the warning that start and init print', async () => {
    const deps = withFiles('/w/CLAUDE.md');
    const result = await checkInstructionFiles(deps, HOME);
    const lines = instructionFileWarnings(await scanInstructionFiles(deps, HOME));
    expect(result.text).toBe(lines.join(' '));
  });
});

describe('doctor: the command', () => {
  it('passes on a fresh node: no failure, so it is not failed', async () => {
    const deps = await initialized({ git: { ...GUARD_ON, repos: { [HOME]: {} }, committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    const output = await doctor(deps);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ schema: 'factory.doctor/v1', ok: true, home: HOME });
    const ids = (output.json['checks'] as CheckResult[]).map((result) => result.id);
    expect(ids).toEqual([
      'config',
      'guards',
      'config-version',
      'local-file',
      'state',
      'root',
      'temp-folder',
      'index',
      'node-id',
      'blocks',
      'packets',
      'setup-text',
      'role-delivery',
      'roles',
      'tracker',
      'idle-compaction',
      'children',
      'secrets',
      'root-repo',
      'root-files',
      'project-paths',
      'permission-mode',
      'delegations',
      'instruction-files',
      'proxy-env',
      'proxy',
      'tools',
      'agent-version',
      'state-repo',
      'state-guard',
      'board-size',
      'lessons',
      'projects',
      'project-urls',
    ]);
    expect(output.lines.at(-1)?.text).toBe('33 ok, 1 warnings, 0 failures');
  });

  it.each([
    ['guides:archive/plan.md', 'has a refused doc path'],
    ['guides:.private/plan.md', 'has a refused doc path'],
    ['guides:notes/Factory.Local.yaml', 'has a refused doc path'],
    ['guides:plan.md', 'is not clear'],
  ])('checks each stored path below a doc folder without a file read: %s', async (text, reason) => {
    const deps = await initialized({ env: { HOME: '/person' }, links: { '/exports/guides/archive': '/archive' } });
    const local = `${HOME}/factory.local.yaml`;
    deps.seed(local, `${deps.files.get(local)}\ndoc_folders: { guides: /exports/guides }\n`);
    deps.seed('/exports/guides/notes.md', 'Notes');
    deps.seed('/exports/guides/plan.md', 'Plan');
    deps.seed(`${HOME}/guides:plan.md`, 'Legacy plan');
    const docs = ['guides:notes.md', text];
    deps.seed(`${HOME}/.factory/board.json`, JSON.stringify({ merge: [], items: [{ id: 'B-1', title: 'Plan', status: 'open', docs }] }));
    const opened: string[] = [];
    const output = await doctor(withFsWatch(deps, (method, path) => {
      if (method === 'openChecked' && path.startsWith('/exports/')) opened.push(path);
    }));
    const row = (output.json['checks'] as CheckResult[]).find(({ id }) => id === 'doc-folders');
    expect(row).toMatchObject({ level: 'fail', text: expect.stringContaining(reason) });
    expect(row?.text).not.toContain('is ready');
    expect(opened).toEqual([]);
    expect(JSON.stringify(output.json)).not.toContain('/exports/');
  });

  it.each([
    { name: 'a missing folder', folders: { guides: '/exports/guides' }, docs: [], ready: false, unreadable: false, text: 'folder guides is missing' },
    { name: 'an unset folder name', folders: null, docs: ['remote:plan.md'], ready: false, unreadable: false, text: 'folder remote is not set here' },
    { name: 'an unreadable board', folders: { guides: '/exports/guides' }, docs: [], ready: true, unreadable: true, text: 'cannot check the doc entries of the board' },
  ])('warns about $name in the doc folder check', async ({ folders, docs, ready, unreadable, text }) => {
    const deps = await initialized({ env: { HOME: '/person' } });
    const local = `${HOME}/factory.local.yaml`;
    if (folders !== null) deps.seed(local, `${deps.files.get(local)}\ndoc_folders: ${JSON.stringify(folders)}\n`);
    if (ready) deps.seedDir('/exports/guides');
    const board = { merge: [], items: [{ id: 'B-1', title: 'Plan', status: 'open', docs }] };
    deps.seed(`${HOME}/.factory/board.json`, unreadable ? 'not JSON' : JSON.stringify(board));
    const output = await doctor(deps);
    expect(output.json['checks']).toContainEqual({ id: 'doc-folders', level: 'warn', text });
  });

  it('prints paths for ready, missing and refused doc folders only in text', async () => {
    const paths = { guides: '/exports/guides', gone: '/exports/gone\nfolder', refused: '/exports/linked\tfolder' };
    const target = '/exports/real\nfolder';
    const deps = await initialized({ env: { HOME: '/person', XDG_STATE_HOME: '/local/state' }, links: { [paths.refused]: target } });
    const local = `${HOME}/factory.local.yaml`;
    deps.seedDir(paths.guides);
    deps.seedDir(paths.refused);
    deps.seedDir(target);
    deps.seed(local, `${deps.files.get(local)}\ndoc_folders: ${JSON.stringify(paths)}\n`);
    deps.seed(`${HOME}/.factory/board.json`, JSON.stringify({ merge: [], items: [{ id: 'B-1', title: 'Plan', status: 'open', docs: ['remote:plan.md'] }] }));
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    expect(checks).toHaveLength(35);
    const row = checks.find(({ id }) => id === 'doc-folders');
    expect(row).toMatchObject({ level: 'fail' });
    expect(row?.text).toContain('folder guides is ready');
    expect(row?.text).toContain('folder gone is missing');
    expect(row?.text).toContain('folder refused is not a plain folder');
    expect(row?.text).toContain('folder remote is not set here');
    expect(output.lines.map((line) => line.text)).toEqual(expect.arrayContaining([
      'guides: /exports/guides',
      'gone: /exports/gone\\nfolder',
      'refused: /exports/linked\\tfolder (real path: /exports/real\\nfolder)',
    ]));
    expect(JSON.stringify(output.json)).not.toContain('/exports/');
  });

  it('is failed when one check fails, and not failed for warnings only', async () => {
    const warned = await initialized({ env: { ANTHROPIC_BASE_URL: 'http://x' } });
    warned.seedDir(`${HOME}/.factory/.git`);
    const warnedOutput = await doctor(warned);
    expect(warnedOutput.json['summary']).toMatchObject({ fail: 0 });
    expect(warnedOutput.failed).toBe(false);

    const broken = await initialized();
    broken.files.set(`${HOME}/factory.yaml`, 'schema: 2\n');
    const output = await doctor(broken);
    expect(output.failed).toBe(true);
    expect(levelOf(output.json['checks'] as CheckResult[], 'config')).toBe('fail');
  });

  it('prints one line for each check with its level, and never an environment value', async () => {
    const deps = await initialized({ env: { ANTHROPIC_BASE_URL: 'http://user:topsecret@h:1', GH_TOKEN: 'ghp_zzzzzzzzzzzz' } });
    const output = await doctor(deps);
    const text = JSON.stringify(output);
    expect(text).not.toContain('topsecret');
    expect(text).not.toContain('ghp_zzzz');
    expect(output.lines.filter((line) => line.level !== 'text')).toHaveLength(34);
  });

  it('finds the node by walking up from the current folder', async () => {
    const deps = await initialized();
    const inside = createFakeDeps({ cwd: `${HOME}/deep/er`, env: { XDG_STATE_HOME: '/state' } });
    for (const [path, text] of deps.files) inside.seed(path, text);
    for (const dir of deps.dirs) inside.seedDir(dir);
    inside.seedDir(`${HOME}/deep/er`);
    const result = await runDoctor(inside, { home: undefined });
    expect(result.ok && result.value.json['home']).toBe(HOME);
  });

  it('fails when no config file is found and no home is given', async () => {
    const result = await runDoctor(createFakeDeps({ cwd: '/empty' }), { home: undefined });
    expect(result).toMatchObject({ ok: false, error: { kind: 'usage' } });
    if (!result.ok) expect(result.error.hint).toContain('--home DIR');
  });

  it('fails when the home is not a folder', async () => {
    const deps = makeDeps();
    deps.seed('/w/file', 'x');
    const file = await runDoctor(deps, { home: '/w/file' });
    expect(file).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!file.ok) expect(file.error.message).toContain('/w/file is not a folder');
    const none = await runDoctor(deps, { home: '/w/none' });
    expect(none).toMatchObject({ ok: false, error: { kind: 'failure' } });
    if (!none.ok) expect(none.error.message).toContain('/w/none is not a folder');
  });

  it('reports a failing run of git as a warning of the state repo and as a failed tools check, not as a crash', async () => {
    const deps = await initialized();
    deps.seedDir(`${HOME}/.factory/.git`);
    const broken = { ...deps, run: async () => failure('cannot run git: EACCES') };
    const result = await runDoctor(broken, { home: HOME });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const checks = result.value.json['checks'] as CheckResult[];
    expect(levelOf(checks, 'state-repo')).toBe('warn');
    expect(checks.find((entry) => entry.id === 'tools')).toMatchObject({ level: 'fail', text: expect.stringContaining('cannot read the version of git') });
    expect(result.value.failed).toBe(true);
  });
});

describe('doctor: the local file', () => {
  const LOCAL = `${HOME}/factory.local.yaml`;

  it('is ok for a file with mode 600 that the account owns', async () => {
    const deps = await initialized();
    expect(await checkLocalFile(deps, HOME)).toEqual({
      id: 'local-file',
      level: 'ok',
      text: 'factory.local.yaml has no group or other access',
    });
  });

  it('warns for a file that others can read, names the chmod command and changes no mode', async () => {
    const deps = await initialized({ git: { committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    deps.modes.set(LOCAL, 0o644);
    const result = await checkLocalFile(deps, HOME);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('chmod 600 factory.local.yaml');
    expect(deps.modes.get(LOCAL)).toBe(0o644);
    const run = await doctor(deps);
    expect(levelOf(run.json['checks'] as CheckResult[], 'local-file')).toBe('warn');
    expect(run.failed).toBe(false);
    expect(deps.modes.get(LOCAL)).toBe(0o644);
  });

  it.each([
    ['a group write bit', (deps: FakeDeps) => deps.modes.set(LOCAL, 0o660)],
    ['an other write bit', (deps: FakeDeps) => deps.modes.set(LOCAL, 0o602)],
    ['another owner', (deps: FakeDeps) => deps.owners.set(LOCAL, 0)],
  ])('fails for a file with %s, and names the chmod command', async (_name, change) => {
    const deps = await initialized();
    change(deps);
    const result = await checkLocalFile(deps, HOME);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('factory.local.yaml');
    expect(result.text).toContain('chmod 600 factory.local.yaml');
    const run = await doctor(deps);
    expect(levelOf(run.json['checks'] as CheckResult[], 'config')).toBe('fail');
    expect(levelOf(run.json['checks'] as CheckResult[], 'local-file')).toBe('fail');
    expect(run.failed).toBe(true);
  });

  it('exits 2 when the shared file is there and the local file is not, and names init', async () => {
    const deps = await initialized();
    deps.files.delete(LOCAL);
    const run = await doctor(deps);
    expect(run.exitCode).toBe(2);
    expect(run.failed).toBe(true);
    const checks = run.json['checks'] as CheckResult[];
    expect(checks.find((result) => result.id === 'config')?.text).toContain('factory init');
    expect(levelOf(checks, 'local-file')).toBe('warn');
  });

  it('sets no exit code for a config that is intact, or that fails for another reason', async () => {
    const intact = await doctor(await initialized());
    expect(intact.exitCode).toBeUndefined();
    const broken = await initialized();
    broken.files.set(`${HOME}/factory.yaml`, 'a: [1\n');
    const run = await doctor(broken);
    expect(run.failed).toBe(true);
    expect(run.exitCode).toBeUndefined();
  });

  it('never reads or prints the content of a local file that it refuses', async () => {
    const deps = await initialized();
    deps.files.set(LOCAL, `${deps.files.get(LOCAL) ?? ''}extra: ${FAKE_GITHUB_TOKEN}\n`);
    deps.modes.set(LOCAL, 0o666);
    const run = await doctor(deps);
    expect(JSON.stringify(run)).not.toContain(FAKE_GITHUB_TOKEN);
  });

  it('names the local file when a token is in it, never the value', async () => {
    const deps = await initialized();
    deps.files.set(LOCAL, deps.files.get(LOCAL)?.replace('sources: {}', `sources:\n  api: ${FAKE_GITHUB_TOKEN}`) ?? '');
    const result = checkSecrets(await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('sources.api');
    expect(result.text).toContain('factory.local.yaml');
    expect(result.text).not.toContain('ghp_');
  });

  describe('when the local file is a link', () => {
    const linkedLocal = async (): Promise<FakeDeps> => {
      const links: Record<string, string> = {};
      const deps = await initialized({ links });
      links[LOCAL] = '/outside/factory.local.yaml';
      return deps;
    };

    it('exits 4, fails the config and local file checks, and names one remedy', async () => {
      const deps = await linkedLocal();
      const run = await doctor(deps);
      expect(run.exitCode).toBe(4);
      expect(run.failed).toBe(true);
      const checks = run.json['checks'] as CheckResult[];
      expect(levelOf(checks, 'config')).toBe('fail');
      expect(levelOf(checks, 'local-file')).toBe('fail');
      const text = checks.find((result) => result.id === 'local-file')?.text ?? '';
      expect(text).toContain('factory.local.yaml is a link');
      expect(text).toContain('factory init');
    });

    it('changes no mode: a link is checked before the mode', async () => {
      const deps = await linkedLocal();
      deps.modes.set(LOCAL, 0o644);
      await doctor(deps);
      expect(deps.modes.get(LOCAL)).toBe(0o644);
    });
  });

  it.each([
    ['a group write bit', (deps: FakeDeps) => deps.modes.set(LOCAL, 0o660)],
    ['another owner', (deps: FakeDeps) => deps.owners.set(LOCAL, 0)],
  ])('exits 4 for a local file with %s', async (_name, change) => {
    const deps = await initialized();
    change(deps);
    expect((await doctor(deps)).exitCode).toBe(4);
  });

  it('sets no exit code for a local file with read bits only: it warns', async () => {
    const deps = await initialized();
    deps.modes.set(LOCAL, 0o644);
    const run = await doctor(deps);
    expect(run.exitCode).toBeUndefined();
    expect(levelOf(run.json['checks'] as CheckResult[], 'local-file')).toBe('warn');
  });
});

describe('doctor: the setup text and the rendered blocks', () => {
  const SETUP = `${HOME}/setup/coordinator.md`;
  const SETUP_WORKER = `${HOME}/setup/roles/worker.md`;
  const WORKER_MD = `${HOME}/.factory/roles/worker.md`;
  const LOCAL = `${HOME}/factory.local.yaml`;
  const setupCheck = async (deps: FakeDeps): Promise<CheckResult> => checkSetupText(deps, HOME);

  it('is ok on a new node, where every line is in a block', async () => {
    const deps = await initialized();
    expect(await setupCheck(deps)).toMatchObject({ id: 'setup-text', level: 'ok' });
  });

  it.each([CLAUDE_MD, WORKER_MD])('does not count lines in %s if its bytes are not UTF-8', async (file) => {
    const deps = await initialized();
    deps.invalidUtf8.add(file);
    const result = await setupCheck(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain(file);
    expect(result.text).toContain('not valid UTF-8');
  });

  it('warns when coordinator/CLAUDE.md holds text outside its blocks that the setup file does not hold, and names the setup file', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, `My own rules.\nA second rule.\n\n${deps.files.get(CLAUDE_MD) ?? ''}`);
    const result = await setupCheck(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toBe(
      'coordinator/CLAUDE.md holds 2 lines outside its blocks that setup/coordinator.md does not hold. ' +
        'Only the setup folder travels. Move the text to setup/coordinator.md, then run "factory upgrade".',
    );
  });

  it('never prints the text of the person', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, `A private line.\n\n${deps.files.get(CLAUDE_MD) ?? ''}`);
    const run = await doctor(deps);
    expect(JSON.stringify(run)).not.toContain('A private line.');
    expect(levelOf(run.json['checks'] as CheckResult[], 'setup-text')).toBe('warn');
  });

  it('counts a line once when it is singular, and names no line that the setup file holds', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, `Shared rule.\nOnly here.\n\n${deps.files.get(CLAUDE_MD) ?? ''}`);
    deps.files.set(SETUP, 'Shared rule.\n');
    const result = await setupCheck(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('holds 1 line outside its blocks');
  });

  it('is ok when the setup file holds every line that stands outside the blocks', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, `Shared rule.\n\n${deps.files.get(CLAUDE_MD) ?? ''}`);
    deps.files.set(SETUP, 'Shared rule.\n');
    expect((await setupCheck(deps)).level).toBe('ok');
  });

  it('does not count the lines inside a block, edited or not', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, (deps.files.get(CLAUDE_MD) ?? '').replace('Coordinate. Do not produce.', 'Do as you like.'));
    expect((await setupCheck(deps)).level).toBe('ok');
  });

  it('checks the worker file too, and names the worker text of the setup folder', async () => {
    const deps = await initialized();
    deps.files.set(WORKER_MD, `Notes of mine.\n\n${deps.files.get(WORKER_MD) ?? ''}`);
    const result = await setupCheck(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('.factory/roles/worker.md holds 1 line outside its blocks that setup/roles/worker.md does not hold');
    expect(result.text).toContain('Move the text to setup/roles/worker.md');
    expect(result.text).not.toContain('coordinator/CLAUDE.md');
  });

  it('names both setup files when both rendered files hold such text', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, `One.\n\n${deps.files.get(CLAUDE_MD) ?? ''}`);
    deps.files.set(WORKER_MD, `Two.\n\n${deps.files.get(WORKER_MD) ?? ''}`);
    const result = await setupCheck(deps);
    expect(result.text).toContain('Move the text to setup/coordinator.md or to setup/roles/worker.md');
  });

  it('is ok when the rendered files are not there', async () => {
    const deps = await initialized();
    deps.files.delete(CLAUDE_MD);
    deps.files.delete(WORKER_MD);
    expect((await setupCheck(deps)).level).toBe('ok');
  });

  it('leaves a file with broken markers to the blocks check', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, '<!-- factory:begin x v1 sha256=zz -->\nLoose text.\n');
    expect((await setupCheck(deps)).level).toBe('ok');
  });

  it('fails, and reads nothing, when the setup text is a link', async () => {
    const links: Record<string, string> = {};
    const deps = await initialized({ links });
    links[SETUP] = '/outside/notes.md';
    const result = await setupCheck(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('setup/coordinator.md is a link');
    const blocks = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(blocks.level).toBe('fail');
    expect(blocks.text).toContain('setup/coordinator.md is a link');
  });

  it('fails the blocks check for a setup file that holds a block marker, and names the file', async () => {
    const deps = await initialized();
    deps.files.set(SETUP, '<!-- factory:begin coordinator v1 sha256=abc -->\n');
    const blocks = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(blocks.level).toBe('fail');
    expect(blocks.text).toContain('setup/coordinator.md holds a line that starts a managed block');
  });

  it('warns that an intact safety block is out of date after a prefix change in the local file, and names upgrade', async () => {
    const deps = await initialized();
    const before = deps.files.get(LOCAL) ?? '';
    expect(before).toContain('typed by');
    deps.files.set(LOCAL, before.replace('typed by', 'sent by'));
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('safety (out of date, in /w/node/coordinator/CLAUDE.md)');
    expect(result.text).toContain('Run "factory upgrade".');
  });

  it('warns that a setup block is out of date after a change of the setup file, and names upgrade', async () => {
    const deps = await initialized();
    deps.files.set(SETUP, 'A new shared rule.\n');
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('setup (out of date');
    expect(result.text).toContain('Run "factory upgrade".');
    expect(result.text).not.toContain('--overwrite');
  });

  it('warns that an edited setup block is put back by upgrade, and names the setup file', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, (deps.files.get(CLAUDE_MD) ?? '').replace('Write your own text', 'Changed by hand'));
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('setup (edited, in /w/node/coordinator/CLAUDE.md)');
    expect(result.text).toContain(
      'Move your edit to setup/coordinator.md, then run "factory upgrade". It puts back the text of that file and keeps the old text in a backup file.',
    );
    expect(result.text).not.toContain('--overwrite');
  });

  it('names the worker setup file for an edited setup-worker block', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/.factory/roles/worker.md`, (deps.files.get(`${HOME}/.factory/roles/worker.md`) ?? '').replace('Write your own text', 'Changed by hand'));
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('setup-worker (edited');
    expect(result.text).toContain('Move your edit to setup/roles/worker.md');
  });

  it('names a block under the old name of an earlier version, and not a missing block, after an upgrade kept it', async () => {
    const deps = await initialized();
    const worker = renderBlock({ name: 'protocol', version: 1, body: 'Old rules.' });
    if (!worker.ok) throw new Error(worker.error.message);
    deps.files.set(`${HOME}/.factory/roles/worker.md`, `${worker.value.replace('Old rules.', 'Edited rules.')}\n`);
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.text).toContain('protocol (edited, in /w/node/.factory/roles/worker.md): the layer of this node needs the block worker');
    expect(result.text).toContain('Run "factory upgrade --overwrite protocol" to replace it.');
    expect(result.text).not.toMatch(/(^|; )worker \(missing/);
  });

  it('warns that a setup block that is not there is added by upgrade', async () => {
    const deps = await initialized();
    const claude = deps.files.get(CLAUDE_MD) ?? '';
    deps.files.set(CLAUDE_MD, claude.slice(0, claude.indexOf('<!-- factory:begin setup')));
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('setup (missing');
    expect(result.text).toContain('Run "factory upgrade".');
  });

  it('counts the worker setup file as the source of the worker setup block', async () => {
    const deps = await initialized();
    deps.files.set(SETUP_WORKER, 'A rule for every worker.\n');
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.text).toContain('setup-worker (out of date');
  });
});

describe('doctor: the path from the setup text to the sessions of the workers', () => {
  const copyOf = (id: string, project = 'web'): string => `${HOME}/work-copies/${project}/${id}`;
  const SETUP_TEXT = 'Write tests first.\n';

  /** A worker with a valid record. Its work copy holds no file yet. */
  const withWorker = async (deps: FakeDeps, id: string, project = 'web'): Promise<string> => {
    const workCopy = copyOf(id, project);
    const written = await writeWorkerRecord(deps, HOME, { id, project, workCopy, branch: `worker/${id}` });
    expect(written.ok).toBe(true);
    return workCopy;
  };

  /** The hook settings file of a work copy, with these hooks. */
  const seedHooks = (deps: FakeDeps, workCopy: string, hooks: Record<string, unknown>): void =>
    deps.seed(settingsFileOf(workCopy), JSON.stringify({ hooks }));

  const without = (event: string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== event));

  /** The same files, with a link at each of these paths. A fake file system takes its links at creation. */
  const withLinks = (source: FakeDeps, links: Record<string, string>): FakeDeps => {
    const linked = makeDeps({ links });
    for (const [path, text] of source.files) linked.seed(path, text);
    for (const dir of source.dirs) linked.seedDir(dir);
    return linked;
  };

  const check = async (deps: FakeDeps): Promise<CheckResult> => checkRoleDelivery(deps, HOME, await inspectConfig(deps, HOME));

  it('is ok for a node with no worker, and names the cap and where the acceptance is kept, in words and with no path', async () => {
    const deps = await initialized();
    const result = await check(deps);
    expect(result).toMatchObject({ id: 'role-delivery', level: 'ok' });
    expect(result.text).toMatch(/^every hook event in 0 of 0 work copies; role text \d+ of 9000 characters/);
    expect(result.text).toContain(files.setupAcceptances);
    expect(result.text).not.toContain('/state');
  });

  it('is ok when every work copy holds the hook, and counts the copies', async () => {
    const deps = await initialized();
    seedOwnHooks(deps, await withWorker(deps, 'alpha'));
    seedOwnHooks(deps, await withWorker(deps, 'beta', 'api'));
    const result = await check(deps);
    expect(result.level).toBe('ok');
    expect(result.text).toContain('every hook event in 2 of 2 work copies');
  });

  it('gives the size of the accepted text in the line', async () => {
    const deps = await initialized();
    const sizeOf = (text: string): number => Number(/role text (\d+) of/.exec(text)?.[1]);
    seedAcceptedSetup(deps, HOME, `${'x'.repeat(100)}\n`);
    const short = sizeOf((await check(deps)).text);
    seedAcceptedSetup(deps, HOME, `${'x'.repeat(300)}\n`);
    expect(sizeOf((await check(deps)).text)).toBe(short + 200);
  });

  it('warns for a work copy with no hook settings, counts it out, and gives one remedy: start over with a new worker', async () => {
    const deps = await initialized();
    seedOwnHooks(deps, await withWorker(deps, 'alpha'));
    await withWorker(deps, 'beta');
    const result = await check(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 1 of 2 work copies');
    expect(result.text).toContain('beta');
    expect(result.text).toContain('Run "factory dismiss beta", then "factory worker new beta --project web"');
    expect(result.text).not.toContain('factory worker resume');
  });

  it('warns for a work copy that lacks only the SessionStart hook, and the remedy is upgrade, then resume', async () => {
    const deps = await initialized();
    seedHooks(deps, await withWorker(deps, 'alpha'), without('SessionStart'));
    const result = await check(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 0 of 1 work copies');
    expect(result.text).toContain('Run "factory upgrade", then "factory worker resume alpha".');
    expect(result.text).not.toContain('factory dismiss');
  });

  it('counts a SessionStart hook under the startup matcher only as missing', async () => {
    const deps = await initialized();
    const hooks = { ...ownSettingsEntries.hooks, SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'factory hook SessionStart' }] }] };
    seedHooks(deps, await withWorker(deps, 'alpha'), hooks);
    const result = await check(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 0 of 1 work copies');
  });

  it.each(['PreCompact', 'Notification'])(
    'warns for a work copy that lacks only the %s hook, names that event, and the remedy is upgrade, then resume',
    async (event) => {
      const deps = await initialized();
      seedHooks(deps, await withWorker(deps, 'alpha'), without(event));
      const result = await check(deps);
      expect(result.level).toBe('warn');
      expect(result.text).toContain('every hook event in 0 of 1 work copies');
      expect(result.text).toContain(`alpha: the hook settings of the work copy lack the hook of these events: ${event}.`);
      expect(result.text).not.toContain('SessionStart');
      expect(result.text).toContain('Run "factory upgrade", then "factory worker resume alpha".');
      expect(result.text).not.toContain('factory dismiss');
    },
  );

  it('names each event that a work copy lacks, in the order of the list', async () => {
    const deps = await initialized();
    const hooks = Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== 'Stop' && name !== 'PreToolUse'));
    seedHooks(deps, await withWorker(deps, 'alpha'), hooks);
    expect((await check(deps)).text).toContain('lack the hook of these events: Stop, PreToolUse.');
  });

  it('warns exactly when a launch refuses the hook settings of the work copy', async () => {
    const cases: readonly (readonly [string, (deps: FakeDeps, workCopy: string) => void])[] = [
      ['a work copy with every hook', (deps, workCopy) => seedOwnHooks(deps, workCopy)],
      ['a work copy that lacks only PreToolUse', (deps, workCopy) => seedHooks(deps, workCopy, without('PreToolUse'))],
      ['a work copy that lacks only SessionStart', (deps, workCopy) => seedHooks(deps, workCopy, without('SessionStart'))],
      ['a work copy with a Notification hook under another matcher', (deps, workCopy) => {
        const hooks = { ...ownSettingsEntries.hooks, Notification: [{ matcher: 'idle_prompt', hooks: ownSettingsEntries.hooks['Notification']?.[0]?.hooks ?? [] }] };
        seedHooks(deps, workCopy, hooks);
      }],
      ['a work copy with a hooks value of a wrong shape', (deps, workCopy) => deps.seed(settingsFileOf(workCopy), '{"hooks": []}')],
      ['a work copy with no settings file', () => undefined],
    ];
    const outcomes: { readonly name: string; readonly warns: boolean; readonly refuses: boolean }[] = [];
    for (const [name, seed] of cases) {
      const deps = await initialized();
      const workCopy = await withWorker(deps, 'alpha');
      seed(deps, workCopy);
      const launch = await requireOwnHooks(deps, { home: HOME, folder: workCopy, then: 'worker resume alpha' });
      outcomes.push({ name, warns: (await check(deps)).level === 'warn', refuses: !launch.ok });
    }
    expect(outcomes.filter((outcome) => outcome.warns !== outcome.refuses)).toEqual([]);
    expect(outcomes.map((outcome) => outcome.warns)).toEqual([false, true, true, true, true, true]);
  });

  it.each(['not json', '[]', '{"hooks": {"Stop": "x"}}', ' '.repeat(maxFileBytes + 1)])(
    'keeps the all-events warning and the new-worker remedy for a file that does not parse (case %#)',
    async (text) => {
      const deps = await initialized();
      const workCopy = await withWorker(deps, 'alpha');
      deps.seed(settingsFileOf(workCopy), text);
      const result = await check(deps);
      expect(result.level).toBe('warn');
      expect(result.text).toContain(`lack the hook of these events: ${Object.keys(ownSettingsEntries.hooks).join(', ')}.`);
      expect(result.text).toContain('Run "factory dismiss alpha", then "factory worker new alpha --project web"');
      expect(result.text).not.toContain('factory upgrade');
    },
  );

  it('warns for hook settings that are a link, reads nothing through the link, and names the link in its remedy', async () => {
    const TARGET = '/elsewhere/settings.json';
    const plain = await initialized();
    await withWorker(plain, 'alpha');
    plain.seedDir(`${copyOf('alpha')}/.claude`);
    plain.seed(TARGET, OWN_SETTINGS_TEXT);
    const result = await check(withLinks(plain, { [settingsFileOf(copyOf('alpha'))]: TARGET }));
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 0 of 1 work copies');
    expect(result.text).toContain('Replace the hook settings file of alpha with a plain file');
  });

  it.each([copyOf('alpha'), `${copyOf('alpha')}/.claude`])(
    'warns for a linked folder at %s and names a plain folder in the remedy',
    async (path) => {
      const plain = await initialized();
      seedOwnHooks(plain, await withWorker(plain, 'alpha'));
      const linked = withLinks(plain, { [path]: '/elsewhere/settings' });
      const reads: string[] = [];
      const watched = withFsWatch(linked, (method, file) => { if (method === 'readTextLimited') reads.push(file); });
      const result = await check(watched);
      expect(result.level).toBe('warn');
      expect(result.text).toContain('every hook event in 0 of 1 work copies');
      expect(result.text).toContain('the hook settings folder of the work copy is a link');
      expect(result.text).toContain('Replace the hook settings folder of alpha with a plain folder.');
      expect(result.text).toContain('Run "factory upgrade", then "factory worker resume alpha".');
      expect(reads).not.toContain(settingsFileOf(copyOf('alpha')));
    },
  );

  it('fails for a setup text that the owner did not accept, and the one remedy accepts it and runs the check again', async () => {
    const deps = await initialized();
    seedUnacceptedSetup(deps, HOME, SETUP_TEXT);
    const result = await check(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('role text refused: the setup file is not accepted');
    expect(result.text).toContain('run "factory doctor" again.');
    expect(result.text).not.toContain(SETUP_TEXT.trim());
  });

  it('fails for a text above the cap, and names its size and the cap', async () => {
    const deps = await initialized();
    seedAcceptedSetup(deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
    const result = await check(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toMatch(/the role text has \d+ characters, and the cap is 9000 characters\. Shorten setup\/roles\/worker\.md to \d+ characters or fewer/);
  });

  it('fails for a setup file that is a link', async () => {
    const result = await check(withLinks(await initialized(), { [`${HOME}/setup/roles/worker.md`]: '/elsewhere/worker.md' }));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('role text refused: a link is in the path of the setup file');
  });

  it('fails for a role text fault, and still lists the work copy gaps with their remedies', async () => {
    const deps = await initialized();
    await withWorker(deps, 'alpha');
    seedUnacceptedSetup(deps, HOME, SETUP_TEXT);
    const result = await check(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('every hook event in 0 of 1 work copies');
    expect(result.text).toContain('role text refused: the setup file is not accepted');
    expect(result.text).toContain('Run "factory dismiss alpha"');
  });

  describe('a work copy whose hook settings cannot be read', () => {
    /** The same files, with a read fault on the settings folder of this work copy. */
    const unreadable = (deps: FakeDeps, workCopy: string): FakeDeps => ({
      ...deps,
      fs: {
        ...deps.fs,
        lstat: async (path) => (path.startsWith(`${workCopy}/.claude`) ? failure('the folder cannot be read') : deps.fs.lstat(path)),
      },
    });

    it('warns, counts the copy out, and gives one remedy', async () => {
      const deps = await initialized();
      seedOwnHooks(deps, await withWorker(deps, 'alpha'));
      const beta = await withWorker(deps, 'beta');
      seedOwnHooks(deps, beta);
      const result = await check(unreadable(deps, beta));
      expect(result.level).toBe('warn');
      expect(result.text).toContain('every hook event in 1 of 2 work copies');
      expect(result.text).toContain('beta: the hook settings of the work copy are not checked (the folder cannot be read).');
      expect(result.text).toContain('Make the hook settings of beta readable, then run "factory doctor" again.');
    });

    it('still fails for a role text fault', async () => {
      const deps = await initialized();
      const alpha = await withWorker(deps, 'alpha');
      seedOwnHooks(deps, alpha);
      seedUnacceptedSetup(deps, HOME, SETUP_TEXT);
      const result = await check(unreadable(deps, alpha));
      expect(result.level).toBe('fail');
      expect(result.text).toContain('role text refused: the setup file is not accepted');
      expect(result.text).toContain('alpha: the hook settings of the work copy are not checked');
    });
  });

  it('is ok for a layer with no worker file, and reads no work copy', async () => {
    const deps = await initialized();
    await withWorker(deps, 'alpha');
    const config = await inspectConfig(deps, HOME);
    if (config.kind !== 'valid') throw new Error('the config is not valid');
    const bare = { ...config, value: { ...config.value, entry: { ...config.value.entry, roles: { ...config.value.entry.roles, templateFor: () => null } } } };
    const result = await checkRoleDelivery(deps, HOME, bare);
    expect(result).toMatchObject({ id: 'role-delivery', level: 'ok' });
    expect(result.text).toContain('no worker file');
    expect(result.text).not.toContain('alpha');
  });

  it('is not checked when the config is not valid', async () => {
    const deps = await initialized();
    deps.files.set(`${HOME}/factory.yaml`, 'schema: 2\n');
    expect(await checkRoleDelivery(deps, HOME, await inspectConfig(deps, HOME))).toMatchObject({ id: 'role-delivery', level: 'warn' });
  });

  it('fails when the list of the workers cannot be read', async () => {
    const result = await check(withLinks(await initialized(), { [layoutOf(HOME).workersDir]: '/elsewhere/workers' }));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('is a link');
  });

  it('writes nothing', async () => {
    const deps = await initialized();
    await withWorker(deps, 'alpha');
    seedUnacceptedSetup(deps, HOME, SETUP_TEXT);
    const before = new Map(deps.files);
    await check(deps);
    expect(deps.files).toEqual(before);
  });

  it('shows in the doctor command as a failure for a role text fault', async () => {
    const deps = await initialized();
    seedUnacceptedSetup(deps, HOME, SETUP_TEXT);
    const output = await doctor(deps);
    expect(levelOf(output.json['checks'] as CheckResult[], 'role-delivery')).toBe('fail');
    expect(output.failed).toBe(true);
  });
});

describe('doctor: the packets of kept edits', () => {
  const layout = layoutOf(HOME);
  const NAME = blockNames.coordinator;
  const PACKET = join(layout.mergePacketsDir, `${NAME}.json`);
  const LABEL = `.factory/merge/packets/${NAME}.json`;
  const OWNER_LINE = 'A note of this owner.';
  const OLD_TEXT = 'Earlier package text.';
  const APPLY = `Write the draft that the packet names, then run "factory packet apply ${NAME}" in a terminal window outside a factory session.`;
  const UPGRADE = 'Run "factory upgrade".';
  /** A guard whose value changes no line of the coordinator block. */
  const QUIET_GUARD = guardIds.folderTrust;

  const textOf = (deps: FakeDeps, path = CLAUDE_MD): string => {
    const text = deps.files.get(path);
    if (text === undefined) throw new Error(`Expected a file at ${path}`);
    return text;
  };
  const blockOf = (deps: FakeDeps) => {
    const blocks = parseBlocks(textOf(deps));
    const block = blocks.ok ? blocks.value.find(({ name }) => name === NAME) : undefined;
    if (block === undefined) throw new Error('Expected the coordinator block');
    return block;
  };
  const writeBody = (deps: FakeDeps, body: string, sha?: string): void => {
    const block = blockOf(deps);
    const text = renderBlock({ ...block, body }, sha);
    if (!text.ok) throw new Error(text.error.message);
    deps.seed(CLAUDE_MD, replaceBlock(textOf(deps), block, text.value));
  };
  const configOf = async (deps: FakeDeps): Promise<FactoryConfig> => {
    const config = await inspectConfig(deps, HOME);
    if (config.kind !== 'valid') throw new Error('Expected a valid config');
    return config.value;
  };
  const changeCore = async (deps: FakeDeps, change: (core: FactoryConfig['core']) => Partial<FactoryConfig['core']>): Promise<void> => {
    const config = await configOf(deps);
    seedConfig(deps, HOME, { ...config, core: { ...config.core, ...change(config.core) } });
  };
  const putRecord = (deps: FakeDeps, off: readonly string[] = []): void =>
    deps.seed(GUARD_STORE, guardStoreText('demo', HOME, off, deps.now()));

  /** Each real run needs its own time, because the time names its backup folder. */
  const clock = { runs: 0 };
  const upgradePackets = async (deps: FakeDeps, dryRun: boolean, overwrite: readonly string[] = []): Promise<readonly Record<string, unknown>[]> => {
    clock.runs += 1;
    const at = new Date(deps.now().getTime() + clock.runs * 1_000);
    const result = await runUpgrade({ ...deps, now: () => at }, { home: HOME, dryRun, overwrite, yes: false });
    if (!result.ok) throw new Error(result.error.message);
    return (result.value.json?.['packets'] ?? []) as readonly Record<string, unknown>[];
  };

  /** A node whose edited coordinator block has a packet that `upgrade` wrote. */
  const packetNode = async (record = false) => {
    const deps = await initialized({ git: { ...GUARD_ON, repos: { [HOME]: {} }, saves: { [layout.stateDir]: { files: {} } } } });
    if (record) putRecord(deps);
    const packageBody = blockOf(deps).body;
    writeBody(deps, `${packageBody}\n${OWNER_LINE}`, sha256Hex(OLD_TEXT));
    const [packet] = await upgradePackets(deps, false);
    expect(packet).toMatchObject({ block: NAME, action: 'write' });
    return { deps, packageBody, id: String(packet?.['id']), newHash: packet?.['newHash'] };
  };
  const findingOf = async (deps: FakeDeps, id: string): Promise<CheckResult> => {
    const finding = ((await doctor(deps)).json['checks'] as CheckResult[]).find((result) => result.id === id);
    if (finding === undefined) throw new Error(`Expected the check ${id}`);
    return finding;
  };

  it('has nothing to report on a node with no packet', async () => {
    expect(await findingOf(await initialized(), checkIds.packets)).toEqual({ id: 'packets', level: 'ok', text: 'no block has a packet' });
  });

  it.each([
    [1, '1 entry'], [2, '2 entries'],
    [mergeLimits.maxPruneEntries, `at least ${mergeLimits.maxPruneEntries} entries`],
    [mergeLimits.maxPruneEntries + 1, `at least ${mergeLimits.maxPruneEntries} entries`],
  ])('reports %s entries in the folder for closed packets without names or text', async (count, label) => {
    const deps = await initialized();
    const entries = Array.from({ length: count }, (_, index) => join(layout.mergeClosingDir, `private-${index}.md`));
    for (const path of entries) deps.seed(path, 'Private draft text.');
    const calls: string[] = [];
    const watched = withFsWatch(deps, (method, path) => { if (path === layout.mergeClosingDir) calls.push(method); });
    expect(await findingOf(watched, checkIds.packets)).toEqual({ id: 'packets', level: 'warn', text:
      `.factory/merge/closing/ has ${label}. Read the files, then move them away.`,
    });
    expect(calls.filter((method) => method.startsWith('list'))).toEqual(['listLimited']);
    expect(entries.every((path) => deps.files.get(path) === 'Private draft text.')).toBe(true);
  });

  it('names the apply command for an open packet in the packet check and in the blocks check', async () => {
    const { deps, id } = await packetNode();
    expect(await findingOf(deps, checkIds.packets)).toEqual({
      id: 'packets', level: 'warn', text: `block ${NAME} has an open packet, ${LABEL}. ${APPLY}`,
      packets: [{ block: NAME, id, state: 'open' }],
    });
    expect(await findingOf(deps, checkIds.blocks)).toMatchObject({ level: 'warn', text: `${NAME} (edited, in ${CLAUDE_MD}). ${APPLY}` });
    expect((await doctor(deps)).failed).toBe(false);
  });

  it('names upgrade in the blocks check when no packet is there', async () => {
    const { deps } = await packetNode();
    deps.files.delete(PACKET);
    expect(await findingOf(deps, checkIds.blocks)).toMatchObject({ level: 'warn', text: `${NAME} (edited, in ${CLAUDE_MD}). ${UPGRADE}` });
    expect(await findingOf(deps, checkIds.packets)).toMatchObject({ level: 'ok' });
  });

  interface Change {
    readonly name: string;
    readonly record?: boolean;
    readonly act?: (deps: FakeDeps, packageBody: string) => void | Promise<void>;
    readonly action: 'open' | 'replace' | 'close';
  }
  const changes: readonly Change[] = [
    { name: 'no change', action: 'open' },
    { name: 'the owner prefix alone', action: 'replace',
      act: (deps) => changeCore(deps, ({ owner }) => ({ owner: { ...owner, prefix: 'Note for {owner}' } })) },
    { name: 'a config value alone', action: 'replace',
      act: (deps) => changeCore(deps, ({ session }) => ({ session: { ...session, idle_compaction: !session.idle_compaction } })) },
    { name: 'a guard record that is added', action: 'replace', act: (deps) => putRecord(deps) },
    { name: 'a guard record that is removed', action: 'replace', record: true, act: (deps) => { deps.files.delete(GUARD_STORE); } },
    { name: 'a guard value', action: 'replace', record: true, act: async (deps) => {
      seedConfig(deps, HOME, withGuardsOff(await configOf(deps), [QUIET_GUARD]));
      putRecord(deps, [QUIET_GUARD]);
    } },
    { name: 'the owner text', action: 'replace', act: (deps) => { deps.seed(CLAUDE_MD, textOf(deps).replace(OWNER_LINE, 'Another note.')); } },
    { name: 'the package text put back with its marker', action: 'close', act: (deps, body) => writeBody(deps, body) },
    { name: 'owner text with the marker of the current package text', action: 'close', act: (deps, body) => writeBody(deps, `${body}\n${OWNER_LINE}`, sha256Hex(body)) },
  ];

  it.each(changes)('gives the same result as upgrade after $name', async ({ record, act, action }) => {
    const { deps, packageBody, newHash } = await packetNode(record);
    await act?.(deps, packageBody);
    const state = action === 'open' ? 'open' : 'stale';

    const packets = await findingOf(deps, checkIds.packets);
    const blocks = await findingOf(deps, checkIds.blocks);

    // The package text of the block stays the same, so only the inputs or the text of the owner can make the packet stale.
    expect(await upgradePackets(deps, true)).toEqual([expect.objectContaining({ block: NAME, action, newHash })]);
    expect(packets).toMatchObject({ level: 'warn', packets: [{ block: NAME, state }] });
    if (state === 'stale') {
      expect(packets.text).toBe(`block ${NAME} has a stale packet, ${LABEL}. Run "factory upgrade" to replace or close it.`);
      expect(blocks.text).not.toContain('packet apply');
    }
    await upgradePackets(deps, false);
    const after = await findingOf(deps, checkIds.packets);
    if (action === 'close') expect(after).toMatchObject({ level: 'ok' });
    else expect(after).toMatchObject({ packets: [{ block: NAME, state: 'open' }] });
  });

  it('gives a remedy that closes the packet of a block that the owner removed', async () => {
    const { deps } = await packetNode();
    deps.seed(CLAUDE_MD, replaceBlock(textOf(deps), blockOf(deps), ''));
    expect(await findingOf(deps, checkIds.packets)).toMatchObject({
      level: 'warn', packets: [{ block: NAME, state: 'stale' }],
      text: `block ${NAME} has a stale packet, ${LABEL}. Run "factory upgrade --overwrite ${NAME}" to add the block again and close the packet, or move this file away.`,
    });
    expect(await upgradePackets(deps, true)).toEqual([]);
    expect(await upgradePackets(deps, false, [NAME])).toEqual([expect.objectContaining({ block: NAME, action: 'close' })]);
    expect(await findingOf(deps, checkIds.packets)).toMatchObject({ level: 'ok' });
  });

  it('names the file to move away for a packet whose block the layer does not have', async () => {
    const { deps } = await packetNode();
    await changeCore(deps, ({ node }) => ({ node: { ...node, layer: 2 } }));
    await upgradePackets(deps, false);
    const finding = await findingOf(deps, checkIds.packets);
    expect(finding.packets).toEqual([
      expect.objectContaining({ block: NAME, state: 'stale' }), expect.objectContaining({ block: blockNames.manager, state: 'open' }),
    ]);
    expect(finding.text).toContain(`block ${NAME} has a stale packet, ${LABEL}. This layer has no such block. Move this file away.`);
    deps.files.delete(PACKET);
    expect((await findingOf(deps, checkIds.packets)).packets).toEqual([expect.objectContaining({ block: blockNames.manager, state: 'open' })]);
  });

  describe('when the current inputs cannot be proved', () => {
    const recordPrefix = (deps: FakeDeps, text: string): void => {
      const store = JSON.parse(guardStoreText('demo', HOME, [], deps.now())) as { records: Record<string, unknown>[] };
      const prefix = { hash: sha256Hex(text), at: deps.now().toISOString() };
      deps.seed(GUARD_STORE, JSON.stringify({ ...store, records: store.records.map((entry) => ({ ...entry, prefix })) }));
    };
    const withLinkAt = (deps: FakeDeps, link: string): FakeDeps => ({ ...deps, fs: { ...deps.fs,
      lstat: async (path) => path === link ? ok('link') : deps.fs.lstat(path) } });
    it.each<{ readonly name: string; readonly record?: boolean; readonly act: (deps: FakeDeps) => FakeDeps | void }>([
      { name: 'the config is not valid, so there is no guard state', act: (deps) => { deps.files.set(`${HOME}/factory.yaml`, 'schema: 2\n'); } },
      { name: 'the guard store cannot be read', act: (deps) => { deps.seed(GUARD_STORE, 'not json'); } },
      { name: 'the prefix record names another prefix', record: true, act: (deps) => recordPrefix(deps, 'Another prefix') },
      { name: 'a marker line is broken', act: (deps) => { deps.seed(CLAUDE_MD, textOf(deps).replace(`<!-- factory:end ${NAME} -->`, '')); } },
      { name: 'the backup folder is a link', act: (deps) => withLinkAt(deps, layout.backupsDir) },
    ])('calls the packet unknown and never open where upgrade stops: $name', async ({ record, act }) => {
      const { deps: before, id } = await packetNode(record);
      expect((await findingOf(before, checkIds.packets)).packets).toEqual([{ block: NAME, id, state: 'open' }]);
      const deps = act(before) ?? before;
      await expect(upgradePackets(deps, true)).rejects.toThrow();
      const finding = await findingOf(deps, checkIds.packets);
      expect(finding).toMatchObject({ level: 'warn', packets: [{ block: NAME, id, state: 'unknown' }] });
      expect(finding.text).toContain(
        `block ${NAME} has a packet in an unknown state, ${LABEL}. Repair the problems that doctor names, then run "factory upgrade".`,
      );
      expect((await findingOf(deps, checkIds.blocks)).text).not.toContain('packet apply');
    });

    it('calls the packet unknown, and names the folder, when only the folder of the package texts fails its check', async () => {
      const { deps, id } = await packetNode();
      deps.modes.set(layout.mergeBasesDir, 0o702);
      const finding = await findingOf(deps, checkIds.packets);
      expect(finding).toMatchObject({ level: 'warn', packets: [{ block: NAME, id, state: 'unknown' }] });
      expect(finding.text).toContain(`cannot use ${layout.mergeBasesDir}: it belongs to another user or other users can write it.`);
      expect((await findingOf(deps, checkIds.blocks)).text).not.toContain('packet apply');
    });

    it('names the folder for closed packets when it fails its check, with a packet and with none, because upgrade stops there', async () => {
      const fault = `cannot use ${layout.mergeClosingDir}: it belongs to another user or other users can write it. ` +
        'Use a folder that you own and that only you can write, then run "factory upgrade" again.';
      const { deps, id } = await packetNode();
      deps.dirs.add(layout.mergeClosingDir);
      deps.modes.set(layout.mergeClosingDir, 0o702);
      const finding = await findingOf(deps, checkIds.packets);
      expect(finding).toMatchObject({ level: 'warn', packets: [{ block: NAME, id, state: 'unknown' }] });
      expect(finding.text).toContain(fault);
      expect((await findingOf(deps, checkIds.blocks)).text).not.toContain('packet apply');

      deps.files.delete(PACKET);
      expect(await findingOf(deps, checkIds.packets)).toEqual({ id: 'packets', level: 'warn', text: fault });
      const before = textOf(deps);
      await expect(upgradePackets(deps, false)).rejects.toThrow(`cannot use ${layout.mergeClosingDir}`);
      expect(textOf(deps)).toBe(before);
      expect(deps.files.has(PACKET)).toBe(false);
    });

    it('calls the packet stale only after the owner confirms a changed prefix, as upgrade does', async () => {
      const { deps: node } = await packetNode(true);
      recordPrefix(node, (await configOf(node)).core.owner.prefix);
      const [opened] = await upgradePackets(node, true);
      expect(opened).toMatchObject({ action: 'open' });
      const prefix = 'Note for {owner}';
      await changeCore(node, ({ owner }) => ({ owner: { ...owner, prefix } }));
      await expect(upgradePackets(node, true)).rejects.toThrow('prefix differs from its record');
      expect(await findingOf(node, checkIds.packets)).toMatchObject({ packets: [{ block: NAME, state: 'unknown' }] });
      recordPrefix(node, prefix);
      expect(await findingOf(node, checkIds.packets)).toMatchObject({ packets: [{ block: NAME, state: 'stale' }] });
      expect(await upgradePackets(node, true)).toEqual([expect.objectContaining({ action: 'replace' })]);
    });

    it('names the folder that fails its check, with its remedy', async () => {
      const { deps } = await packetNode();
      deps.modes.set(layout.mergeDir, 0o702);
      const finding = await findingOf(deps, checkIds.packets);
      expect(finding).toMatchObject({ level: 'warn', packets: expect.arrayContaining([{ block: NAME, id: null, state: 'unknown' }]) });
      expect(finding.text).toBe(`cannot use ${layout.mergeDir}: it belongs to another user or other users can write it. ` +
        'Use a folder that you own and that only you can write, then run "factory upgrade" again.');
      expect((await findingOf(deps, checkIds.blocks)).text).toContain(UPGRADE);
    });

    it('reads no packet through a link of the state folder', async () => {
      const { deps } = await packetNode();
      const seen: string[] = [];
      const watched = withFsWatch(withLinkAt(deps, layout.stateDir), (_method, path) => { seen.push(path); });
      expect(await findingOf(watched, checkIds.packets)).toMatchObject({ level: 'warn', text: expect.stringContaining('.factory is a link') });
      expect(seen.filter((path) => path.startsWith(layout.mergeDir))).toEqual([]);
    });
  });

  it.each<readonly [string, string, (deps: FakeDeps) => void]>([
    ['is not JSON', 'the merge packet is not valid JSON', (deps) => { deps.seed(PACKET, 'not json'); }],
    ['holds an unknown key', 'the merge packet is not valid',
      (deps) => { deps.seed(PACKET, JSON.stringify({ ...JSON.parse(textOf(deps, PACKET)), extra: true })); }],
    ['holds a changed body', 'the merge packet is not valid',
      (deps) => { deps.seed(PACKET, JSON.stringify({ ...JSON.parse(textOf(deps, PACKET)), owner: 'Other text.' })); }],
    ['can be read by others', 'the merge packet must be a private plain file', (deps) => { deps.modes.set(PACKET, 0o644); }],
  ])('names a packet file that %s, and still runs every other check', async (_name, reason, act) => {
    const { deps } = await packetNode();
    const ids = ((await doctor(deps)).json['checks'] as CheckResult[]).map(({ id }) => id);
    act(deps);
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    expect(checks.map(({ id }) => id)).toEqual(ids);
    expect(output.failed).toBe(false);
    expect(checks.find(({ id }) => id === checkIds.packets)).toEqual({
      id: 'packets', level: 'warn', packets: [{ block: NAME, id: null, state: 'unknown' }],
      text: `cannot use ${LABEL}: ${reason}. Move this item away, then run "factory upgrade" again.`,
    });
    expect(checks.find(({ id }) => id === checkIds.blocks)?.text).toContain(UPGRADE);
    const files = new Map(deps.files);
    await expect(upgradePackets(deps, false)).rejects.toThrow(reason);
    expect(deps.files).toEqual(files);
    deps.files.delete(PACKET);
    await upgradePackets(deps, false);
    expect(await findingOf(deps, checkIds.packets)).toMatchObject({ packets: [{ block: NAME, state: 'open' }] });
  });

  it('writes nothing, and shows no text of the owner, no input hash and no draft name', async () => {
    const { deps, id } = await packetNode();
    const { binding } = JSON.parse(textOf(deps, PACKET)) as { binding: Record<string, string> };
    const before = new Map(deps.files);
    deps.atomicWrites.length = 0;
    const output = await doctor(deps);
    expect(deps.files).toEqual(before);
    expect(deps.atomicWrites).toEqual([]);
    const text = JSON.stringify(output);
    const { prefix, display } = (await configOf(deps)).core.owner;
    for (const hidden of [display, OWNER_LINE, OLD_TEXT, prefix, 'inputHash', binding['inputHash'], binding['ownerHash'], `${NAME}-${id}.md`]) {
      expect(text).not.toContain(hidden);
    }
  });

  it('reads only the packets of the blocks that can have one', async () => {
    const { deps } = await packetNode();
    const others = [blockNames.safety, blockNames.setup, 'other'].map((name) => join(layout.mergePacketsDir, `${name}.json`));
    for (const path of others) deps.seed(path, 'not json');
    const seen = new Set<string>();
    const finding = await findingOf(withFsWatch(deps, (_method, path) => { seen.add(path); }), checkIds.packets);
    expect(finding.packets).toEqual([expect.objectContaining({ block: NAME, state: 'open' })]);
    expect(others.filter((path) => seen.has(path))).toEqual([]);
  });
});
