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
  checkNodeId,
  checkNodeBlocks,
  checkProjects,
  checkProxies,
  checkRoleDelivery,
  checkRoles,
  checkState,
  checkStateRepo,
  checkTools,
  checkTracker,
  type CheckResult,
} from '../../src/commands/doctor.js';
import { renderConfig } from '../../src/config/render.js';
import { ownSettingsEntries } from '../../src/core/claude-settings.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { blockNames, boardWarnPercent, checkIds, childReasons, files, ignoredKeys, maxFileBytes, roleText } from '../../src/names.js';
import { countReadsOf } from '../helpers/read-count.js';
import { layoutOf } from '../../src/state/layout.js';
import { inspectState } from '../../src/state/load.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { requireOwnHooks } from '../../src/workers/session-checks.js';
import { layer1Blocks, layer2Blocks } from '../helpers/blocks.js';
import { createFakeDeps, exited, registerRoot, type FakeDeps, type FetchHandler } from '../helpers/fake-deps.js';
import { gitHandler, type GitFixture } from '../helpers/git-fake.js';
import { FAULTY_SETUP_MESSAGE, OWN_SETTINGS_TEXT, seedFaultySetup, seedOwnHooks, seedSetupText, settingsFileOf } from '../helpers/role-delivery.js';
import { checkChildren, inspectConfig, runDoctor, runInit, runUpgrade } from '../helpers/package-registry.js';
import { tmuxHandler, type TmuxFixture } from '../helpers/tmux-fake.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';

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
    recipe: undefined,
    layer: undefined,
  });
  expect(result.ok).toBe(true);
  return deps;
};

const levelOf = (results: readonly CheckResult[], id: string): string | undefined =>
  results.find((result) => result.id === id)?.level;

/** Write both config files of the root and register it as the own root of the user, with the node id of the config. */
const writeConfig = (deps: FakeDeps, config: FactoryConfig): void => {
  seedConfig(deps, HOME, config);
  registerRoot(deps, HOME, config.core.node.id);
};

