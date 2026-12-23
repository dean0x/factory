import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlocks, renderBlock, replaceBlock, sha256Hex, verifyBlock } from '../../src/blocks/managed.js';
import { inspectBlocks } from '../../src/blocks/status.js';
import { exitCodeFor, failure } from '../../src/cli/errors.js';
import { createStyle, renderJson, renderText, renderWarnings, type CommandOutput } from '../../src/cli/output.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { allOn } from '../../src/guards/effective.js';
import { ok } from '../../src/core/result.js';
import { blockNames, commands, env, guardIds, maxFileBytes, mergeLimits, schemaIds, stateLock } from '../../src/names.js';
import { checkReport } from '../../src/report/build.js';
import { MERGE_GITIGNORE_LINE } from '../../src/state/files.js';
import { layoutOf, type Layout } from '../../src/state/layout.js';
import { blockInputOf, blockTemplatesFor } from '../../src/templates/index.js';
import { pruneBases } from '../../src/upgrade/merge-store.js';
import { isChange, planBlock } from '../../src/upgrade/plan.js';
import { writeBlockPlans } from '../../src/upgrade/render.js';
import type { UpgradeSpec } from '../../src/upgrade/spec.js';
import { createFakeDeps, exited, runUntilStop, withFailingRemoves, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler, noGitFilters, traceGitLimits, withoutStateWords } from '../helpers/git-fake.js';
import { GUARD_STORE, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
import { currentSpec, loadConfig, runDoctor, runInit, runStart, runUpgrade } from '../helpers/package-registry.js';
import { expectPartSaveOutput } from '../helpers/part-save-output.js';
import { seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';
import { LEAF, ROOT, setup as makeTree } from '../helpers/tree.js';

const HOME = '/nodes/demo';
const layout = layoutOf(HOME);
const lock = join(layout.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
const target = blockNames.coordinator;
const basePath = (body: string, at = layout) => join(at.mergeBasesDir, sha256Hex(body));
const read = (deps: FakeDeps, path: string): string => {
  const text = deps.files.get(path);
  if (text === undefined) throw new Error(`Expected a file at ${path}`);
  return text;
};
const blockOf = (text: string, name: string = target) => {
  const result = parseBlocks(text);
  const block = result.ok ? result.value.find((entry) => entry.name === name) : undefined;
  if (block === undefined) throw new Error(`Expected block ${name}`);
  return block;
};

/** Give the block the old package marker and the current owner body. */
const seedBlock = (deps: FakeDeps, file: string, name: string, previous: string, body: string, version?: number) => {
  const text = read(deps, file);
  const block = blockOf(text, name);
  const draft = renderBlock({ name, body, version: version ?? block.version }, sha256Hex(previous));
  if (!draft.ok) throw new Error(draft.error.message);
  deps.seed(file, replaceBlock(text, block, draft.value));
};

const specWith = (body: string, at: Layout = layout, name: string = target, version?: number): UpgradeSpec => ({
  ...currentSpec,
  blocksOf: async (raw, setup, modesOf, guardsOf) => {
    let node = '';
    const result = await currentSpec.blocksOf(raw, setup, modesOf, (config) => {
      node = config.core.node.id;
      return guardsOf(config);
    });
    if (!result.ok || !at.home.endsWith(`/${node}`)) return result;
    return ok({ ...result.value, templates: result.value.templates.map((template) =>
      template.name === name ? { ...template, body, version: version ?? template.version } : template) });
  },
});

const makeNode = async (terminal = false) => {
  const git = gitHandler({ hooksPath: { [layout.stateDir]: `${layout.stateDir}/.git/factory-guard` } });
  let run = git.handler;
  const deps = createFakeDeps({ cwd: HOME, env: { [env.stateHome]: '/state' }, run: (call) => run(call), stdinIsTTY: terminal, stdoutIsTTY: terminal });
  const init = await runInit(deps, {
    home: HOME, name: 'demo', layer: '1', yes: true, ownerName: 'Test Owner', ownerGithub: undefined, projects: [], recipe: undefined, approval: [],
  });
  expect(init.ok).toBe(true);
  run = gitHandler({ hooksPath: { [layout.stateDir]: `${layout.stateDir}/.git/factory-guard` },
    saves: { [layout.stateDir]: { files: { 'node.json': read(deps, layout.nodeJson) } } } }).handler;
  return deps;
};

const roleBody = blockOf(read(await makeNode(), layout.claudeMd)).body;
const base = `Package line before update.\nKeep the middle line.\nLine before owner edit.\n\n${roleBody}`;
const incoming = base.replace('before update', 'after update');
const owner = base.replace('Line before owner edit.', 'Local note for this node.');
const merged = incoming.replace('Line before owner edit.', 'Local note for this node.');

const editedNode = async (terminal = false) => {
  const deps = await makeNode(terminal);
  seedBlock(deps, layout.claudeMd, target, base, owner);
  deps.seed(basePath(base), base);
  return deps;
};

const upgrade = async (deps: Deps, spec = specWith(incoming), options: { dryRun?: boolean; yes?: boolean } = {}) =>
  runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], yes: false, ...options }, spec);
const valueOf = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const textOf = (output: { readonly lines: readonly { readonly text: string }[] }): string => output.lines.map(({ text }) => text).join('\n');
const expectNoDraftOutput = (deps: FakeDeps, output: CommandOutput, draft: string): void => {
  const style = createStyle({ color: false, unicode: false });
  expect(renderText(output, style, false) + renderWarnings(output.warnings) + deps.warned.join('\n')).not.toContain(draft);
  expect(renderJson(output.json)).not.toContain(draft);
};
const errorOf = (result: Awaited<ReturnType<typeof upgrade>>) => {
  if (result.ok) throw new Error('Expected a refusal');
  return result.error;
};
const atLock = (deps: FakeDeps, act: () => void) => withFsWatch(deps, (method, path) => {
  if (method === 'writeTextExclusive' && path === lock) act();
});
const commitsOf = (deps: FakeDeps) => deps.calls.filter(({ args }) => withoutStateWords(args).includes('update-ref'));
const baseFiles = (deps: FakeDeps) => [...deps.files].filter(([file]) => file.startsWith(`${layout.mergeBasesDir}/`)).sort();
const packetsDir = join(layout.mergeDir, 'packets');
const packetPath = join(packetsDir, `${target}.json`);
const packetOf = (deps: FakeDeps): unknown => JSON.parse(read(deps, packetPath));
const packetId = (deps: FakeDeps): string => {
  const packet = packetOf(deps);
  if (typeof packet !== 'object' || packet === null || !('id' in packet) || typeof packet.id !== 'string') {
    throw new Error('Expected a packet id');
  }
  return packet.id;
};
const conflicted = base.replace('Line before owner edit.', 'A different package line.');
const laterRun = (deps: FakeDeps): FakeDeps => ({ ...deps, now: () => new Date(deps.now().getTime() + 1_000) });

const configureGuards = async (deps: FakeDeps, off: readonly string[]) => {
  const config = valueOf(await loadConfig(deps, HOME));
  seedConfig(deps, HOME, withGuardsOff(config, off));
  deps.seed(GUARD_STORE, guardStoreText(config.core.node.id, HOME, off, deps.now()));
  return valueOf(await loadConfig(deps, HOME));
};