const doctor = async (deps: FakeDeps) => {
  const result = await runDoctor(deps, { home: HOME });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

describe('doctor: the settings of a session folder', () => {
  it('gives no check for a permission rule or for a setting of the user', async () => {
    const deps = await initialized();
    deps.seed(`${HOME}/coordinator/.claude/settings.local.json`, JSON.stringify({
      ...ownSettingsEntries,
      permissions: { defaultMode: 'plan', allow: ['Bash'] },
      env: { FACTORY_ANYTHING: '1' },
    }));
    const output = await doctor(deps);
    const ids = (output.json['checks'] as CheckResult[]).map((entry) => entry.id);
    expect(ids).not.toContain('own-rules');
    expect(ids).not.toContain('permission-mode');
    expect(output.failed).toBe(false);
  });
});

describe('doctor: the keys and the store of an earlier version', () => {
  const STORE = `/state/factory/${files.guardRecords}`;
  const checksOf = async (deps: FakeDeps): Promise<readonly CheckResult[]> => (await doctor(deps)).json['checks'] as CheckResult[];
  const withOldKeys = (value: unknown): FactoryConfig => ({
    ...sampleConfig(),
    ignored: { shared: [{ path: [ignoredKeys.sharedGuards], value }], local: [{ path: [ignoredKeys.guards], value }] },
  });

  it.each([['known ids', { 'install-rules': 'off' }], ['content that no version wrote', { 'no-such-guard': 7 }], ['null', null]])(
    'gives one warning for both keys and no failure, with %s', async (_name, value) => {
      const deps = await initialized();
      writeConfig(deps, sampleConfig());
      const plain = await checksOf(deps);
      writeConfig(deps, withOldKeys(value));
      const found = await checksOf(deps);
      expect(found.filter((entry) => entry.id === checkIds.ignoredKeys)).toEqual([{ id: 'ignored-keys', level: 'warn',
        text: 'The keys guards in factory.local.yaml and shared_guards in factory.yaml have no effect now. You can delete them.' }]);
      expect(found.filter((entry) => entry.id !== checkIds.ignoredKeys)).toEqual(plain);
    },
  );

  it('gives no line about the keys when no file holds one', async () => {
    expect((await checksOf(await initialized())).filter((entry) => entry.id === checkIds.ignoredKeys)).toEqual([]);
  });

  it.each([
    ['a record with another prefix', JSON.stringify({ schema: 1, records: [{ node: 'demo', root: HOME, values: {}, prefix: { hash: 'a'.repeat(64), at: '2030-01-02T03:04:05.678Z' } }] })],
    ['a file that is not JSON', 'invalid'],
  ])('gives the same checks as without the store, and does not read it, with %s', async (_name, store) => {
    const deps = await initialized();
    const plain = await checksOf(deps);
    deps.seed(STORE, store);
    const counted = countReadsOf(deps, STORE);
    const result = await runDoctor(counted.deps, { home: HOME });
    expect(result.ok && result.value.json['checks']).toEqual(plain);
    expect(counted.count()).toBe(0);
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

  it('fails, and names the key, for a local key in the shared file', async () => {
    const deps = await initialized();
    const path = `${HOME}/factory.yaml`;
    deps.files.set(path, `${deps.files.get(path) ?? ''}proxies: []\n`);
    const result = checkConfig(await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toContain('proxies: unknown key');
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
      text: '6 managed blocks are intact',
    });
  });

  it('reports ok for owner text when the marker hash matches', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, (deps.files.get(CLAUDE_MD) ?? '').replace('A stage shows where the work is.', 'Do as you like.'));

    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));

    expect(result).toMatchObject({ id: 'blocks', level: 'ok', text: '6 managed blocks need no update' });
  });

  it('warns about an edited role with a different marker hash and names upgrade', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, (deps.files.get(CLAUDE_MD) ?? '').replace('A stage shows where the work is.', 'Do as you like.'));
    const next = layer1Blocks.map((block) => block.name === 'coordinator' ? { ...block, body: `${block.body}\nNew package text.\n` } : block);

    const result = checkBlocks(await inspectBlocks(deps, HOME, next));

    expect(result).toMatchObject({
      id: 'blocks', level: 'warn', text: expect.stringContaining(`coordinator (edited, in ${CLAUDE_MD}). Run "factory upgrade".`),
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

    /** Cut the context block out of the coordinator file. */
    const cutContext = (deps: FakeDeps): void => {
      const text = deps.files.get(CLAUDE_MD) ?? '';
      const parsed = parseBlocks(text);
      const block = parsed.ok ? parsed.value.find((candidate) => candidate.name === 'context') : undefined;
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
      cutContext(deps);
      const result = checkBlocks(
        await inspectBlocks(deps, HOME, layer1Blocks),
        new Set(allNames.filter((name) => name !== 'context')),
      );
      expect(result.level).toBe('warn');
      expect(result.text).toContain('context (missing');
      expect(result.text).toContain('Run "factory upgrade".');
      expect(result.text).not.toContain('--overwrite context');
    });

    it('names the overwrite command when the state never recorded the block and its file is not there', async () => {
      const deps = await initialized();
      deps.files.delete(CLAUDE_MD);
      const result = checkBlocks(
        await inspectBlocks(deps, HOME, layer1Blocks),
        new Set(allNames.filter((name) => name !== 'context')),
      );
      expect(result.text).toContain('context (missing');
      expect(result.text).toContain('Run "factory upgrade --overwrite context" to add it.');
    });

    it('keeps the overwrite command when the state records the block', async () => {
      const deps = await initialized();
      cutContext(deps);
      const result = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks), new Set(allNames));
      expect(result.text).toContain('context (missing');
      expect(result.text).toContain('Run "factory upgrade --overwrite context" to add it.');
    });

    it('counts every block as recorded when no record is known', async () => {
      const deps = await initialized();
      cutContext(deps);
      const result = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks), null);
      expect(result.text).toContain('Run "factory upgrade --overwrite context" to add it.');
    });

    it('reads the record from the state file of the node', async () => {
      const deps = await initialized();
      cutContext(deps);
      const recorded = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
      expect(recorded.text).toContain('Run "factory upgrade --overwrite context" to add it.');
      forget(deps, 'context');
      const forgotten = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
      expect(forgotten.level).toBe('warn');
      expect(forgotten.text).toContain('context (missing');
      expect(forgotten.text).toContain('Run "factory upgrade".');
      expect(forgotten.text).not.toContain('--overwrite context');
    });
  });

  it('fails when the markers of the file are broken, because start stops there', async () => {
    const deps = await initialized();
    deps.files.set(CLAUDE_MD, '<!-- factory:begin x v1 sha256=zz -->\n');
    const broken = checkBlocks(await inspectBlocks(deps, HOME, layer1Blocks));
    expect(broken.level).toBe('fail');
    expect(broken.text).toContain('coordinator (malformed');
    expect(broken.text).toContain('context (malformed');
  });

  it('warns about a newer edited role block even when the marker hash matches', async () => {
    const deps = await initialized();
    const claude = (deps.files.get(CLAUDE_MD) ?? '')
      .replace(/(factory:begin coordinator v)(\d+)/, (_, marker: string, version: string) => `${marker}${Number(version) + 1}`)
      .replace('A stage shows where the work is.', 'Do as you like.');
    deps.files.set(CLAUDE_MD, claude);

    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));

    expect(result.level).toBe('warn');
    expect(result.text).toContain('coordinator (edited');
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
    expect(await nodeBlocks(deps)).toMatchObject({ id: 'blocks', level: 'ok', text: '6 managed blocks are intact' });
  });

  describe.each([
    { name: 'setup', path: `${HOME}/coordinator/CLAUDE.md`, shown: 'coordinator/CLAUDE.md', source: 'setup/coordinator.md' },
    { name: 'setup-worker', path: `${HOME}/.factory/roles/worker.md`, shown: '.factory/roles/worker.md', source: 'setup/roles/worker.md' },
  ])('a setup file $source with no text', ({ name, path, shown, source }) => {
    it('gives a warning that names the block and the start that removes it', async () => {
      const deps = await initialized();
      deps.files.set(`${HOME}/${source}`, '\n');
      expect(await nodeBlocks(deps)).toMatchObject({
        level: 'warn', text: `${name} (in ${shown}, but ${source} has no text). Run "factory start" to remove it.`,
      });
    });

    it('gives a warning with the step by hand for an edited block', async () => {
      const deps = await initialized();
      deps.files.delete(`${HOME}/${source}`);
      deps.files.set(path, (deps.files.get(path) ?? '').replace(`<!-- factory:end ${name} -->`, `Mine.\n<!-- factory:end ${name} -->`));
      expect(await nodeBlocks(deps)).toMatchObject({
        level: 'warn',
        text: `${name} (in ${shown}, but ${source} has no text, and it was edited). Delete the block ${name} from ${shown}, or put your text in ${source}.`,
      });
    });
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
    expect(await nodeBlocks(deps)).toMatchObject({ level: 'ok', text: '6 managed blocks are intact' });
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
});

describe('doctor: root checks', () => {
  const ROOT_CHECKS = ['root-repo', 'root-files'];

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

  it('has the root checks, all ok, on a fresh node with no settings folder', async () => {
    const deps = await initialized();
    const results = await checksOf(deps);
    for (const id of ROOT_CHECKS) expect(levelOf(results, id)).toBe('ok');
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

  it('has no finding in the root checks for tracked files of the root, or for a changed setup text', async () => {
    const tracking = await initialized({ git: { tracked: { [HOME]: ['scripts/run.sh', 'factory.yaml'] } } });
    tracking.seed(`${HOME}/scripts/run.sh`, 'echo hi\n');
    const changed = await initialized();
    changed.seed(`${HOME}/setup/coordinator.md`, 'A changed rule.\n');
    for (const deps of [tracking, changed]) expect(levelOf(await checksOf(deps), 'root-repo')).toBe('ok');
  });

  it('sends the proxy health request also when a root check fails', async () => {
    const deps = await initialized({ git: { tracked: { [HOME]: ['factory.local.yaml'] } } });
    useProxy(deps);
    const results = await checksOf(deps);
    expect(levelOf(results, 'root-repo')).toBe('fail');
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health']);
    expect(levelOf(results, 'proxy:local')).toBe('fail');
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
    const results = await checkProxies(deps, HOME, await inspectConfig(deps, HOME));
    expect(results).toEqual([{ id: 'proxy', level: 'ok', text: 'no proxy is in use' }]);
  });

  it('is ok when the proxy answers below 500, and sends one request to the health URL', async () => {
    const deps = makeDeps({ fetch: () => ok({ status: 404 }) });
    const results = await checkProxies(deps, HOME, await stateOf(deps, withProxies('stop')));
    expect(results).toEqual([{ id: 'proxy:local', level: 'ok', text: 'local (127.0.0.1:8787) answers' }]);
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health']);
  });

  it('sends no request and warns when git tracks the local file, because no session uses the proxy', async () => {
    const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
    const state = await stateOf(deps, withProxies('stop'));
    deps.seedDir(`${HOME}/.git`);
    const results = await checkProxies({ ...deps, run: async () => exited(0, 'factory.local.yaml\0') }, HOME, state);
    expect(results).toEqual([{ id: 'proxy', level: 'warn', text: 'sessions start without a proxy. A proxy counts only when git does not track factory.local.yaml' }]);
    expect(deps.fetched).toEqual([]);
  });

  it('fails when the proxy is down and on_fail is stop', async () => {
    const deps = makeDeps();
    const [result] = await checkProxies(deps, HOME, await stateOf(deps, withProxies('stop')));
    expect(result?.level).toBe('fail');
    expect(result?.text).toContain('local (127.0.0.1:8787) does not answer');
  });

  it('warns when the proxy is down and on_fail is direct', async () => {
    const deps = makeDeps({ fetch: () => ok({ status: 500 }) });
    const [result] = await checkProxies(deps, HOME, await stateOf(deps, withProxies('direct')));
    expect(result?.level).toBe('warn');
    expect(result?.text).toContain('local (127.0.0.1:8787) does not answer, so sessions start without it.');
  });

  it.each(['stop', 'direct'] as const)('names what a launch does with a proxy that is down while on_fail is %s', async (onFail) => {
    const deps = await initialized({ git: { committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    const proxied = withProxies(onFail);
    writeConfig(deps, { ...proxied, recipe: { ...proxied.recipe, projects: [] } });
    const found = ((await doctor(deps)).json['checks'] as CheckResult[]).find((entry) => entry.id === 'proxy:local');
    expect(deps.fetched).toEqual(['http://127.0.0.1:8787/v1/health']);
    if (onFail === 'direct') {
      expect(found).toMatchObject({ level: 'warn', text: expect.stringContaining('does not answer, so sessions start without it.') });
    } else {
      expect(found).toMatchObject({ level: 'fail', text: expect.stringContaining('Start the proxy') });
    }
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
    const results = await checkProxies(deps, HOME, await stateOf(deps, config));
    expect(results.map((result) => result.id)).toEqual(['proxy:spare']);
  });

  it('says only that a proxy on another machine answers', async () => {
    const config = withProxies('stop');
    const remote = {
      ...config,
      core: { ...config.core, proxies: config.core.proxies.map((proxy) => (proxy.id === 'local' ? { ...proxy, base_url: 'https://proxy.example.com/v1' } : proxy)) },
    };
    const deps = makeDeps({ fetch: () => ok({ status: 200 }) });
    expect(await checkProxies(deps, HOME, await stateOf(deps, remote))).toEqual([
      { id: 'proxy:local', level: 'ok', text: 'local (proxy.example.com:443) answers' },
    ]);
  });

  it('warns that it did not check when the config is not valid', async () => {
    const deps = makeDeps();
    deps.seed(`${HOME}/factory.yaml`, 'schema: 1\n');
    const results = await checkProxies(deps, HOME, await inspectConfig(deps, HOME));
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

    it('sends the request with no entry in the factory list', async () => {
      const deps = await nodeWithProxy(HOME);
      deps.files.delete(INDEX_FILE);
      await run(deps, undefined);
      expect(deps.fetched).toEqual([PROXY_URL]);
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
      ])('sends the request for a home inside a git work tree that comes from %s', async (_name, cwd, home) => {
        const deps = await inWorkTree(cwd);
        const output = await run(deps, home);
        expect(deps.fetched).toEqual([PROXY_URL]);
        const checks = output.json['checks'] as CheckResult[];
        expect(levelOf(checks, 'proxy:local')).toBe('ok');
        expect(output.failed).toBe(false);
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
    expect(result.text).toContain('CLAUDE.md holds the context block');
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

  it('is ok in the command when the index does not list the home', async () => {
    const deps = await initialized({ env });
    deps.files.delete(INDEX);
    expect((await runDoctor(deps, { home: HOME })).ok).toBe(true);
  });

  it('names a state file from a newer version', async () => {
    const deps = await initialized({ env });
    deps.seed(`${HOME}/.factory/node.json`, '{"schema_version": 99}');
    const result = await runDoctor(deps, { home: HOME });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.failed).toBe(true);
    expect(result.value.json['checks']).toContainEqual({ id: 'state', level: 'fail', text: expect.stringContaining('Upgrade factory.') });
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

describe('doctor: the children', () => {
  const layer2With = (children: FactoryConfig['core']['children']): FactoryConfig => {
    const config = sampleConfig();
    return { ...config, core: { ...config.core, node: { id: 'mgr', layer: 2 }, children } };
  };

  const childAt = (deps: FakeDeps, path: string, id: string, layer: number): void => {
    const config = sampleConfig();
    seedConfig(deps, path, { ...config, core: { ...config.core, node: { id, layer } } });
  };

  const probe = async (deps: FakeDeps) => checkChildren(deps, await inspectConfig(deps, HOME));

  it('is ok for a node without children', async () => {
    const deps = await initialized();
    expect(await probe(deps)).toEqual({ id: 'children', level: 'ok', text: 'no child is configured' });
  });

  it('is ok when each child answers, on any layer', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }, { id: 'api', address: 'file:///w/api-factory' }]));
    childAt(deps, '/w/web-factory', 'web', 1);
    childAt(deps, '/w/api-factory', 'api', 3);
    expect(await probe(deps)).toEqual({ id: 'children', level: 'ok', text: '2 children answer' });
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

  it('warns that it cannot check when the config is not valid', async () => {
    const deps = makeDeps();
    deps.seed(`${HOME}/factory.yaml`, 'x: 1\n');
    expect((await probe(deps)).level).toBe('warn');
  });

  it('is ok for a child with the id of a worker', async () => {
    const deps = makeDeps();
    writeConfig(deps, layer2With([{ id: 'web', address: 'file:///w/web-factory' }]));
    childAt(deps, '/w/web-factory', 'web', 1);
    const written = await writeWorkerRecord(deps, HOME, { id: 'web', project: 'web', workCopy: `${HOME}/work-copies/web/web`, branch: 'worker/web' });
    expect(written.ok).toBe(true);
    expect((await probe(deps)).level).toBe('ok');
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

  it('is ok for a URL with a token, and prints no part of the token', async () => {
    const deps = makeDeps();
    writeConfig(deps, sampleConfig());
    const path = `${HOME}/factory.yaml`;
    const text = deps.files.get(path) ?? '';
    expect(text).toContain('https://github.com/acme/web.git');
    deps.files.set(path, text.replace('https://github.com/', `https://${FAKE_GITHUB_TOKEN}@github.com/`));
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    expect(levelOf(checks, 'config')).toBe('ok');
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
    ['a proxies entry', (shared: string) => `${shared}${PROXY_ENTRY}`, 'proxies: unknown key'],
    [
      'the proxy of the session',
      (shared: string) => shared.replace('  model: default\n', `  model: default\n  proxy: pulled\n`),
      'session.proxy: unknown key',
    ],
  ])('fails the config check for %s, names the key, sends no request and prints no address', async (_name, change, key) => {
    const deps = await pulledRoot(change);
    const output = await doctor(deps);
    const checks = output.json['checks'] as CheckResult[];
    const config = checks.find((check) => check.id === 'config');
    expect(config?.level).toBe('fail');
    expect(config?.text).toContain(key);
    expect(output.failed).toBe(true);
    expect(deps.fetched).toEqual([]);
    expect(checks.find((check) => check.id === 'proxy')).toMatchObject({
      level: 'warn',
      text: 'not checked: factory.yaml is not valid',
    });
    expect(checks.some((check) => check.id.startsWith('proxy:'))).toBe(false);
    const everything = JSON.stringify(output) + output.lines.map((line) => line.text).join('\n');
    expect(everything).not.toContain(ADDRESS);
    expect(everything).not.toContain('pulled');
  });
});

describe('doctor: the command', () => {
  it('passes on a fresh node: no failure, so it is not failed', async () => {
    const deps = await initialized({ git: { repos: { [HOME]: {} }, committed: [`${HOME}/.factory`] } });
    deps.seedDir(`${HOME}/.factory/.git`);
    const output = await doctor(deps);
    expect(output.failed).toBe(false);
    expect(output.json).toMatchObject({ schema: 'factory.doctor/v1', ok: true, home: HOME });
    const ids = (output.json['checks'] as CheckResult[]).map((result) => result.id);
    expect(ids).toEqual([
      'config',
      'config-version',
      'state',
      'index',
      'node-id',
      'blocks',
      'role-delivery',
      'roles',
      'tracker',
      'children',
      'root-repo',
      'root-files',
      'proxy',
      'tools',
      'agent-version',
      'state-repo',
      'board-size',
      'projects',
    ]);
    expect(output.lines.at(-1)?.text).toBe('18 ok, 0 warnings, 0 failures');
  });

  it('is failed when one check fails, and not failed for warnings only', async () => {
    const warned = await initialized({ tools: ['git'] });
    warned.seedDir(`${HOME}/.factory/.git`);
    const warnedOutput = await doctor(warned);
    expect(levelOf(warnedOutput.json['checks'] as CheckResult[], 'tools')).toBe('warn');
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
    expect(output.lines.filter((line) => line.level !== 'text')).toHaveLength(18);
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

  it('reports a failing run of git as a warning of the state repo, not as a crash', async () => {
    const deps = await initialized();
    deps.seedDir(`${HOME}/.factory/.git`);
    const broken = { ...deps, run: async () => failure('cannot run git: EACCES') };
    const result = await runDoctor(broken, { home: HOME });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const checks = result.value.json['checks'] as CheckResult[];
    expect(levelOf(checks, 'state-repo')).toBe('warn');
  });
});

describe('doctor: the local file', () => {
  const LOCAL = `${HOME}/factory.local.yaml`;

  it('exits 2 when the shared file is there and the local file is not, and names init', async () => {
    const deps = await initialized();
    deps.files.delete(LOCAL);
    const run = await doctor(deps);
    expect(run.exitCode).toBe(2);
    expect(run.failed).toBe(true);
    const checks = run.json['checks'] as CheckResult[];
    expect(checks.find((result) => result.id === 'config')?.text).toContain('factory init');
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

  it('fails with no own exit code for a local file that is a folder', async () => {
    const deps = await initialized();
    deps.files.delete(LOCAL);
    deps.seedDir(LOCAL);
    const run = await doctor(deps);
    expect(run.failed).toBe(true);
    expect(JSON.stringify(run.lines)).toContain('factory.local.yaml is not a file. Move factory.local.yaml away, then run \\"factory init\\" to write a new one.');
    expect(run.exitCode).toBeUndefined();
  });

  it('never prints a value of a local file that is not valid', async () => {
    const deps = await initialized();
    deps.files.set(LOCAL, `${deps.files.get(LOCAL) ?? ''}extra: ${FAKE_GITHUB_TOKEN}\n`);
    const run = await doctor(deps);
    expect(JSON.stringify(run)).not.toContain(FAKE_GITHUB_TOKEN);
  });
});

describe('doctor: the setup text and the rendered blocks', () => {
  const SETUP = `${HOME}/setup/coordinator.md`;
  const SETUP_WORKER = `${HOME}/setup/roles/worker.md`;

  it.each([
    ['a line that starts a block', 'holds a line that starts a managed block', '<!-- factory:begin coordinator v1 sha256=abc -->\n'],
    ['a text over the byte bound', 'is larger than 65536 bytes', 'x'.repeat(65_537)],
  ])('fails the blocks check for a setup file with %s, and names the file', async (_name, words, text) => {
    const deps = await initialized();
    deps.files.set(SETUP, text);
    const result = await checkNodeBlocks(deps, HOME, await inspectConfig(deps, HOME));
    expect(result.level).toBe('fail');
    expect(result.text).toBe(`setup/coordinator.md ${words}. Correct setup/coordinator.md, then run "factory doctor" again.`);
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

  /** A worker with a valid record. Its work copy holds no file yet. */
  const withWorker = async (deps: FakeDeps, id: string, project = 'web'): Promise<string> => {
    const workCopy = copyOf(id, project);
    const written = await writeWorkerRecord(deps, HOME, { id, project, workCopy, branch: `worker/${id}` });
    expect(written.ok).toBe(true);
    return workCopy;
  };

  /** The hook settings file of a work copy, with these hooks. */
  const startAgain = (id: string): string =>
    `The next start of the worker adds them. Stop the worker if it runs, then run "factory worker resume ${id}".`;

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

  it('counts the hooks of a folder worker beside a copy worker', async () => {
    const deps = await initialized({ env: { HOME: '/owner' } });
    seedOwnHooks(deps, await withWorker(deps, 'alpha'));
    expect((await writeWorkerRecord(deps, HOME, { id: 'beta', folder: '/owner/work' })).ok).toBe(true);
    seedOwnHooks(deps, '/owner/work');
    expect(await check(deps)).toMatchObject({ level: 'ok', text: expect.stringContaining('every hook event in 2 of 2 worker folders') });
  });

  it('names the folder, not a work copy, when the hook settings of a folder worker are not fit', async () => {
    const deps = await initialized({ env: { HOME: '/owner' } });
    const folder = '/owner/work';
    deps.seedDir('/owner/.claude');
    deps.seedDir(folder);
    expect((await writeWorkerRecord(deps, HOME, { id: 'beta', folder })).ok).toBe(true);
    const roleOf = async () => (await checkRoleDelivery(deps, HOME, await inspectConfig(deps, HOME))).text;
    expect(await roleOf()).toContain('beta: the hook settings of the folder lack the hook of these events:');
    expect((await deps.fs.remove(folder)).ok).toBe(true);
    expect(await roleOf()).toContain('beta: the hook settings of the folder are not checked (the folder /owner/work of the worker beta is not a folder).');
  });

  it('is ok for a node with no worker, and names the cap', async () => {
    const deps = await initialized();
    const result = await check(deps);
    expect(result).toMatchObject({ id: 'role-delivery', level: 'ok' });
    expect(result.text).toMatch(/^every hook event in 0 of 0 work copies; role text \d+ of 9000 characters/);
  });

  it('is ok when every work copy holds the hook, and counts the copies', async () => {
    const deps = await initialized();
    seedOwnHooks(deps, await withWorker(deps, 'alpha'));
    seedOwnHooks(deps, await withWorker(deps, 'beta', 'api'));
    const result = await check(deps);
    expect(result.level).toBe('ok');
    expect(result.text).toContain('every hook event in 2 of 2 work copies');
  });

  it('gives the size of the role text in the line', async () => {
    const deps = await initialized();
    const sizeOf = (text: string): number => Number(/role text (\d+) of/.exec(text)?.[1]);
    seedSetupText(deps, HOME, `${'x'.repeat(100)}\n`);
    const short = sizeOf((await check(deps)).text);
    seedSetupText(deps, HOME, `${'x'.repeat(300)}\n`);
    expect(sizeOf((await check(deps)).text)).toBe(short + 200);
  });

  it('warns for a work copy with no hook settings, counts it out, and gives one remedy: start the worker again', async () => {
    const deps = await initialized();
    seedOwnHooks(deps, await withWorker(deps, 'alpha'));
    await withWorker(deps, 'beta');
    const result = await check(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 1 of 2 work copies');
    expect(result.text).toContain('beta');
    expect(result.text).toContain(startAgain('beta'));
    expect(result.text).not.toContain('factory dismiss');
  });

  it('warns for a work copy that lacks only the SessionStart hook, and the remedy is resume', async () => {
    const deps = await initialized();
    seedHooks(deps, await withWorker(deps, 'alpha'), without('SessionStart'));
    const result = await check(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 0 of 1 work copies');
    expect(result.text).toContain(startAgain('alpha'));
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
    'warns for a work copy that lacks only the %s hook, names that event, and the remedy is resume',
    async (event) => {
      const deps = await initialized();
      seedHooks(deps, await withWorker(deps, 'alpha'), without(event));
      const result = await check(deps);
      expect(result.level).toBe('warn');
      expect(result.text).toContain('every hook event in 0 of 1 work copies');
      expect(result.text).toContain(`alpha: the hook settings of the work copy lack the hook of these events: ${event}.`);
      expect(result.text).not.toContain('SessionStart');
      expect(result.text).toContain(startAgain('alpha'));
    },
  );

  it('names each event that a work copy lacks, in the order of the list', async () => {
    const deps = await initialized();
    const hooks = Object.fromEntries(Object.entries(ownSettingsEntries.hooks).filter(([name]) => name !== 'Stop' && name !== 'PreToolUse'));
    seedHooks(deps, await withWorker(deps, 'alpha'), hooks);
    expect((await check(deps)).text).toContain('lack the hook of these events: Stop, PreToolUse.');
  });

  it('warns exactly when a reset refuses the hook settings of the work copy', async () => {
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
      const launch = await requireOwnHooks(deps, { folder: workCopy, then: 'worker resume alpha' });
      outcomes.push({ name, warns: (await check(deps)).level === 'warn', refuses: !launch.ok });
    }
    expect(outcomes.filter((outcome) => outcome.warns !== outcome.refuses)).toEqual([]);
    expect(outcomes.map((outcome) => outcome.warns)).toEqual([false, true, true, true, true, true]);
  });

  it.each(['not json', '[]', '{"hooks": {"Stop": "x"}}', ' '.repeat(maxFileBytes + 1)])(
    'keeps the all-events warning for a file that can not get the hooks, and the remedy is to fix the file first (case %#)',
    async (text) => {
      const deps = await initialized();
      const workCopy = await withWorker(deps, 'alpha');
      deps.seed(settingsFileOf(workCopy), text);
      const result = await check(deps);
      expect(result.level).toBe('warn');
      expect(result.text).toContain(`lack the hook of these events: ${Object.keys(ownSettingsEntries.hooks).join(', ')}.`);
      expect(result.text).toContain('Fix the hook settings file of alpha, or move it away. Then run "factory worker resume alpha".');
      expect(result.text).not.toContain('The next start');
    },
  );

  it('reads hook settings through a link', async () => {
    const TARGET = '/elsewhere/settings.json';
    const plain = await initialized();
    await withWorker(plain, 'alpha');
    plain.seedDir(`${copyOf('alpha')}/.claude`);
    plain.seed(TARGET, OWN_SETTINGS_TEXT);
    const result = await check(withLinks(plain, { [settingsFileOf(copyOf('alpha'))]: TARGET }));
    expect(result.level).toBe('ok');
    expect(result.text).toContain('every hook event in 1 of 1 work copies');
  });

  it('fails for a setup file with a fault, and the one remedy names the file and runs the check again', async () => {
    const deps = await initialized();
    seedFaultySetup(deps, HOME);
    const result = await check(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toContain(FAULTY_SETUP_MESSAGE);
    expect(result.text).toContain('run "factory doctor" again.');
    expect(result.text).not.toContain('Write tests first.');
  });

  it('fails for a text above the cap, and names its size and the cap', async () => {
    const deps = await initialized();
    seedSetupText(deps, HOME, `${'x'.repeat(roleText.maxChars - 500)}\n`);
    const result = await check(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toMatch(/the role text has \d+ characters, and the cap is 9000 characters\. Shorten setup\/roles\/worker\.md to \d+ characters or fewer/);
  });

  it('warns for a work copy whose settings turn every hook off, and names the worker, the file and the key', async () => {
    const deps = await initialized();
    seedOwnHooks(deps, await withWorker(deps, 'alpha'));
    const file = settingsFileOf(await withWorker(deps, 'beta'));
    deps.seed(file, JSON.stringify({ ...ownSettingsEntries, disableAllHooks: true }));
    const result = await check(deps);
    expect(result.level).toBe('warn');
    expect(result.text).toContain('every hook event in 1 of 2 work copies');
    expect(result.text).toContain(`The worker beta gets no role text: disableAllHooks is true in ${file}. Remove that key.`);
  });

  it('fails for a role text fault, and still lists the work copy gaps with their remedies', async () => {
    const deps = await initialized();
    await withWorker(deps, 'alpha');
    seedFaultySetup(deps, HOME);
    const result = await check(deps);
    expect(result.level).toBe('fail');
    expect(result.text).toContain('every hook event in 0 of 1 work copies');
    expect(result.text).toContain(FAULTY_SETUP_MESSAGE);
    expect(result.text).toContain(startAgain('alpha'));
  });

  describe('a work copy whose hook settings cannot be read', () => {
    /** The same files, with a read fault on the settings folder of this work copy. */
    const unreadable = (deps: FakeDeps, workCopy: string): FakeDeps => ({
      ...deps,
      fs: {
        ...deps.fs,
        stat: async (path) => (path.startsWith(`${workCopy}/.claude`) ? failure('the folder cannot be read') : deps.fs.stat(path)),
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
      seedFaultySetup(deps, HOME);
      const result = await check(unreadable(deps, alpha));
      expect(result.level).toBe('fail');
      expect(result.text).toContain(FAULTY_SETUP_MESSAGE);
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
    const deps = await initialized();
    deps.seed(layoutOf(HOME).workersDir, 'not a folder');
    expect((await check(deps)).level).toBe('fail');
  });

  it('writes nothing', async () => {
    const deps = await initialized();
    await withWorker(deps, 'alpha');
    seedFaultySetup(deps, HOME);
    const before = new Map(deps.files);
    await check(deps);
    expect(deps.files).toEqual(before);
  });

  it('shows in the doctor command as a failure for a role text fault', async () => {
    const deps = await initialized();
    seedFaultySetup(deps, HOME);
    const output = await doctor(deps);
    expect(levelOf(output.json['checks'] as CheckResult[], 'role-delivery')).toBe('fail');
    expect(output.failed).toBe(true);
  });
});

describe('doctor: an edited role block with a new package text', () => {
  it('names the commands that merge or replace the edit, and the replace command works after upgrade kept the edit', async () => {
    const deps = await initialized({ git: { repos: { [HOME]: {} }, saves: { [layoutOf(HOME).stateDir]: { files: {} } } } });
    const text = deps.files.get(CLAUDE_MD) ?? '';
    const parsed = parseBlocks(text);
    const block = parsed.ok ? parsed.value.find(({ name }) => name === blockNames.coordinator) : undefined;
    if (block === undefined) throw new Error('Expected the coordinator block');
    const edited = renderBlock({ ...block, body: `${block.body}\nA note of this owner.` }, sha256Hex('Earlier package text.'));
    if (!edited.ok) throw new Error(edited.error.message);
    deps.seed(CLAUDE_MD, replaceBlock(text, block, edited.value));
    const before = deps.files.get(CLAUDE_MD);
    const blocksOf = async (): Promise<CheckResult | undefined> =>
      ((await doctor(deps)).json['checks'] as CheckResult[]).find(({ id }) => id === checkIds.blocks);
    const finding = {
      level: 'warn',
      text: `coordinator (edited, in ${CLAUDE_MD}). Run "factory upgrade". It combines the two texts, or it keeps your edit. ` +
        'To replace your edit, run "factory upgrade --overwrite coordinator".',
    };
    expect(await blocksOf()).toMatchObject(finding);

    const kept = await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [] });
    expect(kept.ok).toBe(true);
    expect(deps.files.get(CLAUDE_MD)).toBe(before);
    expect(await blocksOf()).toMatchObject(finding);

    const later = { ...deps, now: () => new Date(deps.now().getTime() + 1_000) };
    const replaced = await runUpgrade(later, { home: HOME, dryRun: false, overwrite: [blockNames.coordinator] });
    expect(replaced.ok).toBe(true);
    expect(await blocksOf()).toMatchObject({ level: 'ok' });
  });
});