describe('upgrade merge', () => {
  it.each([
    ['terminal', true, false, false],
    ['no terminal', false, false, false],
    ['session', false, true, false],
    ['with yes', false, false, true],
  ] as const)('merges without consent in a %s', async (_label, terminal, session, yes) => {
    const deps = await editedNode(terminal);
    const output = valueOf(await upgrade({ ...deps, env: { ...deps.env, ...(session ? { [env.session]: '1' } : {}) } }, specWith(incoming), { yes }));
    const block = blockOf(read(deps, layout.claudeMd));
    expect(output.json).toMatchObject({ schema: schemaIds.upgrade, changed: true, blocks: expect.arrayContaining([{ name: target, action: 'merge', from: block.version, to: block.version, renamedFrom: null }]) });
    expect(block.body).toBe(merged);
    expect(block.sha).toBe(sha256Hex(incoming));
    expect(verifyBlock(block)).toBe('edited');
    expect(read(deps, basePath(incoming))).toBe(incoming);
    expect(deps.prompts).toEqual([]);
    expect(JSON.stringify(output)).not.toMatch(/Local note|after update|packets|fullDiff/);
  });

  it('updates two role blocks in one run and keeps both new bases', async () => {
    const deps = await editedNode();
    const context = blockOf(read(deps, layout.claudeMd), blockNames.context);
    const nextContext = `${context.body}\n\nNew context line.`;
    const next = specWith(incoming);
    const spec: UpgradeSpec = { ...next, blocksOf: async (...args) => {
      const result = await next.blocksOf(...args);
      if (!result.ok) return result;
      return ok({ ...result.value, templates: result.value.templates.map((template) => template.name === context.name
        ? { ...template, body: nextContext } : template) });
    } };
    valueOf(await upgrade(deps, spec));
    const text = read(deps, layout.claudeMd);
    expect(blockOf(text).body).toBe(merged);
    expect(blockOf(text, context.name).body).toBe(nextContext);
    expect(deps.files.get(basePath(incoming))).toBe(incoming);
    expect(deps.files.get(basePath(nextContext))).toBe(nextContext);
  });

  it('lists the merge in a dry run with no writes', async () => {
    const deps = await editedNode();
    const before = new Map(deps.files);
    const output = valueOf(await upgrade(deps, specWith(incoming), { dryRun: true }));
    expect(output.lines).toContainEqual(expect.objectContaining({ text: expect.stringContaining(`block ${target}: merge`) }));
    expect(output.json).toMatchObject({ backup: null, committed: false });
    expect(deps.files).toEqual(before);
  });

  it('backs up the owner text and holds the state lock for a coordinator-only write', async () => {
    const deps = await editedNode();
    const start = deps.calls.length;
    const output = valueOf(await upgrade(withFsWatch(deps, (method, file) => {
      if (method !== 'writeTextAtomic' || file !== layout.claudeMd) return;
      expect(deps.files.has(lock)).toBe(true);
      expect([...deps.files]).toContainEqual([expect.stringMatching(/-block-coordinator\.md$/), `${owner}\n`]);
    })));
    expect(output.json).toMatchObject({ committed: false, blockBackups: [expect.stringContaining('-block-coordinator.md')] });
    expect(deps.files.has(lock)).toBe(false);
    expect(deps.calls.slice(start).some(({ args }) => args.includes('update-ref'))).toBe(false);
  });

  it('writes the merged block intact when the owner already made the package change', async () => {
    const deps = await editedNode();
    seedBlock(deps, layout.claudeMd, target, base, incoming);
    valueOf(await upgrade(deps));
    const block = blockOf(read(deps, layout.claudeMd));
    expect(block.body).toBe(incoming);
    expect(verifyBlock(block)).toBe('intact');
  });

  it.each(['missing', 'corrupt', 'overlap'] as const)('writes a packet and stores no incoming base for %s', async (kind) => {
    const deps = await editedNode();
    const next = kind === 'overlap' ? conflicted : incoming;
    if (kind === 'missing') deps.files.delete(basePath(base));
    if (kind === 'corrupt') deps.seed(basePath(base), 'Different base text.');
    const outside = 'Local text outside the blocks.';
    const before = `${outside}\n${read(deps, layout.claudeMd)}`;
    deps.seed(layout.claudeMd, before);
    const version = blockOf(before).version;
    deps.calls.length = 0;
    const output = valueOf(await upgrade(deps, specWith(next, layout, target, version + 1)));
    const baseHash = kind === 'overlap' ? sha256Hex(base) : null;
    expect(output.json).toMatchObject({ schema: schemaIds.upgrade, changed: true, committed: false,
      blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'conflict' })]) });
    expect(output.json?.['packets']).toEqual([{ target: 'claudeFile', block: target, action: 'write', id: packetId(deps),
      baseHash, ownerHash: sha256Hex(owner), newHash: sha256Hex(next) }]);
    expect(packetOf(deps)).toMatchObject({ binding: { file: 'coordinator/CLAUDE.md', block: target, template: target,
      from: version, to: version + 1, markerHash: sha256Hex(base), baseHash, ownerHash: sha256Hex(owner), newHash: sha256Hex(next),
      inputHash: expect.stringMatching(/^[0-9a-f]{64}$/) }, base: baseHash === null ? null : base, owner, incoming: next,
      diff: expect.arrayContaining([{ kind: 'remove', line: 'Local note for this node.' }]) });
    const { diff, binding } = packetOf(deps) as { diff: { kind: string; line: string }[]; binding: { inputHash: string } };
    expect(diff.filter(({ kind: side }) => side !== 'insert').map(({ line }) => line).join('\n')).toBe(owner);
    expect(diff.filter(({ kind: side }) => side !== 'remove').map(({ line }) => line).join('\n')).toBe(next);
    expect(read(deps, layout.stateGitignoreFile).split('\n')).toContain(MERGE_GITIGNORE_LINE);
    expect(commitsOf(deps)).toEqual([]);
    expect(read(deps, packetPath)).not.toContain(outside);
    expect(read(deps, packetPath)).not.toContain((valueOf(await loadConfig(deps, HOME))).core.owner.prefix);
    expect(read(deps, packetPath)).not.toContain(blockOf(before, blockNames.safety).sha);
    expect(deps.modes.get(packetPath)).toBe(0o600);
    expect(deps.modes.get(packetsDir)).toBe(0o700);
    expect(output.warnings).toContainEqual(expect.stringContaining(`block ${target} was edited`));
    expect(JSON.stringify(output)).not.toMatch(/Local note|A different package line|after update|inputHash|coordinator\/CLAUDE\.md/);
    for (const hidden of ['Test Owner', binding.inputHash]) expect(JSON.stringify(output)).not.toContain(hidden);
    expect(read(deps, layout.claudeMd)).toBe(before);
    expect(deps.files.has(basePath(next))).toBe(false);
  });

  it('keeps an edit without a packet if the target body contains the owner prefix', async () => {
    const deps = await editedNode();
    const { core } = valueOf(await loadConfig(deps, HOME));
    const body = `${owner}\n${core.owner.prefix}`;
    seedBlock(deps, layout.claudeMd, target, base, body);
    const before = read(deps, layout.claudeMd);
    const output = valueOf(await upgrade(deps, specWith(conflicted)));
    expect(output.warnings).toContainEqual(expect.stringContaining('The merge packet cannot hold the owner prefix.'));
    expect(output.warnings).toContainEqual(expect.stringContaining('factory upgrade --overwrite'));
    expect(JSON.stringify(output)).not.toContain(core.owner.prefix);
    expect(deps.files.has(packetPath)).toBe(false);
    expect(read(deps, layout.claudeMd)).toBe(before);
  });

  it('keeps a base that only a packet names, and keeps all bases if the packet is unreadable', async () => {
    const deps = await editedNode();
    valueOf(await upgrade(deps, specWith(conflicted)));
    const text = read(deps, layout.claudeMd);
    deps.seed(layout.claudeMd, replaceBlock(text, blockOf(text), ''));
    const decoy = 'A base with no use.';
    deps.seed(basePath(decoy), decoy);
    expect(await pruneBases(deps, layout)).toEqual(ok(undefined));
    expect(read(deps, basePath(base))).toBe(base);
    expect(deps.files.has(basePath(decoy))).toBe(false);
    deps.seed(basePath(decoy), decoy);
    deps.seed(packetPath, `${read(deps, packetPath).trimEnd().slice(0, -1)},"extra":true}`);
    expect(await pruneBases(deps, layout)).toMatchObject({ ok: false, error: {
      message: expect.stringContaining('the merge packet is not valid'), hint: expect.stringContaining('factory upgrade'),
    } });
    expect(read(deps, basePath(base))).toBe(base);
    expect(read(deps, basePath(decoy))).toBe(decoy);
  });

  it('binds the old name and writes the packet under the new name', async () => {
    const deps = await editedNode();
    const oldName = 'old-role';
    const text = read(deps, layout.claudeMd);
    const block = blockOf(text);
    deps.seed(layout.claudeMd, replaceBlock(text, block,
      valueOf(renderBlock({ ...block, name: oldName }, block.sha))));
    const next = specWith(conflicted);
    const spec: UpgradeSpec = { ...next, blocksOf: async (...args) => {
      const result = await next.blocksOf(...args);
      return result.ok ? ok({ ...result.value, renames: [{ from: oldName, to: target }, ...result.value.renames] }) : result;
    } };
    const output = valueOf(await upgrade(deps, spec));
    expect(output.json?.['packets']).toEqual([expect.objectContaining({ block: target, baseHash: sha256Hex(base) })]);
    expect(packetOf(deps)).toMatchObject({ binding: { block: oldName, template: target }, base });
    expect(blockOf(read(deps, layout.claudeMd), oldName).body).toBe(owner);
    expect(deps.files.has(join(packetsDir, `${oldName}.json`))).toBe(false);
  });

  it('stores the complete ordered diff at the edit limit', async () => {
    const deps = await editedNode();
    const lines = Array.from({ length: mergeLimits.maxEdits + 1 }, (_, index) => `owner line ${index}`);
    seedBlock(deps, layout.claudeMd, target, base, lines.join('\n'));
    const output = valueOf(await upgrade(deps));
    expect(output.warnings).toContainEqual(expect.stringContaining('edit limit'));
    expect(packetOf(deps)).toMatchObject({ diff: [
      ...lines.map((line) => ({ kind: 'remove', line })),
      ...incoming.split('\n').map((line) => ({ kind: 'insert', line })),
    ] });
  });

  it('leaves an equal packet and its draft in place with no writes or commit', async () => {
    const deps = await editedNode();
    const spec = specWith(conflicted);
    const preview = valueOf(await upgrade(deps, spec, { dryRun: true }));
    expect(preview.json?.['packets']).toEqual([expect.objectContaining({ action: 'write' })]);
    expect(deps.files.has(packetPath)).toBe(false);
    expect(textOf(preview)).toContain('A real run keeps a merge packet for block coordinator in .factory/merge/packets.');
    expect(textOf(preview)).not.toContain('packet apply');
    const written = valueOf(await upgrade(deps, spec));
    expect(textOf(written)).toContain('Run "factory packet apply coordinator" to review the draft file.');
    expect(textOf(written)).not.toMatch(/old merge packet/);
    const draft = join(packetsDir, `${target}-${packetId(deps)}.md`);
    deps.seed(draft, 'My draft.');
    const before = new Map(deps.files);
    const call = deps.calls.length;
    const output = valueOf(await upgrade(deps, spec));
    expect(output.json).toMatchObject({ changed: false, committed: false, backup: null,
      packets: [expect.objectContaining({ action: 'open' })] });
    expect(deps.files).toEqual(before);
    expect(deps.calls.slice(call).some(({ args }) => args.includes('update-ref'))).toBe(false);
  });

  it.each(['incoming', 'add guard record', 'remove guard record', 'config', 'owner prefix'] as const)('replaces a stale packet after a change to %s', async (change) => {
    const deps = await editedNode();
    const spec = specWith(conflicted);
    const config = valueOf(await loadConfig(deps, HOME));
    const record = guardStoreText(config.core.node.id, HOME, [], deps.now());
    if (change === 'remove guard record') deps.seed(GUARD_STORE, record);
    valueOf(await upgrade(deps, spec));
    const id = packetId(deps);
    const draft = join(packetsDir, `${target}-${id}.md`);
    deps.seed(draft, 'My draft.');
    if (change === 'add guard record') deps.seed(GUARD_STORE, record);
    if (change === 'remove guard record') deps.files.delete(GUARD_STORE);
    if (change === 'config') seedConfig(deps, HOME, { ...config, core: { ...config.core, owner: { ...config.core.owner, display: 'New Owner' } } });
    if (change === 'owner prefix') {
      seedConfig(deps, HOME, { ...config, core: { ...config.core, owner: { ...config.core.owner, prefix: `Note: ${config.core.owner.prefix}` } } });
    }
    const next = change === 'incoming' ? specWith(`${conflicted}\nMore package text.`) : spec;
    const preview = valueOf(await upgrade(laterRun(deps), next, { dryRun: true }));
    expect(textOf(preview)).toContain('block coordinator: a real run replaces the old merge packet. An old draft goes to the backup folder.');
    expect(read(deps, draft)).toBe('My draft.');
    const output = valueOf(await upgrade(laterRun(deps), next));
    expect(output.json?.['packets']).toEqual([expect.objectContaining({ action: 'replace' })]);
    expect(packetId(deps)).not.toBe(id);
    expect(deps.files.has(draft)).toBe(false);
    const backup = String(output.json?.['backup']);
    const savedDraft = `${backup}/.factory/merge/packets/${target}-${id}.md`;
    expect(textOf(output)).toContain(`block coordinator: replaced the old merge packet. The old draft is in ${savedDraft}.`);
    expect(output.warnings.join()).not.toContain('old merge packet');
    expectNoDraftOutput(deps, output, 'My draft.');
    expect(read(deps, join(HOME, savedDraft))).toBe('My draft.');
    expect(deps.modes.get(join(HOME, backup))).toBe(0o700);
    expect(read(deps, packetPath)).not.toContain('Note: [From');
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(owner);
  });

  it('keeps the first package change in the next packet when there is no base', async () => {
    const deps = await editedNode();
    deps.files.delete(basePath(base));
    valueOf(await upgrade(deps, specWith(incoming)));
    const next = `${incoming}\nMore package text.`;
    valueOf(await upgrade(laterRun(deps), specWith(next)));
    expect(packetOf(deps)).toMatchObject({ incoming: next, base: null, owner });
    expect(deps.files.has(basePath(incoming))).toBe(false);
    expect(deps.files.has(basePath(next))).toBe(false);
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(owner);
  });

  it.each(['overwrite', 'package text that takes the edit'] as const)('closes the packet and keeps the draft in the named backup file (%s)', async (cause) => {
    const deps = await editedNode();
    valueOf(await upgrade(deps, specWith(conflicted)));
    const name = `${target}-${packetId(deps)}.md`;
    deps.seed(join(packetsDir, name), 'My draft.');
    const options = { home: HOME, dryRun: false, overwrite: cause === 'overwrite' ? [target] : [], yes: false };
    const spec = specWith(cause === 'overwrite' ? conflicted : incoming);
    const preview = valueOf(await runUpgrade(laterRun(deps), { ...options, dryRun: true }, spec));
    expect(textOf(preview)).toContain('block coordinator: a real run closes the old merge packet. An old draft goes to the backup folder.');
    const output = valueOf(await runUpgrade(laterRun(deps), options, spec));
    const saved = `${String(output.json?.['backup'])}/.factory/merge/packets/${name}`;
    expect(textOf(output)).toContain(`block coordinator: closed the old merge packet. The old draft is in ${saved}.`);
    expectNoDraftOutput(deps, output, 'My draft.');
    expect(read(deps, join(HOME, saved))).toBe('My draft.');
    expect(deps.files.has(join(packetsDir, name))).toBe(false);
  });

  it('closes the packet and saves the owner body on overwrite', async () => {
    const deps = await editedNode();
    const spec = specWith(conflicted);
    valueOf(await upgrade(deps, spec));
    const draft = join(packetsDir, `${target}-${packetId(deps)}.md`);
    const output = valueOf(await runUpgrade(laterRun(deps), { home: HOME, dryRun: false, overwrite: [target], yes: false }, spec));
    expect(textOf(output)).toContain('block coordinator: closed the old merge packet. It had no draft.');
    expect(output.json).toMatchObject({ packets: [expect.objectContaining({ action: 'close' })],
      blockBackups: [expect.stringContaining('-block-coordinator.md')] });
    expect(read(deps, join(HOME, String((output.json?.['blockBackups'] as readonly string[])[0])))).toBe(`${owner}\n`);
    expect(deps.files.has(packetPath)).toBe(false);
    expect(deps.files.has(draft)).toBe(false);
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(conflicted);
  });

  it.each(['write', 'commit', 'commit (with a later owner edit)'] as const)('writes a packet under the lock and removes it if the later state %s fails', async (step) => {
    const deps = await editedNode();
    const context = blockOf(read(deps, layout.claudeMd), blockNames.context);
    const spec = specWith(context.body, layout, context.name, context.version + 1);
    const changesBoth: UpgradeSpec = { ...spec, blocksOf: async (...args) => {
      const result = await spec.blocksOf(...args);
      return result.ok ? ok({ ...result.value, templates: result.value.templates.map((template) =>
        template.name === target ? { ...template, body: conflicted } : template) }) : result;
    } };
    const before = read(deps, layout.claudeMd);
    let kept = before;
    const stopHere = (): void => {
      expect(deps.files.has(packetPath)).toBe(true);
      expect(deps.files.has(lock)).toBe(true);
    };
    const broken: Deps = step === 'write' ? withFailingWrites(deps, (file) => {
      if (file !== layout.nodeJson) return false;
      stopHere();
      return true;
    }) : { ...deps, run: (tool, args, options) => {
      const words = withoutStateWords(args);
      if (words.includes('update-ref')) {
        stopHere();
        expect(read(deps, layout.claudeMd)).not.toBe(before);
        if (step !== 'commit') {
          kept = `${read(deps, layout.claudeMd)}\nLater owner text.\n`;
          deps.seed(layout.claudeMd, kept);
        }
        return Promise.resolve(exited(1, '', 'commit error'));
      }
      return deps.run(tool, args, options);
    } };
    const error = errorOf(await upgrade(broken, changesBoth));
    expect(error.message).toMatch(step === 'write' ? /disk full.*backup/i : /cannot advance the state commit.*backup/is);
    expect(deps.files.has(packetPath)).toBe(false);
    expect(read(deps, layout.claudeMd)).toBe(kept);
    valueOf(await upgrade(laterRun(deps), changesBoth));
    expect(deps.files.has(packetPath)).toBe(true);
  });

  it('leaves no packet of a packet-only run if a later packet write fails, and makes no commit', async () => {
    const deps = await editedNode();
    const context = blockOf(read(deps, layout.claudeMd), blockNames.context);
    seedBlock(deps, layout.claudeMd, context.name, 'Earlier context text.', `${context.body}\nLocal note for the context.`);
    const paths = [packetPath, join(packetsDir, `${context.name}.json`)];
    const before = [layout.claudeMd, layout.nodeJson].map((path) => read(deps, path));
    deps.calls.length = 0;
    const error = errorOf(await upgrade(withFailingWrites(deps, (file) => {
      if (!paths.includes(file) || !paths.some((path) => deps.files.has(path))) return false;
      expect(deps.files.has(lock)).toBe(true);
      return true;
    }), specWith(conflicted)));
    expect(error.message).toMatch(/disk full.*backup/i);
    expect(paths.filter((path) => deps.files.has(path))).toEqual([]);
    expect([layout.claudeMd, layout.nodeJson].map((path) => read(deps, path))).toEqual(before);
    valueOf(await upgrade(laterRun(deps), specWith(conflicted)));
    expect(paths.filter((path) => deps.files.has(path))).toEqual(paths);
    expect(commitsOf(deps)).toEqual([]);
  });

  it('keeps a closed draft and writes a new packet after a stop before the packet write', async () => {
    const deps = await editedNode();
    valueOf(await upgrade(deps, specWith(conflicted)));
    const id = packetId(deps);
    const draft = join(packetsDir, `${target}-${id}.md`);
    const draftText = 'My draft.';
    const closedAt = (suffix: string) => join(layout.mergeClosingDir, `${id}${suffix}`);
    deps.seed(draft, draftText);
    const saved = read(deps, packetPath);
    const files = [layout.claudeMd, layout.nodeJson];
    const before = files.map((path) => read(deps, path));
    const spec = specWith(`${conflicted}\nMore package text.`);
    deps.advance(1_000);
    deps.calls.length = 0;

    expect(await runUntilStop((stop) => upgrade({ ...deps, fs: { ...deps.fs,
      writeTextAtomic: (path, ...args) => path === packetPath ? stop() : deps.fs.writeTextAtomic(path, ...args),
    } }, spec))).toBe('stopped');
    expect(deps.files.has(lock)).toBe(true);
    expect(deps.files.has(packetPath) || deps.files.has(draft)).toBe(false);
    expect(read(deps, closedAt('.json'))).toBe(saved);
    expect(read(deps, closedAt('.md'))).toBe(draftText);
    expect(files.map((path) => read(deps, path))).toEqual(before);

    deps.advance(stateLock.lock.staleMs + 1);
    const output = valueOf(await upgrade(deps, spec));
    expect(output.json).toMatchObject({ packets: [expect.objectContaining({ block: target, action: 'write' })] });
    expect(textOf(output)).toContain('factory packet apply coordinator');
    expect(packetId(deps)).not.toBe(id);
    expect(deps.files.has(lock)).toBe(false);
    expect(commitsOf(deps)).toEqual([]);

    const { lines } = valueOf(await runDoctor(deps, { home: HOME }));
    expect(lines).toContainEqual({ level: 'warn', text: expect.stringMatching(
      /^packets .*\.factory\/merge\/closing\/ has 2 entries\. Read the files, then move them away\./,
    ) });
    expect(files.map((path) => read(deps, path))).toEqual(before);
    expect(read(deps, closedAt('.json'))).toBe(saved);
    expect(read(deps, closedAt('.md'))).toBe(draftText);
  });

  it.each(['write fault', 'lost lock'])('handles a stop during or after packet close: %s', async (fault) => {
    const deps = await editedNode();
    const spec = specWith(conflicted);
    valueOf(await upgrade(deps, spec));
    const id = packetId(deps);
    const draft = join(packetsDir, `${target}-${id}.md`);
    deps.seed(draft, 'My draft.');
    const saved = read(deps, packetPath);
    const before = read(deps, layout.claudeMd);
    const opts = { home: HOME, dryRun: false, overwrite: [target], yes: false };
    const broken = fault === 'lost lock' ? withFsWatch(laterRun(deps), (method, file) => {
      if (method === 'rename' && file === packetPath) deps.seed(lock, 'Other command\n');
    }) : withFailingWrites(laterRun(deps), (file) => {
      if (file !== layout.claudeMd) return false;
      expect(deps.files.has(packetPath)).toBe(false);
      expect(deps.files.has(draft)).toBe(false);
      return true;
    });
    const error = errorOf(await runUpgrade(broken, opts, spec));
    if (fault === 'lost lock') {
      const closed = join(layout.mergeClosingDir, `${id}.json`);
      expect(error.message).toContain(relative(HOME, closed));
      expect(error.message).toContain('This run did not change the factory list.');
      expect(error.hint).toContain('Do not commit yet.');
      expect(read(deps, closed)).toBe(saved);
      expect(read(deps, draft)).toBe('My draft.');
      expect(read(deps, layout.claudeMd)).toBe(before);
      return;
    }
    expect(error.message).toMatch(/disk full.*backup/i);
    expect(read(deps, packetPath)).toBe(saved);
    expect(read(deps, draft)).toBe('My draft.');
    expect(read(deps, layout.claudeMd)).toBe(before);
    valueOf(await runUpgrade({ ...deps, now: () => new Date(deps.now().getTime() + 2_000) }, opts, spec));
    expect(deps.files.has(packetPath)).toBe(false);
    expect(deps.files.has(draft)).toBe(false);
  });

  it.each(['replacement', 'in-place edit'] as const)('keeps a draft %s after the full backup', async (change) => {
    const deps = await editedNode();
    const spec = specWith(conflicted);
    valueOf(await upgrade(deps, spec));
    const draft = join(packetsDir, `${target}-${packetId(deps)}.md`);
    deps.seed(draft, 'My draft.');
    const before = read(deps, layout.claudeMd);
    const watched: Deps = { ...laterRun(deps), fs: { ...deps.fs, copyTree: async (from, to, skip) => {
      const copied = await deps.fs.copyTree(from, to, skip);
      if (from === layout.stateDir && copied.ok) {
        if (change === 'replacement') deps.seed(draft, 'Later draft text.');
        else deps.rewrite(draft, 'Later draft text.');
      }
      return copied;
    } } };
    const result = await upgrade(watched, specWith(`${conflicted}\nMore package text.`));
    expect(deps.files.get(draft)).toBe('Later draft text.');
    expect(result).toMatchObject({ ok: false, error: {
      message: expect.stringMatching(/draft file changed.*No change of this save is left.*backup/i),
      hint: 'Move this item away, then run "factory upgrade" again.',
    } });
    expect(read(deps, layout.claudeMd)).toBe(before);
    expect(deps.files.has(packetPath)).toBe(true);
  });

  it('rolls back a new ignore rule when the packet-only run cannot read it back', async () => {
    const deps = await editedNode();
    const original = read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, '');
    deps.seed(layout.stateGitignoreFile, original);
    const saved = read(deps, layout.claudeMd);
    const broken: Deps = { ...deps, fs: { ...deps.fs, openChecked: async (file, request) =>
      file === layout.stateGitignoreFile && read(deps, file).includes(MERGE_GITIGNORE_LINE)
        ? ok({ state: 'absent' }) : deps.fs.openChecked(file, request) } };
    const error = errorOf(await upgrade(broken, specWith(conflicted)));
    expect(error.message).toContain('cannot use .factory/.gitignore');
    expect(error.hint).toContain('factory upgrade');
    expect(read(deps, layout.stateGitignoreFile)).toBe(original);
    expect(read(deps, layout.claudeMd)).toBe(saved);
    expect(deps.files.has(packetPath)).toBe(false);
    valueOf(await upgrade(laterRun(deps), specWith(conflicted)));
    expect(deps.files.has(packetPath)).toBe(true);
  });

  it.each(['owner text', 'config', 'guard record'])('refuses a packet plan after a change to the %s, before backup or write', async (part) => {
    const deps = await editedNode();
    let changed = new Map<string, string>();
    const output = await upgrade(atLock(deps, () => {
      if (part === 'owner text') seedBlock(deps, layout.claudeMd, target, base, `${owner}\nLater edit.`);
      if (part === 'config') deps.seed(layout.localConfigFile, read(deps, layout.localConfigFile).replace(/^  prefix:.*$/m, '  prefix: "Note for {owner}"'));
      if (part === 'guard record') deps.seed(GUARD_STORE, guardStoreText('demo', HOME, [], deps.now()));
      changed = new Map(deps.files);
    }), specWith(conflicted));
    const error = errorOf(output);
    expect(error.message).toMatch(/merge packet.*changed during the run/i);
    expect(error.hint).toContain('factory upgrade');
    expect(deps.files).toEqual(changed);
    expect(deps.files.has(packetPath)).toBe(false);
    expect(deps.dirs.has(layout.backupsDir)).toBe(false);
  });

  it.each([
    ['bytes', `${'x'.repeat(512)}\n`.repeat(129)],
    ['lines', 'x\n'.repeat(mergeLimits.maxLines)],
    ['line-width', 'x'.repeat(mergeLimits.maxLineBytes + 1)],
  ])('keeps an edit past the %s cap', async (bound, body) => {
    const deps = await editedNode();
    seedBlock(deps, layout.claudeMd, target, base, body);
    const before = new Map(deps.files);
    const output = valueOf(await upgrade(deps));
    expect(output.json).toMatchObject({ changed: false, blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'skip-edited' })]) });
    expect(output.warnings).toContainEqual(expect.stringContaining(bound));
    expect(JSON.stringify(output)).not.toMatch(/x{128}|owner line 0|after update/);
    expect(deps.files).toEqual(before);
  });

  it('keeps an edit that adds the text of an off guard on a node with no guard record', async () => {
    const deps = await makeNode();
    const config = valueOf(await loadConfig(deps, HOME));
    expect(deps.files.has(GUARD_STORE)).toBe(false);
    const render = (off: boolean) => blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval,
      off ? { [guardIds.deleteGuard]: 'off' } : {})).find(({ name }) => name === target)?.body ?? '';
    const body = render(false);
    const onLines = new Set(body.split('\n'));
    const offLine = render(true).split('\n').find((line) => line.trim() !== '' && !onLines.has(line));
    expect(offLine).toBeDefined();
    deps.seed(basePath(body), body);
    seedBlock(deps, layout.claudeMd, target, body, `${offLine}\n\n${body}`);
    const before = read(deps, layout.claudeMd);
    const next = `${body}\n\nNew package line.`;
    const output = valueOf(await upgrade(deps, specWith(next)));
    expect(output.warnings).toContainEqual(expect.stringContaining(`The merge conflicts with the text of the on guard ${guardIds.deleteGuard}.`));
    expect(read(deps, layout.claudeMd)).toBe(before);
    expect(deps.files.has(basePath(next))).toBe(false);
  });

  it.each([true, false])('keeps an edit that lacks an on guard line (record: %s)', async (hasRecord) => {
    const deps = await makeNode();
    const config = hasRecord ? await configureGuards(deps, []) : valueOf(await loadConfig(deps, HOME));
    expect(deps.files.has(GUARD_STORE)).toBe(hasRecord);
    const render = (off: boolean) => blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval,
      off ? { [guardIds.taskFiles]: 'off' } : {})).find(({ name }) => name === target)?.body ?? '';
    const body = render(false);
    const offLines = new Set(render(true).split('\n'));
    const guardLine = body.split('\n').find((line) => line.trim() !== '' && !offLines.has(line));
    expect(guardLine).toBeDefined();
    deps.seed(basePath(body), body);
    seedBlock(deps, layout.claudeMd, target, body, `Local note.\n\n${body.split('\n').filter((line) => line !== guardLine).join('\n')}`);
    const before = read(deps, layout.claudeMd);
    const next = `${body}\n\nNew package line.`;
    const output = valueOf(await upgrade(deps, specWith(next)));
    expect(output.warnings).toContainEqual(expect.stringContaining(`The merge conflicts with the text of the on guard ${guardIds.taskFiles}.`));
    expect(output.json).toMatchObject({ changed: true, blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'conflict' })]) });
    expect(output.json?.['packets']).toEqual([expect.objectContaining({ block: target, action: 'write' })]);
    expect(read(deps, layout.claudeMd)).toBe(before);
    expect(deps.files.has(basePath(next))).toBe(false);
    expect(JSON.stringify(output)).not.toMatch(/Local note|New package line/);

    seedBlock(deps, layout.claudeMd, target, body, `Local note.\n\n${body}`);
    const complete = valueOf(await upgrade(laterRun(deps), specWith(next)));
    expect(complete.json).toMatchObject({ changed: true, packets: [expect.objectContaining({ action: 'close' })],
      blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'merge' })]) });
    expect(deps.files.has(packetPath)).toBe(false);
    expect(blockOf(read(deps, layout.claudeMd))).toMatchObject({ body: `Local note.\n\n${next}`, sha: sha256Hex(next) });
  });

  it('refuses before the backup when the owner edits the block before the lock', async () => {
    const deps = await editedNode();
    const changed = read(deps, layout.claudeMd).replace(owner, `${owner}\nAnother owner line.`);
    const result = await upgrade(atLock(deps, () => deps.seed(layout.claudeMd, changed)));
    expect(errorOf(result)).toMatchObject({ message: 'coordinator/CLAUDE.md changed during the run', hint: 'Run "factory upgrade" again.' });
    expect(read(deps, layout.claudeMd)).toBe(changed);
    expect([...deps.files.keys()].some((file) => file.startsWith(`${layout.backupsDir}/`))).toBe(false);
    expect(deps.files.has(basePath(incoming))).toBe(false);
  });

  it('reads the base again under the lock and refuses a merge when it no longer matches', async () => {
    const deps = await editedNode();
    const before = read(deps, layout.claudeMd);
    const result = await upgrade(atLock(deps, () => deps.seed(basePath(base), 'Different base text.')));
    expect(errorOf(result)).toMatchObject({ message: 'coordinator/CLAUDE.md changed during the run', hint: 'Run "factory upgrade" again.' });
    expect(read(deps, layout.claudeMd)).toBe(before);
    expect([...deps.files.keys()].some((file) => file.startsWith(`${layout.backupsDir}/`))).toBe(false);
    expect(deps.files.has(basePath(incoming))).toBe(false);
  });

  it('does not replace a full file that changed after the locked parse', async () => {
    const deps = await editedNode();
    const changed = `${read(deps, layout.claudeMd)}\nOutside edit.\n`;
    const watched = withFsWatch(deps, (method, file) => {
      if (method === 'writeTextAtomic' && file === basePath(incoming)) deps.seed(layout.claudeMd, changed);
    });
    const result = await upgrade(watched);
    expect(errorOf(result).message).toContain('coordinator/CLAUDE.md (your edit stays)');
    expect(errorOf(result).hint).toMatch(/run "factory upgrade" again\./i);
    expect(read(deps, layout.claudeMd)).toBe(changed);
    expect(deps.files.has(basePath(incoming))).toBe(false);
  });

  it('uses LF for the merged block and keeps every byte outside it in a CRLF file', async () => {
    const deps = await editedNode();
    const before = `Outside text.\n\n${read(deps, layout.claudeMd)}\nOutside end.\n`.replaceAll('\n', '\r\n');
    deps.seed(layout.claudeMd, before);
    const { start, end, version } = blockOf(before);
    const rendered = valueOf(renderBlock({ name: target, version, body: merged }, sha256Hex(incoming)));
    valueOf(await upgrade(deps));
    expect(read(deps, layout.claudeMd)).toBe(`${before.slice(0, start)}${rendered}${before.slice(end)}`);
  });

  it('refuses a clean merge that exceeds the file limit before it makes a backup', async () => {
    const deps = await editedNode();
    const original = `${read(deps, layout.claudeMd)}\n`;
    deps.seed(layout.claudeMd, `${original}${'x'.repeat(maxFileBytes - Buffer.byteLength(original))}`);
    const before = new Map(deps.files);
    const error = errorOf(await upgrade(deps, specWith(incoming.replace('after update', 'after the next update'))));
    expect(error.message).toBe(`coordinator/CLAUDE.md would be larger than ${maxFileBytes} bytes`);
    expect(deps.dirs.has(layout.backupsDir)).toBe(false);
    expect(deps.files).toEqual(before);
  });

  it('refuses an unsafe merge folder before backup for an upgrade of only the share list', async () => {
    const deps = await makeNode();
    deps.seed(layout.gitignoreFile, '/*\n!/factory.yaml\n');
    deps.modes.set(layout.mergeDir, 0o777);
    const before = new Map(deps.files);
    const result = await upgrade(deps, currentSpec);
    expect(result).toEqual({ ok: false, error: { kind: 'safety',
      message: `cannot use ${layout.mergeDir}: it belongs to another user or other users can write it`,
      hint: 'Use a folder that you own and that only you can write, then run "factory upgrade" again.',
    } });
    expect(deps.dirs.has(layout.backupsDir)).toBe(false);
    expect(deps.files).toEqual(before);
  });

  it('keeps an older owner marker quiet and makes no commit', async () => {
    const deps = await editedNode();
    const version = blockOf(read(deps, layout.claudeMd)).version;
    const before = new Map(deps.files);
    const output = valueOf(await upgrade(deps, specWith(base, layout, target, version + 1)));
    expect(output.json).toMatchObject({ changed: false, committed: false, blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'owner-text' })]) });
    expect(output.warnings).toEqual([]);
    expect(deps.files).toEqual(before);
  });

  it('leaves a repeat upgrade quiet and merges a third package body from the new base', async () => {
    const deps = await editedNode();
    valueOf(await upgrade(deps));
    const before = new Map(deps.files);
    const start = deps.calls.length;
    const repeated = valueOf(await upgrade(deps));
    expect(repeated.json).toMatchObject({ changed: false, committed: false });
    expect(repeated.warnings).toEqual([]);
    expect(deps.files).toEqual(before);
    expect(deps.calls.slice(start).some(({ args }) => args.includes('update-ref'))).toBe(false);
    const third = incoming.replace('after update', 'after the next update');
    const nextDay = { ...deps, now: () => new Date(deps.now().getTime() + 60_000) };
    valueOf(await upgrade(nextDay, specWith(third)));
    expect(blockOf(read(deps, layout.claudeMd))).toMatchObject({ body: merged.replace('after update', 'after the next update'), sha: sha256Hex(third) });
  });

  it.each([true, false])('never merges edited safety text (guard on: %s)', async (on) => {
    const deps = await makeNode();
    if (!on) await configureGuards(deps, [guardIds.safetyBlock]);
    const safety = blockOf(read(deps, layout.claudeMd), blockNames.safety);
    seedBlock(deps, layout.claudeMd, safety.name, safety.body, 'Local safety note.');
    const before = new Map(deps.files);
    const result = await upgrade(deps, specWith('New safety text.', layout, safety.name));
    if (on) {
      const error = errorOf(result);
      expect(exitCodeFor(error)).toBe(4);
      expect(error.message).toContain('block safety was edited');
      expect(error.hint).toContain('factory upgrade --overwrite safety');
      expect(JSON.stringify(error)).not.toMatch(/Local safety note|New safety text/);
    } else {
      expect(valueOf(result).warnings).toContainEqual(expect.stringContaining('block safety was edited'));
    }
    expect(deps.files).toEqual(before);
  });

  it('keeps edited worker file text even when a matching base exists', async () => {
    const deps = await makeNode();
    seedBlock(deps, layout.workerMd, blockNames.worker, base, owner);
    deps.seed(basePath(base), base);
    const before = new Map(deps.files);
    const output = valueOf(await upgrade(deps, specWith(incoming, layout, blockNames.worker)));
    expect(output.warnings).toContainEqual(expect.stringContaining('block worker was edited'));
    expect(deps.files).toEqual(before);
  });

  it('keeps a child edit in tree mode and gives only a local command for the merge', async () => {
    const deps = await makeTree();
    const child = layoutOf(LEAF);
    seedBlock(deps, child.claudeMd, target, base, owner);
    deps.seed(basePath(base, child), base);
    const before = new Map(deps.files);
    const result = valueOf(await runUpgrade(deps, { home: ROOT, tree: true, dryRun: false, overwrite: [], yes: true }, specWith(incoming, child)));
    expect(result.json).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ id: 'leaf', result: expect.objectContaining({
      blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'skip-merge' })]),
    }) })]) });
    expect(result.lines.filter(({ text }) => text.includes('upgrade --home'))).toEqual([
      expect.objectContaining({ level: 'warn', text: expect.stringContaining(`factory upgrade --home ${LEAF}`) }),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Local note|after update|packets|fullDiff/);
    expect(deps.files).toEqual(before);
    let stderr = '';
    const reportDeps: Deps = { ...deps, cwd: LEAF, run: async (command, args, options) =>
      command === 'tmux' && args.includes('has-session') ? exited(1) : deps.run(command, args, options) };
    const exit = await runCli(['report', '--home', LEAF, '--json'], reportDeps, {
      isTTY: false,
      stdout: async () => undefined,
      stderr: async (text) => { stderr += text; },
    });
    expect(exit, stderr).toBe(0);
    const report = read(deps, child.reportFile);
    expect(JSON.parse(report)).toMatchObject({ schema: schemaIds.report, id: 'leaf' });
    expect(report).not.toMatch(/Local note|after update|packets|fullDiff/);
  });

  it('reports the share-list drop count without its lines in tree mode', async () => {
    const deps = await makeTree();
    const child = layoutOf(LEAF);
    const original = read(deps, child.gitignoreFile);
    deps.seed(child.gitignoreFile, original.replace('/*\n', '/*\nowner-only-share-rule\n'));

    const result = valueOf(await runUpgrade(deps, { home: ROOT, tree: true, dryRun: true, overwrite: [], yes: true }, specWith(incoming, child)));
    expect(result.lines).toContainEqual(expect.objectContaining({ level: 'warn', text: expect.stringContaining('drop 1 line') }));
    expect(result.json).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({
      id: 'leaf', result: expect.objectContaining({ droppedShareLines: 1 }),
    })]) });
    expect(JSON.stringify(result)).not.toContain('owner-only-share-rule');
  });

  it('keeps dropped share lines out of the report that report and status write', async () => {
    const deps = await makeNode();
    const ownerLine = 'owner-only-share-rule';
    const original = read(deps, layout.gitignoreFile);
    deps.seed(layout.gitignoreFile, original.replace('/*\n', `/*\n${ownerLine}\n`));
    expect(read(deps, layout.gitignoreFile)).toContain(ownerLine);
    const cliDeps: Deps = { ...deps, run: async (command, args, options) =>
      command === 'tmux' && args.includes('has-session') ? exited(1) : deps.run(command, args, options) };
    const sink = captureSink();
    expect(await runCli(['upgrade', '--home', HOME], cliDeps, sink), sink.errors.join('')).toBe(0);
    expect(read(deps, layout.gitignoreFile)).not.toContain(ownerLine);

    for (const command of [commands.report, commands.status]) {
      deps.seed(layout.reportFile, 'Old report.\n');
      const output = captureSink();
      expect(await runCli([command, '--home', HOME, '--json'], cliDeps, output), output.errors.join('')).toBe(0);
      const report = read(deps, layout.reportFile);
      const document: unknown = JSON.parse(report);
      expect(report, command).not.toContain(ownerLine);
      expect(document, command).not.toHaveProperty('droppedShareLines');
      expect(valueOf(checkReport(document))).toMatchObject({ schema: schemaIds.report, id: 'demo' });
    }
  });

  it('writes and checks the new state ignore rule under the lock before a base or the block', async () => {
    const deps = await editedNode();
    deps.seed(layout.stateGitignoreFile, read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, ''));
    const order: string[] = [];
    const watched = withFsWatch(deps, (method, file) => {
      if (method === 'writeTextAtomic' && file === layout.stateGitignoreFile) order.push('ignore');
      else if (method === 'openChecked' && file === layout.stateGitignoreFile && order.includes('ignore')) order.push('check');
      else if (method === 'writeTextAtomic' && file === basePath(incoming)) order.push('base');
      else if (method === 'writeTextAtomic' && file === layout.claudeMd) order.push('block');
      else return;
      expect(deps.files.has(lock)).toBe(true);
    });
    valueOf(await upgrade(watched));
    expect(order).toEqual(['ignore', 'check', 'base', 'block']);
    expect(read(deps, layout.stateGitignoreFile)).toContain(MERGE_GITIGNORE_LINE);
  });

  it('repairs a base even when its old mode prevents a backup copy', async () => {
    const deps = await editedNode();
    const path = basePath(incoming);
    deps.seed(path, incoming);
    deps.modes.set(path, 0o000);
    const fs = { ...deps.fs, copyTree: async (...args: Parameters<Deps['fs']['copyTree']>) => {
      const [source, , skip] = args;
      if (source === layout.stateDir && !skip.includes(path) && deps.modes.get(path) === 0o000) {
        return failure('cannot copy the old base');
      }
      return deps.fs.copyTree(...args);
    } };
    valueOf(await upgrade({ ...deps, fs }));
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
    expect(read(deps, path)).toBe(incoming);
    expect(deps.modes.get(path)).toBe(0o600);
  });

  it('restores the ignore file if its read-back fails before a merge', async () => {
    const deps = await editedNode();
    const original = read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, '');
    deps.seed(layout.stateGitignoreFile, original);
    const before = baseFiles(deps);
    const watched = { ...deps, fs: { ...deps.fs, openChecked: (file: string, request: Parameters<Deps['fs']['openChecked']>[1]) =>
      file === layout.stateGitignoreFile && read(deps, file).includes(MERGE_GITIGNORE_LINE)
        ? Promise.resolve({ ok: true, value: { state: 'absent' } } as const) : deps.fs.openChecked(file, request) } };
    const error = errorOf(await upgrade(watched));
    expect(error.message).toContain('cannot use .factory/.gitignore');
    expect(error.hint).toContain('factory upgrade');
    expect(read(deps, layout.stateGitignoreFile)).toBe(original);
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(owner);
    expect(baseFiles(deps)).toEqual(before);
  });

  it('refuses a late ignore negation before the backup or a write', async () => {
    const deps = await editedNode();
    const rule = '!**/merge/**';
    const negated = `${read(deps, layout.stateGitignoreFile)}${rule}\n`;
    const result = await upgrade(atLock(deps, () => deps.seed(layout.stateGitignoreFile, negated)));
    const error = errorOf(result);
    expect(exitCodeFor(error)).toBe(4);
    expect(error.message).toBe('.factory/.gitignore has a rule on line 9 that includes the merge folder');
    expect(error.hint).toBe('Remove that line, then run "factory upgrade" again.');
    expect(read(deps, layout.stateGitignoreFile)).toBe(negated);
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(owner);
    expect(deps.files.has(basePath(incoming))).toBe(false);
  });

  it.each([
    ['base write', basePath(incoming)],
    ['coordinator write', layout.claudeMd],
    ['node marker write', layout.nodeJson],
    ['commit', null],
  ] as const)('restores blocks and bases after a failed %s, then merges on retry', async (_kind, targetFile) => {
    const deps = await editedNode();
    const originalIgnore = read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, '');
    deps.seed(layout.stateGitignoreFile, originalIgnore);
    const before = baseFiles(deps);
    const saved = read(deps, layout.claudeMd);
    const marker = read(deps, layout.nodeJson);
    const spec = specWith(incoming, layout, target, blockOf(saved).version + 1);
    const failing = targetFile === null ? {
      ...deps, run: (command: string, args: readonly string[], options: Parameters<Deps['run']>[2]) =>
        args.includes('update-ref') ? Promise.resolve(exited(1, '', 'commit refused')) : deps.run(command, args, options),
    } : withFailingWrites(deps, (file) => {
      if (file !== targetFile) return false;
      if (file === layout.nodeJson) expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
      if (file !== basePath(incoming)) expect(read(deps, basePath(incoming))).toBe(incoming);
      return true;
    });
    const error = errorOf(await upgrade(failing, spec));
    expect(error.message).toContain(targetFile === null ? 'cannot advance the state commit' : 'disk full');
    expect(JSON.stringify(error)).not.toMatch(/Local note|after update/);
    expect(read(deps, layout.claudeMd)).toBe(saved);
    expect(read(deps, layout.nodeJson)).toBe(marker);
    expect(read(deps, layout.stateGitignoreFile)).toBe(originalIgnore);
    expect(baseFiles(deps)).toEqual(before);
    expect(read(deps, join(layout.backupsDir, '2030-01-02T03-04-05-678Z-block-coordinator.md'))).toBe(`${owner}\n`);
    const index = deps.calls.filter(({ args, stateRepo }) => args[1] === layout.stateDir && args.includes('update-index') && stateRepo?.indexFile === undefined);
    expect(index).toHaveLength(targetFile === null ? 2 : 0);

    const retry = { ...deps, now: () => new Date(deps.now().getTime() + 1_000) };
    valueOf(await upgrade(retry, spec));
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
  });

  it('keeps a later factory marker and rolls back the merge if the marker changes after the backup', async () => {
    const deps = await editedNode();
    const saved = read(deps, layout.claudeMd);
    const spec = specWith(incoming, layout, target, blockOf(saved).version + 1);
    const later = `${read(deps, layout.nodeJson)}\n`;
    const watched = withFsWatch(deps, (method, file) => {
      if (method === 'writeTextAtomic' && file === basePath(incoming)) deps.seed(layout.nodeJson, later);
    });
    const error = errorOf(await upgrade(watched, spec));
    expect(error.message).toContain('.factory/node.json (your edit stays)');
    expect(error.hint).toMatch(/run "factory upgrade" again\./i);
    expect(read(deps, layout.nodeJson)).toBe(later);
    expect(read(deps, layout.claudeMd)).toBe(saved);
    expect(deps.files.has(basePath(incoming))).toBe(false);
  });

  it('keeps the next merge possible after a commit failure and a late owner edit', async () => {
    const deps = await editedNode();
    const saved = read(deps, layout.claudeMd);
    const version = blockOf(saved).version + 1;
    const later = merged.replace('Local note for this node.', 'Later owner note.');
    const broken = { ...deps, run: (command: string, args: readonly string[], options: Parameters<Deps['run']>[2]) => {
      if (!args.includes('update-ref')) return deps.run(command, args, options);
      expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
      seedBlock(deps, layout.claudeMd, target, incoming, later, version);
      return Promise.resolve(exited(1, '', 'commit refused'));
    } };
    const error = errorOf(await upgrade(broken, specWith(incoming, layout, target, version)));
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(later);
    expect(deps.files.get(basePath(incoming))).toBe(incoming);
    expect(error.message).toContain('coordinator/CLAUDE.md (changed; your edit stays)');
    expect(error.message).toContain(`Block coordinator has version ${version}, but .factory/node.json records version ${version - 1}.`);
    expect(error.message).toContain('Backup .factory/backups/2030-01-02T03-04-05-678Z holds');
    expect(error.hint).toContain('Do not commit yet.');
    expect(error.message).not.toContain('Restore it from');

    const next = incoming.replace('after update', 'after the next update');
    const retry = { ...deps, now: () => new Date(deps.now().getTime() + 1_000) };
    const output = valueOf(await upgrade(retry, specWith(next, layout, target, version)));
    expect(output.json?.['blocks']).toContainEqual({ name: target, action: 'merge', from: version, to: version, renamedFrom: null });
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(later.replace('after update', 'after the next update'));
  });

  it('keeps later edits to a merged block and a new base if a state write fails', async () => {
    const deps = await editedNode();
    const saved = read(deps, layout.claudeMd);
    const spec = specWith(incoming, layout, target, blockOf(saved).version + 1);
    const later = 'Later text.';
    const failing = withFailingWrites(deps, (file) => {
      if (file !== layout.nodeJson) return false;
      expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
      expect(read(deps, basePath(incoming))).toBe(incoming);
      deps.seed(layout.claudeMd, later);
      deps.seed(basePath(incoming), later);
      return true;
    });
    const error = errorOf(await upgrade(failing, spec));
    expect(error.message).toContain('coordinator/CLAUDE.md (changed; your edit stays)');
    expect(error.hint).toContain('Do not commit yet.');
    expect(error.message).toContain('Backup .factory/backups/2030-01-02T03-04-05-678Z holds');
    expect(error.message).not.toContain(later);
    expect(read(deps, layout.claudeMd)).toBe(later);
    expect(read(deps, basePath(incoming))).toBe(later);
  });

  it('prunes only old hash files after the write and keeps the old base in the full backup', async () => {
    const deps = await editedNode();
    const ignored = join(layout.mergeBasesDir, 'notes');
    const directory = basePath('a folder, not a base');
    deps.seed(ignored, 'Keep this file.');
    deps.seedDir(directory);
    const current = blockOf(read(deps, layout.claudeMd), blockNames.context);
    const removed: string[] = [];
    const watched = withFsWatch(deps, (method, file) => {
      if (!['remove', 'removeFile'].includes(method) || !file.startsWith(`${layout.mergeBasesDir}/`)) return;
      expect(deps.files.has(lock)).toBe(true);
      expect(blockOf(read(deps, layout.claudeMd)).sha).toBe(sha256Hex(incoming));
      removed.push(file);
    });
    const result = valueOf(await upgrade(watched));
    const backup = result.json?.['backup'];
    expect(typeof backup).toBe('string');
    expect(read(deps, join(HOME, String(backup), '.factory/merge/bases', sha256Hex(base)))).toBe(base);
    expect(removed).toContain(basePath(base));
    expect(deps.files.has(basePath(base))).toBe(false);
    expect(read(deps, join(layout.mergeBasesDir, current.sha))).toBe(current.body);
    expect(deps.files.has(basePath(incoming))).toBe(true);
    expect(deps.dirs.has(directory)).toBe(true);
    expect(read(deps, ignored)).toBe('Keep this file.');
  });

  it('reports a prune failure after a successful commit without rollback', async () => {
    const deps = await editedNode();
    deps.seed(layout.stateGitignoreFile, read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, ''));
    const watched = withFailingRemoves(deps, (file) => {
      if (file !== basePath(base)) return false;
      expect(deps.files.has(lock)).toBe(true);
      expect(deps.calls.some(({ args }) => args.includes('chore: upgrade the state'))).toBe(true);
      return true;
    });
    const output = valueOf(await upgrade(watched));
    expect(output.json).toMatchObject({ committed: true });
    expect(output.warnings).toContainEqual(expect.stringMatching(/old merge bases.*could not be removed/i));
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
    expect(deps.files.has(basePath(base))).toBe(true);
  });

  it('keeps all bases when the prune cannot read a current block file', async () => {
    const deps = await editedNode();
    const watched = { ...deps, fs: { ...deps.fs, openChecked: (file: string, request: Parameters<Deps['fs']['openChecked']>[1]) =>
      file === layout.claudeMd && blockOf(read(deps, file)).sha === sha256Hex(incoming)
        ? Promise.resolve(failure('read fault')) : deps.fs.openChecked(file, request) } };
    const output = valueOf(await upgrade(watched));
    expect(output.warnings).toContainEqual(expect.stringMatching(/old merge bases.*could not be removed/i));
    expect(deps.files.has(basePath(base))).toBe(true);
    expect(deps.files.has(basePath(incoming))).toBe(true);
  });

  it('leaves the store intact when its entry count exceeds the prune limit', async () => {
    const deps = await editedNode();
    const watched = { ...deps, fs: { ...deps.fs, listLimited: async (file: string, limit: number) => {
      if (file !== layout.mergeBasesDir) return deps.fs.listLimited(file, limit);
      expect(limit).toBeLessThan(1_000);
      return ok([sha256Hex(base), ...Array.from({ length: limit - 1 }, (_, index) => sha256Hex(`entry ${index}`))]);
    } } };
    const output = valueOf(await upgrade(watched));
    expect(output.warnings).toContainEqual(expect.stringContaining('prune limit'));
    expect(read(deps, basePath(base))).toBe(base);
    expect(read(deps, basePath(incoming))).toBe(incoming);
  });

  it('keeps the base that a start render adds before upgrade takes the lock', async () => {
    const deps = await editedNode();
    const config = valueOf(await loadConfig(deps, HOME));
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval, {}))
      .filter(({ name }) => name === blockNames.context).map((template) => ({ ...template, body: `${template.body}\nStart render line.` }));
    const changes = (await inspectBlocks(deps, HOME, templates)).map((status) => planBlock(status, false)).filter(isChange);
    const watched = { ...deps, fs: { ...deps.fs, writeTextExclusive: async (file: string, text: string, mode: number) => {
      if (file === lock) expect(valueOf(await writeBlockPlans(deps, HOME, changes, commands.start))).toBe(true);
      return deps.fs.writeTextExclusive(file, text, mode);
    } } };
    valueOf(await upgrade(watched));
    const kept = blockOf(read(deps, layout.claudeMd), blockNames.context);
    expect(kept.body).toContain('Start render line.');
    expect(read(deps, join(layout.mergeBasesDir, kept.sha))).toBe(kept.body);
    expect(deps.files.has(basePath(base))).toBe(false);
  });

  it('rejects a start render planned before upgrade merges the same block', async () => {
    const deps = await editedNode();
    seedBlock(deps, layout.claudeMd, target, base, base);
    const config = valueOf(await loadConfig(deps, HOME));
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval, {}))
      .filter(({ name }) => name === target);
    const changes = (await inspectBlocks(deps, HOME, templates)).map((status) => planBlock(status, false)).filter(isChange);
    expect(changes).toHaveLength(1);
    seedBlock(deps, layout.claudeMd, target, base, owner);
    valueOf(await upgrade(deps));
    const before = new Map(deps.files);
    const stale = await writeBlockPlans(deps, HOME, changes, commands.start);
    expect(stale).toMatchObject({ ok: false, error: { message: 'coordinator/CLAUDE.md changed during the run', hint: 'Run "factory start" again.' } });
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
    expect(deps.files).toEqual(before);
  });

  it('keeps the exact owner text through a merge, start and the next upgrade', async () => {
    const deps = await makeNode();
    const original = blockOf(read(deps, layout.claudeMd));
    const first = `${original.body}\n\nPackage note.`;
    const local = 'Local note.\n\n';
    const expectRole = (body: string, rendered: string) => {
      const block = blockOf(read(deps, layout.claudeMd));
      expect(block.body).toBe(body);
      expect(block.sha).toBe(sha256Hex(rendered));
    };
    seedBlock(deps, layout.claudeMd, target, original.body, `${local}${original.body}`);
    valueOf(await upgrade(deps, specWith(first)));
    expectRole(`${local}${first}`, first);

    const config = await configureGuards(deps, [guardIds.resumeRoutines]);
    const { handler } = tmuxHandler({ sessions: { demo: HOME } });
    const startDeps = { ...deps, env: { ...deps.env, PATH: '/bin' }, run: (...args: Parameters<Deps['run']>) =>
      args[0] === 'tmux' ? Promise.resolve(handler({ command: args[0], args: args[1], cwd: args[2]?.cwd })) : deps.run(...args) };
    for (const tool of ['tmux', 'claude']) deps.seed(`/bin/${tool}`, '');
    expect(valueOf(await runStart(startDeps, { home: HOME, dryRun: false, yes: true })).failed).toBe(false);
    expect(deps.warned).toContain('The block coordinator was edited, so it stays. Run "factory upgrade" to check for updates.');
    expectRole(`${local}${first}`, first);

    const second = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval,
      { ...allOn, [guardIds.resumeRoutines]: 'off' })).find(({ name }) => name === target);
    if (second === undefined) throw new Error('coordinator template is absent');
    const nextDay = { ...deps, now: () => new Date(deps.now().getTime() + 60_000) };
    valueOf(await upgrade(nextDay, currentSpec));
    expectRole(`${local}${second.body}`, second.body);
  });

  it.each(['saved', 'owner commit', 'filter', 'block ref refused', 'files stay', 'part'] as const)('renders after a new ignore rule: %s', async (outcome) => {
    const deps = await makeNode();
    const worker = read(deps, layout.workerMd);
    const ignore = read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, '');
    deps.seed(layout.stateGitignoreFile, ignore);
    const git = gitHandler({ repos: { [layout.stateDir]: {} }, saves: { [layout.stateDir]: { files: {
      '.gitignore': ignore, 'roles/worker.md': worker,
    } } } });
    const config = valueOf(await loadConfig(deps, HOME));
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval, {}))
      .filter(({ name }) => name === blockNames.context || name === blockNames.worker)
      .map((template) => ({ ...template, body: `${template.body}\nStart render line.` }));
    const plans = (await inspectBlocks(deps, HOME, templates)).map((status) => planBlock(status, false)).filter(isChange);
    let builds = 0;
    let moved = false;
    const { run, steps } = traceGitLimits(async (command, args, options) => {
      if (args.includes('check-attr') && outcome === 'filter' && options?.input?.includes('roles/worker.md\0')) {
        const answer = noGitFilters(options.input);
        if (answer.ok) return exited(0, answer.value.stdout.replace('roles/worker.md\0filter\0unspecified', 'roles/worker.md\0filter\0driver'));
      }
      if (args.includes('commit-tree') && ++builds === 2 && outcome === 'owner commit') moved = true;
      if (moved && args.includes('rev-parse') && args.at(-1) === 'HEAD') return exited(0, `${'f'.repeat(40)}\n`);
      if ((outcome === 'part' || outcome === 'block ref refused') && builds === 2 && args.includes('update-ref')) {
        if (outcome === 'part') deps.seed(layout.workerMd, 'Owner edit\n');
        return exited(1, '', 'ref refused');
      }
      if (outcome === 'files stay' && builds === 2 && args.includes('update-ref')) {
        moved = true;
        return exited(1, '', 'ref refused');
      }
      return git.handler({ command, args, ...options, cwd: options?.cwd });
    });
    const result = await writeBlockPlans({ ...deps, run }, HOME, plans, commands.start);
    const saved = git.log.saves(layout.stateDir);
    if (outcome === 'filter') {
      expect(result).toMatchObject({ ok: false, error: { kind: 'safety', message: expect.stringContaining('roles/worker.md') } });
      expect(git.log.commands().some((command) => command.startsWith('status '))).toBe(false);
      expect(read(deps, layout.stateGitignoreFile)).toBe(ignore);
      expect(read(deps, layout.workerMd)).toBe(worker);
      return;
    }
    expect(saved?.landedPaths).toEqual(outcome === 'saved' ? [['.gitignore'], ['roles/worker.md']] : [['.gitignore']]);
    if (outcome === 'owner commit') {
      expect(result).toMatchObject({ ok: false, error: { message: 'The last commit of .factory changed before the write.' } });
      expect(read(deps, layout.workerMd)).toBe(worker);
    } else if (outcome === 'block ref refused') {
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('.factory/.gitignore stays.') } });
      if (!result.ok) expect(result.error.message).not.toContain('The files are as they were.');
      expect(read(deps, layout.workerMd)).toBe(worker);
      expect(read(deps, layout.stateGitignoreFile)).not.toBe(ignore);
    } else if (outcome === 'files stay') {
      expect(result).toMatchObject({ ok: false, error: {
        hint: 'In .factory, use "git status", "git diff" and "git diff --cached" to check the files. Commit the files. Then run "factory start" again.',
      } });
      expect(read(deps, layout.workerMd)).not.toBe(worker);
    } else if (outcome === 'part') {
      expect(steps).toHaveLength(44);
      expect(steps.filter((ms) => ms === 15_000)).toHaveLength(7);
      expect(steps.every((ms) => ms === 3_000 || ms === 15_000)).toBe(true);
      expect(steps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(225_000);
      expect(result).toMatchObject({ ok: false, error: { kind: 'failure', message: expect.stringContaining('roles/worker.md') } });
      expectPartSaveOutput(result.ok ? '' : `${result.error.message}\n${result.error.hint ?? ''}`);
      expect(read(deps, layout.workerMd)).toBe('Owner edit\n');
    } else {
      expect(result).toEqual({ ok: true, value: true });
      expect(saved?.commits.get(saved.head ?? '')?.get('roles/worker.md')).toBe(read(deps, layout.workerMd));
    }
  });

  it('never stages a base during init, merge upgrade or a start render', async () => {
    const deps = await editedNode();
    deps.seed(layout.stateGitignoreFile, read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, ''));
    expect(valueOf(await upgrade(deps)).json).toMatchObject({ committed: true });
    const config = valueOf(await loadConfig(deps, HOME));
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, config.core.approval, {}))
      .filter(({ name }) => name === blockNames.context || name === blockNames.worker)
      .map((template) => ({ ...template, body: `${template.body}\nStart render line.` }));
    const plans = (await inspectBlocks(deps, HOME, templates)).map((status) => planBlock(status, false)).filter(isChange);
    const git = gitHandler({ saves: { [layout.stateDir]: {} } });
    const target = { ...deps, run: async (command: string, args: readonly string[], options?: Parameters<Deps['run']>[2]) =>
      git.handler({ command, args, ...options, cwd: options?.cwd }) };
    expect(valueOf(await writeBlockPlans(target, HOME, plans, commands.start))).toBe(true);
    expect(git.log.saves(layout.stateDir)?.landedPaths).toEqual([['roles/worker.md']]);
    const context = blockOf(read(deps, layout.claudeMd), blockNames.context);
    expect(read(deps, basePath(context.body))).toBe(context.body);
    const gitAdds = deps.calls.filter(({ command, args }) => command === 'git' && withoutStateWords(args)[2] === 'add');
    expect(gitAdds).toHaveLength(1);
    expect(gitAdds.flatMap(({ args }) => args).some((arg) => arg.includes('merge/'))).toBe(false);
  });
});
