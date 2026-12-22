import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlocks, renderBlock, replaceBlock, sha256Hex } from '../../src/blocks/managed.js';
import { runCli } from '../../src/cli/run.js';
import { prepareApplyRecord } from '../../src/core/apply-record.js';
import { ownDenyRulesOf } from '../../src/core/claude-settings.js';
import type { Deps } from '../../src/core/deps.js';
import { userFileLockPath } from '../../src/core/private-file.js';
import { effectiveModes } from '../../src/core/owner-record.js';
import { allOn } from '../../src/guards/effective.js';
import { ok } from '../../src/core/result.js';
import { blockNames, env, guardIds, maxFileBytes, mergeLimits, privateFile, stateLock } from '../../src/names.js';
import { MERGE_GITIGNORE_LINE } from '../../src/state/files.js';
import { layoutOf } from '../../src/state/layout.js';
import { blockInputOf, blockTemplatesFor } from '../../src/templates/index.js';
import { mergedPathOf } from '../../src/upgrade/merge-store.js';
import { maxPacketBytes, mergePacketOf, mergePacketSchema } from '../../src/upgrade/packet-data.js';
import { createFakeDeps, exited, withFailingRemoves, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler, withoutStateWords } from '../helpers/git-fake.js';
import { GUARD_STORE, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
import { loadConfig, runInit, runUpgrade } from '../helpers/package-registry.js';
import { seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

const home = '/nodes/demo';
const layout = layoutOf(home);
const name = blockNames.coordinator;
const ownerLine = 'An owner note for this node.';
const newLine = 'A new note for this node.';
const oldBase = 'Earlier package text.';
const command = ['packet', 'apply', name];
const lock = join(layout.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);
const recordStore = '/state/factory/apply-records.json';
const recordText = (records: readonly unknown[]) => JSON.stringify({ schema: 'factory.apply-records/v1', records });
const recordRows = (deps: FakeDeps) => JSON.parse(read(deps, recordStore)).records;
const otherRecord = {
  id: 'f'.repeat(32), at: '2026-01-01T00:00:00.000Z', root: '/nodes/other', target: 'coordinator/CLAUDE.md',
  block: name, from: 1, to: 2, baseHash: null, writtenHash: sha256Hex('Other body.'),
};
const git = gitHandler({ hooksPath: { [layout.stateDir]: `${layout.stateDir}/.git/factory-guard` } });

const valueOf = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const read = (deps: FakeDeps, path: string): string => {
  const text = deps.files.get(path);
  if (text === undefined) throw new Error(`Expected a file at ${path}`);
  return text;
};

const findBlock = (text: string, blockName = name) => {
  const block = valueOf(parseBlocks(text)).find((entry) => entry.name === blockName);
  if (block === undefined) throw new Error(`Expected block ${blockName}`);
  return block;
};

const upgrade = (deps: Deps) => runUpgrade(deps, { home, dryRun: false, overwrite: [], yes: false });
const apply = async (deps: Deps, words: readonly string[] = command) => {
  const sink = captureSink();
  const exit = await runCli(words, deps, sink);
  return { exit, out: sink.out.join(''), err: sink.errors.join('') };
};

interface PacketFixture {
  readonly record?: boolean;
  readonly off?: readonly string[];
  readonly rename?: boolean;
  readonly controlInOwner?: boolean;
  readonly guardConflict?: boolean;
  readonly noStateChange?: boolean;
}

const beforeGuardChange = async (deps: FakeDeps) => {
  const config = valueOf(await loadConfig(deps, home));
  const modes = await effectiveModes(deps, home, config);
  const render = (values: typeof allOn) => blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, modes, values))
    .find((template) => template.name === name)?.body ?? '';
  const off = new Set(render({ ...allOn, [guardIds.taskFiles]: 'off' }).split('\n'));
  const lines = render(allOn).split('\n');
  const line = lines.find((text) => text.trim() !== '' && !off.has(text));
  expect(line).toBeDefined();
  return { line, base: [...lines, oldBase].join('\n'), owner: [...lines.filter((text) => text !== line), oldBase].join('\n') };
};

const packetNode = async ({ record, off = [], rename, controlInOwner, guardConflict, noStateChange }: PacketFixture = {}) => {
  const deps = createFakeDeps({ cwd: home, env: { [env.stateHome]: '/state' }, run: git.handler,
    stdinIsTTY: true, stdoutIsTTY: true, prompt: () => ok('yes') });
  valueOf(await runInit(deps, { home, name: 'demo', layer: '1', yes: true, ownerName: 'Test Owner',
    ownerGithub: undefined, projects: [], recipe: undefined, approval: [] }));
  const original = valueOf(await loadConfig(deps, home));
  if (record === true || off.length > 0) deps.seed(GUARD_STORE, guardStoreText('demo', home, off, deps.now()));
  else if (record === false) deps.files.delete(GUARD_STORE);
  if (off.length > 0 || rename) {
    const config = withGuardsOff(original, off);
    seedConfig(deps, home, rename ? { ...config, core: { ...config.core, node: { ...config.core.node, layer: 2 } } } : config);
  }
  const text = read(deps, layout.claudeMd);
  const before = findBlock(text);
  const packageBefore = guardConflict ? await beforeGuardChange(deps) : null;
  const edit = controlInOwner ? `${ownerLine}\u001b` : ownerLine;
  const initial = packageBefore?.base ?? oldBase;
  const owner = packageBefore?.owner ?? `${before.body}\n${edit}`;
  if (packageBefore !== null) deps.seed(join(layout.mergeBasesDir, sha256Hex(initial)), initial);
  deps.seed(layout.claudeMd, replaceBlock(text, before, valueOf(renderBlock({ ...before, body: owner }, sha256Hex(initial)))));
  const target = rename ? blockNames.manager : name;
  const packetPath = join(layout.mergePacketsDir, `${target}.json`);
  const upgraded = valueOf(await upgrade(deps));
  if (guardConflict) expect(upgraded.warnings).toContainEqual(expect.stringContaining(`on guard ${guardIds.taskFiles}`));
  const packet = mergePacketSchema.parse(JSON.parse(read(deps, packetPath)));
  const draftPath = mergedPathOf(layout, packet);
  const draft = `${packet.incoming}\n${ownerLine}`;
  deps.seed(draftPath, draft);
  if (!noStateChange && !rename) {
    const state = JSON.parse(read(deps, layout.nodeJson));
    deps.seed(layout.nodeJson, JSON.stringify({ ...state, blocks: { ...state.blocks, [target]: packet.binding.to + 1 } }));
  }
  deps.calls.length = 0;
  deps.atomicWrites.length = 0;
  deps.prompts.length = 0;
  return { deps, packet, packetPath, draftPath, draft, target, guardLine: packageBefore?.line };
};

type Fixture = Awaited<ReturnType<typeof packetNode>>;
const afterQuestion = (deps: FakeDeps, action: () => void, answer = 'yes'): Deps => ({
  ...deps, prompt: async (question) => { deps.prompts.push(question); action(); return ok(answer); },
});
const commits = (deps: FakeDeps) => deps.calls.filter(({ args }) => withoutStateWords(args).includes('commit'));
const caseWithFault = async (change: (fixture: Fixture) => void, reason: string, remedy: string) => {
  const f = await packetNode();
  change(f);
  const files = new Map(f.deps.files);
  const result = await apply(f.deps);
  expect(result.exit).not.toBe(0);
  expect(result.err).toContain(reason);
  expect(result.err).toContain(remedy);
  expect(f.deps.prompts).toEqual([]);
  expect(f.deps.files).toEqual(files);
};

const watchPrivateReads = (f: Fixture, deps: Deps) => {
  const readPaths: string[] = [];
  const watched = withFsWatch(deps, (method, path) => {
    if ((path === f.packetPath || path === f.draftPath || path.startsWith(`${layout.mergeClosingDir}/`)) &&
        ['openChecked', 'openCheckedCore', 'readText', 'readTextLimited', 'digestFile'].includes(method)) readPaths.push(path);
  });
  return { watched, readPaths };
};

const changePrefix = async (deps: FakeDeps) => {
  const config = valueOf(await loadConfig(deps, home));
  seedConfig(deps, home, { ...config, core: { ...config.core, owner: { ...config.core.owner, prefix: 'Note for {owner}' } } });
};

const changeGuard = (deps: FakeDeps) => deps.seed(GUARD_STORE, guardStoreText('demo', home, [], deps.now()));

const replaceOnRename = (f: Fixture, path: string): Deps => ({ ...f.deps, fs: { ...f.deps.fs,
  rename: async (from, to) => {
    if (from === path) f.deps.seed(path, read(f.deps, path));
    return f.deps.fs.rename(from, to);
  },
} });

describe('packet apply', () => {
  it('runs the exact command and uses the draft path from the packet', async () => {
    const { deps, packet, draftPath, draft } = await packetNode();
    const words = /"(factory [^"]+)"/.exec(packet.howTo)?.[1]?.split(' ');
    if (words === undefined) throw new Error('The packet does not name a command');
    expect(packet.howTo).toContain(draftPath.slice(home.length + 1));
    expect(await apply(deps, words.slice(1))).toMatchObject({ exit: 0, out: expect.stringContaining('Applied') });
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
  });

  it.each([false, true])('refuses inside a session (dry run: %s)', async (dryRun) => {
    const { deps } = await packetNode();
    const result = await apply({ ...deps, env: { ...deps.env, [env.session]: 'yes' } }, [...command, ...(dryRun ? ['--dry-run'] : [])]);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(`Run "factory ${command.join(' ')}" in a terminal window outside`) });
    expect(deps.atomicWrites).toEqual([]);
  });

  it.each(['stdinIsTTY', 'stdoutIsTTY'] as const)('requires a terminal on %s', async (stream) => {
    const { deps } = await packetNode();
    const result = await apply({ ...deps, [stream]: false });
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('needs a terminal window') });
    expect(result.err).toContain('factory packet apply coordinator');
    expect(deps.atomicWrites).toEqual([]);
  });

  it('rejects the yes flag in the parser', async () => {
    const { deps } = await packetNode();
    expect(await apply(deps, [...command, '--yes'])).toMatchObject({ exit: 2, err: expect.stringContaining('--yes') });
    expect(deps.prompts).toEqual([]);
  });

  it.each(['', 'no', 'maybe'])('keeps all files for answer %j', async (answer) => {
    const { deps } = await packetNode();
    const files = new Map(deps.files);
    expect(await apply(afterQuestion(deps, () => undefined, answer))).toMatchObject({ exit: 0, out: expect.stringContaining('Nothing changed') });
    expect(deps.prompts[0]).toContain('[y/N]');
    expect(deps.files).toEqual(files);
  });

  it.each([true, false])('shows the planned change with no question or write (terminal: %s)', async (terminal) => {
    const { deps, draftPath, draft } = await packetNode();
    deps.seed(draftPath, `${draft}\n${newLine}`);
    const files = new Map(deps.files);
    const result = await apply({ ...deps, stdoutIsTTY: terminal, stdinIsTTY: false }, [...command, '--dry-run']);
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining('Would apply') });
    expect(result.out.includes(newLine)).toBe(terminal);
    expect(result.out).toContain('1 new line');
    expect(deps.prompts).toEqual([]);
    expect(deps.files).toEqual(files);
  });

  it('checks the session, terminal and answer with both guards off', async () => {
    const { deps } = await packetNode({ off: [guardIds.sessionChecks, guardIds.setupText] });
    const inside = { ...deps, env: { ...deps.env, [env.session]: 'yes' } };
    expect(await apply(inside)).toMatchObject({ exit: 4, err: expect.stringContaining('outside') });
    expect(await apply({ ...deps, stdinIsTTY: false })).toMatchObject({ exit: 4, err: expect.stringContaining('terminal') });
    await apply(afterQuestion(deps, () => undefined, 'no'));
    expect(deps.prompts[0]).toContain('[y/N]');
    expect(deps.atomicWrites).toEqual([]);
  });

  it.each(Object.entries({ file: 'other', block: 'other', template: 'context', from: 71, to: 72,
    markerHash: '0'.repeat(64), baseHash: '0'.repeat(64), ownerHash: '0'.repeat(64),
    newHash: '0'.repeat(64), inputHash: '0'.repeat(64) }))('refuses a change to packet binding %s', async (field, value) => {
    await caseWithFault(({ deps, packetPath, packet, draft }) => {
      const changed = mergePacketOf({ ...packet.binding, [field]: value }, packet.base, packet.owner, packet.incoming, packet.diff);
      deps.seed(packetPath, JSON.stringify(changed));
      deps.seed(mergedPathOf(layout, changed), draft);
    }, field === 'file' || field === 'template' ? 'not valid' : 'stale', 'factory upgrade');
  });

  it('ignores changed packet body and diff and renders the package text itself', async () => {
    const { deps, packet, packetPath, draft } = await packetNode();
    deps.seed(packetPath, JSON.stringify({ ...packet, incoming: 'A fake package line.', diff: [] }));
    expect(await apply(deps)).toMatchObject({ exit: 0 });
    expect(findBlock(read(deps, layout.claudeMd))).toMatchObject({ body: draft, sha: packet.binding.newHash });
  });

  it.each(['guard values', 'node config', 'owner body', 'owner prefix', 'guard record added', 'guard record removed'])(
    'refuses a stale packet after a change to %s', async (part) => {
      const f = await packetNode({ record: part === 'guard record removed' });
      const { deps } = f;
      const config = valueOf(await loadConfig(deps, home));
      if (part === 'guard values') {
        seedConfig(deps, home, withGuardsOff(config, [guardIds.taskFiles]));
        deps.seed(GUARD_STORE, guardStoreText('demo', home, [guardIds.taskFiles], deps.now()));
      }
      if (part === 'node config') seedConfig(deps, home, { ...config, core: { ...config.core, session: { ...config.core.session,
        idle_compaction: !config.core.session.idle_compaction } } });
      if (part === 'owner body') deps.seed(layout.claudeMd, read(deps, layout.claudeMd).replace(ownerLine, newLine));
      if (part === 'owner prefix') await changePrefix(deps);
      if (part === 'guard record added') changeGuard(deps);
      if (part === 'guard record removed') deps.files.delete(GUARD_STORE);
      expect(await apply(deps)).toMatchObject({ exit: 4, err: expect.stringContaining('stale') });
      expect((await apply(deps)).err).toContain('factory upgrade');
      expect(deps.atomicWrites).toEqual([]);
      expect(deps.prompts).toEqual([]);
    });

  it.each(['link', 'owner', 'mode', 'size', 'UTF-8'])('refuses a draft with a bad %s', async (fault) => {
    const f = await packetNode();
    const { deps, draftPath } = f;
    const source: Deps = fault === 'link' ? { ...deps, fs: { ...deps.fs, openChecked: async (path, request) =>
      path === draftPath ? ok({ state: 'link' } as const) : deps.fs.openChecked(path, request) } } : deps;
    if (fault === 'owner') deps.owners.set(draftPath, 99);
    if (fault === 'mode') deps.modes.set(draftPath, 0o620);
    if (fault === 'size') deps.seed(draftPath, 'a'.repeat(mergeLimits.maxBytes + 1));
    if (fault === 'UTF-8') deps.invalidUtf8.add(draftPath);
    const result = await apply(source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(basename(draftPath)) });
    expect(result.err).toContain('factory packet apply coordinator');
    expect(deps.prompts).toEqual([]);
    expect(deps.atomicWrites).toEqual([]);
  });

  it.each(['JSON', 'unknown key', 'link', 'size'])('refuses a packet with a bad %s', async (fault) => {
    const { deps, packet, packetPath } = await packetNode();
    const source: Deps = fault === 'link' ? { ...deps, fs: { ...deps.fs, openChecked: async (path, request) =>
      path === packetPath ? ok({ state: 'link' } as const) : deps.fs.openChecked(path, request) } } : deps;
    if (fault === 'JSON') deps.seed(packetPath, '{');
    if (fault === 'unknown key') deps.seed(packetPath, JSON.stringify({ ...packet, extra: true }));
    if (fault === 'size') deps.seed(packetPath, ' '.repeat(maxPacketBytes + 1));
    const result = await apply(source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(basename(packetPath)) });
    expect(result.err).toContain('factory upgrade');
    expect(deps.prompts).toEqual([]);
    expect(deps.atomicWrites).toEqual([]);
  });

  it('shows the ordered diff with escapes and counts lines of new text before the question', async () => {
    const { deps, draftPath, draft } = await packetNode({ controlInOwner: true });
    deps.seed(draftPath, `${draft.replace(ownerLine, newLine)}\n${newLine}`);
    await apply(afterQuestion(deps, () => undefined, 'no'));
    const prompt = deps.prompts[0] ?? '';
    expect(prompt).toMatch(/- An owner note for this node\.\\x1b\n.*\+.*A new note for this node\./i);
    expect(prompt.match(/^\+.*\[new\].*A new note for this node\./gm)).toHaveLength(2);
    expect(prompt).toMatch(/2 new lines[\s\S]*\[y\/N\]/);
    expect(prompt).not.toContain('\u001b');
  });

  it('refuses a new at-sign line and gives its line number', async () => {
    await caseWithFault(({ deps, draftPath, draft }) => deps.seed(draftPath, `${draft}\n@other.md`),
      'starts with @', 'factory packet apply coordinator');
  });

  it('refuses an oversized review without text or a question', async () => {
    const f = await packetNode();
    const draft = `${f.draft}\n${Array.from({ length: 40 }, () => 'z'.repeat(1_200)).join('\n')}`;
    f.deps.seed(f.draftPath, draft);
    const result = await apply(f.deps);
    expect(result.err).toContain('display limit');
    expect(result.err).toContain('cat --');
    expect(result.err).toContain(sha256Hex(draft));
    expect(result.err).toContain('factory packet apply coordinator');
    expect(result.err + result.out).not.toContain(ownerLine);
    expect(f.deps.prompts).toEqual([]);
  });

  describe.each([false, true])('with setup-text guard off: %s', (off) => {
    it.each(['<!-- factory:begin bad v1 sha=0 -->', '\u0000', '\u200b'])('refuses non-body text %j', async (extra) => {
      const { deps, draftPath, draft } = await packetNode({ off: off ? [guardIds.setupText] : [] });
      deps.seed(draftPath, `${draft}\n${extra}`);
      expect(await apply(deps)).toMatchObject({ exit: 4, err: expect.stringContaining('factory packet apply coordinator') });
      expect(deps.prompts).toEqual([]);
      expect(deps.atomicWrites).toEqual([]);
    });
  });

  it.each([true, false])('requires the on guard line (guard record: %s)', async (record) => {
    const { deps, draftPath, draft, guardLine } = await packetNode({ record, guardConflict: true });
    expect(deps.files.has(GUARD_STORE)).toBe(record);
    const guard = guardIds.taskFiles;
    deps.seed(draftPath, draft.split('\n').filter((line) => line !== guardLine).join('\n'));
    const files = new Map(deps.files);
    const result = await apply(deps);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(`lacks the text of the on guard ${guard}`) });
    expect(result.err).toContain('Put the guard text back');
    expect(result.err).toContain('factory upgrade');
    expect(deps.files).toEqual(files);
    deps.seed(draftPath, draft);
    expect(await apply(deps)).toMatchObject({ exit: 0, out: expect.stringContaining('Applied') });
  });

  it.each([false, true])('refuses a safety target (safety guard off: %s)', async (off) => {
    const { deps } = await packetNode({ off: off ? [guardIds.safetyBlock] : [] });
    const result = await apply(deps, ['packet', 'apply', blockNames.safety]);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('safety block') });
    expect(deps.atomicWrites).toEqual([]);
  });

  it.each([blockNames.setup, blockNames.worker, 'unknown'])('refuses the target %s with a usage error', async (block) => {
    const { deps } = await packetNode();
    expect(await apply(deps, ['packet', 'apply', block])).toMatchObject({ exit: 2, err: expect.stringContaining('packet target') });
  });

  it.each(['file', 'config', 'guards'])('checks the %s again under the lock after yes', async (part) => {
    const { deps } = await packetNode();
    if (part === 'config') {
      deps.seed(lock, 'held');
    }
    let waited = false;
    const source = withFsWatch(afterQuestion(deps, () => {
      if (part === 'file') deps.seed(layout.claudeMd, read(deps, layout.claudeMd).replace(ownerLine, newLine));
      if (part === 'guards') changeGuard(deps);
    }), (method, path) => {
      if (part !== 'config' || method !== 'writeTextExclusive' || path !== lock) return;
      if (waited) {
        deps.files.delete(lock);
        deps.seed(layout.localConfigFile, read(deps, layout.localConfigFile).replace(/^  prefix:.*$/m, '  prefix: "Note for {owner}"'));
      }
      waited = true;
    });
    expect(await apply(source)).toMatchObject({ exit: 4, err: expect.stringContaining('stale') });
    expect(deps.atomicWrites).toEqual([]);
    expect(deps.prompts).toHaveLength(1);
    expect(deps.sleeps.length > 0).toBe(part === 'config');
  });

  it('saves only apply metadata after the packet closes and before the state commit', async () => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode({ guardConflict: true, record: true });
    const source = { ...deps, run: (...args: Parameters<Deps['run']>) => {
      if (withoutStateWords(args[1]).includes('commit')) {
        expect(deps.files.has(packetPath) || deps.files.has(draftPath)).toBe(false);
        expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
        expect(deps.files.get(recordStore)).toContain(home);
      }
      return deps.run(...args);
    } };
    expect(await apply(afterQuestion(source, () => deps.advance(1000)))).toMatchObject({ exit: 0 });
    expect(recordRows(deps)).toEqual([{
      id: expect.stringMatching(/^[0-9a-f]{32}$/), at: deps.now().toISOString(), root: home, target: packet.binding.file,
      block: name, from: packet.binding.from, to: packet.binding.to, baseHash: packet.binding.baseHash,
      writtenHash: sha256Hex(draft),
    }]);
  });

  it('denies session edits of the apply record outside the node', async () => {
    const { deps } = await packetNode();
    expect(valueOf(await ownDenyRulesOf(deps, home, layout.coordinatorDir)).rules).toContain(`Edit(/${recordStore})`);
  });

  it('refuses an apply record store inside the node and writes nothing', async () => {
    const { deps } = await packetNode();
    const input = { block: name, from: 1, to: 2, baseHash: null, writtenHash: sha256Hex('Body.') };
    expect(await prepareApplyRecord(deps, home, input)).toMatchObject({ ok: true, value: { path: recordStore } });
    const files = new Map(deps.files);
    const inside = { ...deps, env: { ...deps.env, [env.stateHome]: home } };
    const result = await prepareApplyRecord(inside, home, input);
    expect(result).toMatchObject({ ok: false, error: { kind: 'safety',
      message: expect.stringContaining(`${home}/factory/apply-records.json is inside the factory folder`),
      hint: expect.stringContaining(`Set ${env.stateHome} to an absolute folder outside`) } });
    expect(deps.files).toEqual(files);
  });

  const storedRecords = (count: number) => Array.from({ length: count }, (_, i) => ({ ...otherRecord, id: `f${i.toString(16).padStart(31, '0')}` }));

  it.each([
    ['invalid', recordText([{ ...otherRecord, at: 'not a date' }]), 'the store does not have valid apply records'],
    ['full', recordText(storedRecords(200)), 'the store can hold only 200 records'],
    ['oversized', recordText([otherRecord]).padEnd(maxFileBytes + 1), `cannot read ${recordStore}: larger than ${maxFileBytes} bytes`],
  ])('refuses an %s apply record store before the question', async (_, store, reason) => {
    await caseWithFault(({ deps }) => deps.seed(recordStore, store), `${recordStore} cannot be used: ${reason}`, 'move the file away');
  });

  it('uses the last free place of the store and drops no old record', async () => {
    const { deps } = await packetNode();
    deps.seed(recordStore, recordText(storedRecords(199)));
    expect(await apply(deps)).toMatchObject({ exit: 0 });
    expect(recordRows(deps)).toEqual([...storedRecords(199), expect.objectContaining({ root: home })]);
  });

  it('restores files and makes no commit when the apply record cannot be saved', async () => {
    const { deps, packet, packetPath, draftPath } = await packetNode();
    const basePath = join(layout.mergeBasesDir, packet.binding.newHash);
    deps.files.delete(basePath);
    const before = new Map(deps.files);
    const result = await apply(withFailingWrites(deps, (path) => path === recordStore));
    expect(result.err).toContain(`${recordStore} cannot be used`);
    expect(result.err).toContain('disk full');
    expect(result.err).toContain('The backup is in');
    expect(commits(deps)).toEqual([]);
    for (const path of [layout.nodeJson, layout.claudeMd, packetPath, draftPath, basePath, recordStore]) {
      expect(deps.files.get(path)).toBe(before.get(path));
    }
  });

  it('keeps both packets if rollback finds a new packet at the old path', async () => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    const closedPath = join(layout.mergeClosingDir, `${packet.id}.json`);
    const before = read(deps, packetPath);
    const result = await apply(withFailingWrites(deps, (path) => {
      if (path !== recordStore) return false;
      deps.seed(packetPath, 'A later packet.');
      return true;
    }));
    expect(result.err).toContain('disk full');
    expect(result.err).toContain(packetPath.slice(home.length + 1));
    expect(result.err).toContain(closedPath.slice(home.length + 1));
    expect(deps.files.get(packetPath)).toBe('A later packet.');
    expect(deps.files.get(closedPath)).toBe(before);
    expect(deps.files.get(draftPath)).toBe(draft);
  });

  it('applies with a warning when the saved record lock stays', async () => {
    const { deps } = await packetNode();
    const recordLock = userFileLockPath(recordStore);
    const result = await apply(withFailingRemoves(deps, (path) => path === recordLock));
    expect(result.exit).toBe(0);
    expect(result.out).toContain(`cannot remove the lock file ${recordLock}`);
    expect(recordRows(deps)).toHaveLength(1);
    expect(commits(deps)).toHaveLength(1);
  });

  it.each([false, true])('calls no removed apply record saved after a failed commit (lock of the removal stays: %s)', async (stays) => {
    const { deps } = await packetNode();
    deps.seed(recordStore, recordText([otherRecord]));
    const recordLock = userFileLockPath(recordStore);
    let attempted = false;
    const source = withFailingRemoves({ ...deps, run: (tool, args, options) => {
      const words = withoutStateWords(args);
      if (words.includes('commit')) {
        attempted = true;
        deps.advance(privateFile.lockStaleMs + 1);
        return Promise.resolve(exited(1, '', 'commit error'));
      }
      return words.includes('HEAD') && words.includes('rev-parse') ? Promise.resolve(exited(0, 'a'.repeat(40))) : deps.run(tool, args, options);
    } }, (path) => path === recordLock && (!attempted || (stays && recordRows(deps).length === 1)));
    const result = await apply(source);
    expect(result.exit).not.toBe(0);
    expect(recordRows(deps)).toEqual([otherRecord]);
    expect(result.err).not.toContain('The apply record: the change is saved');
    expect(result.err.includes('The removal of the apply record: the change is saved')).toBe(stays);
  });

  it('refuses a draft that would make the coordinator file too large', async () => {
    const { deps, draftPath, packet } = await packetNode();
    const original = read(deps, layout.claudeMd);
    deps.seed(layout.claudeMd, `${original}${' '.repeat(maxFileBytes - Buffer.byteLength(original))}`);
    deps.seed(draftPath, packet.owner);
    const files = new Map(deps.files);
    expect(await apply(deps, [...command, '--dry-run'])).toMatchObject({ exit: 0 });
    deps.seed(draftPath, `${packet.owner}\n${newLine}`);
    files.set(draftPath, read(deps, draftPath));
    const result = await apply(deps);
    expect(result.err).toContain(`larger than ${maxFileBytes} bytes`);
    expect(result.err).toContain('factory packet apply coordinator');
    expect(deps.prompts).toEqual([]);
    expect(deps.files).toEqual(files);
  });

  it.each(['write', 'none', 'made', 'unknown', 'remove-fails'])('keeps a backup and handles the %s outcome', async (outcome) => {
    const f = await packetNode();
    const { deps, draft, packet, packetPath, draftPath } = f;
    deps.files.delete(join(layout.mergeBasesDir, packet.binding.newHash));
    deps.seed(recordStore, recordText([otherRecord]));
    const before = new Map(deps.files);
    let attempted = false;
    const source: Deps = outcome === 'write' ? withFailingWrites(deps, (path) => path === layout.claudeMd) : {
      ...deps, run: (tool, args, options) => {
        const words = withoutStateWords(args);
        if (words.includes('commit')) {
          expect(deps.files.get(recordStore)).toContain(home);
          attempted = true;
          return Promise.resolve(exited(1, '', 'commit error'));
        }
        if (words.includes('HEAD') && words.includes('rev-parse')) {
          return Promise.resolve(attempted && outcome === 'unknown' ? exited(128, '', 'bad HEAD') :
            exited(0, attempted && outcome === 'made' ? 'b'.repeat(40) : 'a'.repeat(40)));
        }
        return deps.run(tool, args, options);
      },
    };
    const result = await apply(outcome === 'remove-fails' ? withFailingWrites(source, (path, n) => path === recordStore && n === 2) : source);
    const backup = [...deps.files.keys()].find((path) => path.startsWith(`${layout.backupsDir}/`) && path.endsWith(`-block-${name}.md`));
    expect(backup).toBeDefined();
    expect(read(deps, backup ?? '')).toBe(`${packet.owner}\n`);
    expect(result.err + result.out).toContain(basename(backup ?? ''));
    if (outcome === 'write' || outcome === 'none' || outcome === 'remove-fails') {
      expect(result.exit).not.toBe(0);
      expect(deps.files.get(layout.claudeMd)).toBe(before.get(layout.claudeMd));
      expect(deps.files.get(layout.nodeJson)).toBe(before.get(layout.nodeJson));
      expect(deps.files.get(packetPath)).toBe(before.get(packetPath));
      expect(deps.files.get(draftPath)).toBe(draft);
      expect(deps.files.has(join(layout.mergeBasesDir, packet.binding.newHash))).toBe(false);
      expect(recordRows(deps)).toEqual(outcome === 'remove-fails' ? [otherRecord, expect.objectContaining({ root: home })] : [otherRecord]);
      if (outcome !== 'write') {
        expect(deps.calls.map(({ args }) => withoutStateWords(args).slice(2).join(' '))).toContain('reset -q -- node.json');
      }
      if (outcome === 'remove-fails') expect(result.err).toContain(`Cannot remove this apply record: ${recordStore}`);
    } else {
      expect(deps.files.has(packetPath) || deps.files.has(draftPath)).toBe(false);
      expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
      expect(recordRows(deps)).toEqual([otherRecord, expect.objectContaining({ root: home })]);
      expect(result.err + result.out).toContain('git log -1 --stat');
      expect(result.exit === 0).toBe(outcome === 'made');
    }
  });

  it('backs up the owner body, stores the package base and commits only node state', async () => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    deps.files.delete(join(layout.mergeBasesDir, packet.binding.newHash));
    const moves: string[] = [];
    const result = await apply(withFsWatch(deps, (verb, path) => { if (verb === 'rename') moves.push(path); }));
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining('Applied') });
    expect(findBlock(read(deps, layout.claudeMd))).toMatchObject({ body: draft, sha: packet.binding.newHash });
    expect(read(deps, join(layout.mergeBasesDir, packet.binding.newHash))).toBe(packet.incoming);
    expect(moves).toEqual(expect.arrayContaining([packetPath, draftPath]));
    expect(deps.files.has(packetPath) || deps.files.has(draftPath)).toBe(false);
    expect(commits(deps)).toHaveLength(1);
    expect(withoutStateWords(commits(deps)[0]?.args ?? []).slice(-2)).toEqual(['--', 'node.json']);
  });

  it('makes no commit when the node state stays the same', async () => {
    const { deps } = await packetNode({ noStateChange: true });
    expect(await apply(deps)).toMatchObject({ exit: 0 });
    expect(commits(deps)).toEqual([]);
  });

  it('refuses the old draft after upgrade replaces the packet', async () => {
    const { deps, packet: original, packetPath, draftPath, draft } = await packetNode();
    deps.advance(1_000);
    const config = valueOf(await loadConfig(deps, home));
    seedConfig(deps, home, withGuardsOff(config, [guardIds.taskFiles]));
    deps.seed(GUARD_STORE, guardStoreText('demo', home, [guardIds.taskFiles], deps.now()));
    valueOf(await upgrade(deps));
    const packet = mergePacketSchema.parse(JSON.parse(read(deps, packetPath)));
    expect(packet.binding.newHash).not.toBe(original.binding.newHash);
    expect(mergedPathOf(layout, packet)).not.toBe(draftPath);
    deps.seed(draftPath, draft);
    const result = await apply(deps);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(basename(mergedPathOf(layout, packet))) });
    expect(result.err).toContain('factory packet apply coordinator');
  });

  it('keeps body text out of apply JSON', async () => {
    const { deps, packet, draftPath, draft } = await packetNode();
    deps.seed(draftPath, `${draft}\n${newLine}`);
    const result = await apply(deps, [...command, '--json']);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ schema: 'factory.packet-apply/v1', id: packet.id });
    expect(result.out).not.toContain(ownerLine);
    expect(result.out).not.toContain(newLine);
  });

  const alwaysChecked = ['packet-binding', 'draft-text', 'block-order', 'packet-files'];
  const alwaysText = 'the packet binding, the draft text, the block order, the packet and draft files';
  const repoText = 'the state repo and its Git identity';
  const changesText = 'the staged changes, node.json changes and program keys of the state repo';

  it.each([
    { state: 'with each guard on', fixture: { record: true }, prefix: true,
      ran: ['owner-prefix', 'guard-text', 'state-repo', 'state-changes'],
      texts: ['the owner prefix', 'the required guard text', repoText, changesText], off: [] },
    { state: 'with no prefix record', fixture: { record: true }, prefix: false,
      ran: ['guard-text', 'state-repo', 'state-changes'], texts: ['the required guard text', repoText, changesText], off: [] },
    { state: 'with the safety guard off', fixture: { off: [guardIds.safetyBlock] }, prefix: true,
      ran: ['state-repo', 'state-changes'], texts: [repoText, changesText],
      off: [{ guard: 'safety-block', checks: ['owner-prefix', 'guard-text'], text: 'the owner prefix, the required guard text' }] },
    { state: 'with the safety guard off and no prefix record', fixture: { off: [guardIds.safetyBlock] }, prefix: false,
      ran: ['state-repo', 'state-changes'], texts: [repoText, changesText],
      off: [{ guard: 'safety-block', checks: ['guard-text'], text: 'the required guard text' }] },
    { state: 'with the Git guard off', fixture: { off: [guardIds.gitSafety] }, prefix: true,
      ran: ['owner-prefix', 'guard-text', 'state-repo'], texts: ['the owner prefix', 'the required guard text', repoText],
      off: [{ guard: 'git-safety', checks: ['state-changes'], text: changesText }] },
    { state: 'with the Git guard off and no commit', fixture: { off: [guardIds.gitSafety], noStateChange: true }, prefix: true,
      ran: ['owner-prefix', 'guard-text'], texts: ['the owner prefix', 'the required guard text'], off: [] },
  ])('names the checks that ran and the checks that a guard turned off $state', async ({ fixture, prefix, ran, texts, off }) => {
    const applied = async (words: readonly string[]) => {
      const { deps } = await packetNode(fixture);
      const store = JSON.parse(read(deps, GUARD_STORE));
      const config = valueOf(await loadConfig(deps, home));
      const recorded = prefix ? { hash: sha256Hex(config.core.owner.prefix), at: deps.now().toISOString() } : null;
      deps.seed(GUARD_STORE, JSON.stringify({ ...store, records: [{ ...store.records[0], prefix: recorded }] }));
      const result = await apply(deps, words);
      expect(result.exit, result.err).toBe(0);
      return result.out;
    };
    const lines = (await applied(command)).split('\n').filter((line) => /apply (checked|did not check)/.test(line));
    expect(lines).toEqual([
      `This apply checked: ${[alwaysText, ...texts].join(', ')}.`,
      ...off.map(({ guard, text }) => `The guard ${guard} is off, so this apply did not check: ${text}.`),
    ]);
    expect(JSON.parse(await applied([...command, '--json'])).checks).toEqual({
      ran: [...alwaysChecked, ...ran], off: off.map(({ guard, checks }) => ({ guard, checks })),
    });
  });

  it('writes the bound rename in the file and drops the old name in state', async () => {
    const { deps, target, draft } = await packetNode({ rename: true });
    const before = valueOf(parseBlocks(read(deps, layout.claudeMd))).map((block) => block.name);
    const result = await apply(deps, ['packet', 'apply', target]);
    expect(result.exit, result.err).toBe(0);
    const blocks = valueOf(parseBlocks(read(deps, layout.claudeMd)));
    expect(blocks.map((block) => block.name)).toEqual(before.map((block) => block === name ? target : block));
    expect(blocks.find((block) => block.name === target)?.body).toBe(draft);
    expect(JSON.parse(read(deps, layout.nodeJson)).blocks).not.toHaveProperty(name);
    expect(JSON.parse(read(deps, layout.nodeJson)).blocks).toHaveProperty(target);
  });

  it('rejects a packet when the proposed name also exists elsewhere in the file', async () => {
    const { deps, packet, target } = await packetNode({ rename: true });
    const before = read(deps, layout.claudeMd);
    deps.seed(layout.claudeMd, `${before}\n${valueOf(renderBlock({ name: target, body: packet.incoming, version: packet.binding.to }))}\n`);
    const result = await apply(deps, ['packet', 'apply', target]);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('stale') });
    expect(result.err).toContain('factory upgrade');
    expect(deps.prompts).toEqual([]);
  });

  it.each(['packetPath', 'draftPath'] as const)('does not read or move a replacement at %s after the question', async (key) => {
    const f = await packetNode();
    const path = f[key];
    const { watched, readPaths } = watchPrivateReads(f, afterQuestion(f.deps, () => f.deps.seed(path, read(f.deps, path))));
    const result = await apply(watched);
    expect(result.exit).toBe(key === 'packetPath' ? 4 : 0);
    expect(result.err + result.out).toContain(basename(path));
    expect(result.err + result.out).toContain('changed');
    expect(readPaths).toEqual([f.packetPath, f.draftPath]);
    expect(f.deps.files.has(path)).toBe(true);
    if (key === 'packetPath') expect(f.deps.atomicWrites).toEqual([]);
  });

  it('keeps a late draft replacement and applies only the reviewed text', async () => {
    const f = await packetNode();
    const source = withFsWatch(f.deps, (verb, path) => {
      if (verb === 'writeTextAtomic' && path === layout.claudeMd) f.deps.seed(f.draftPath, newLine);
    });
    const { watched, readPaths } = watchPrivateReads(f, source);
    const result = await apply(watched);
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining(basename(f.draftPath)) });
    expect(read(f.deps, f.draftPath)).toBe(newLine);
    expect(findBlock(read(f.deps, layout.claudeMd)).body).toBe(f.draft);
    expect(readPaths).toEqual([f.packetPath, f.draftPath]);
  });

  it.each(['packetPath', 'draftPath'] as const)('puts back a replacement at %s after the private move', async (key) => {
    const f = await packetNode();
    const path = f[key];
    const { watched, readPaths } = watchPrivateReads(f, replaceOnRename(f, path));
    const result = await apply(watched);
    expect(result.err + result.out).toContain(basename(path));
    expect(result.err + result.out).toContain('changed');
    expect(readPaths).toEqual([f.packetPath, f.draftPath]);
    expect(f.deps.files.has(path)).toBe(true);
  });

  it('names both paths when a replacement cannot go back', async () => {
    const f = await packetNode();
    const { deps, packet, packetPath } = f;
    const before = read(deps, layout.claudeMd);
    const replaced = replaceOnRename(f, packetPath);
    const result = await apply({ ...replaced, fs: { ...replaced.fs, rename: async (from, to) => {
      const moved = await replaced.fs.rename(from, to);
      if (from === packetPath) deps.seed(packetPath, 'A later packet.');
      return moved;
    } } });
    expect(result.exit).not.toBe(0);
    expect(result.err).toContain(`${packetPath.slice(home.length + 1)} changed during the run and is now`);
    expect(result.err).toContain(join(layout.mergeClosingDir, `${packet.id}.json`).slice(home.length + 1));
    expect(result.err).toContain('Check both paths, then run "factory packet apply coordinator" again.');
    expect(deps.files.get(packetPath)).toBe('A later packet.');
    expect(deps.files.get(layout.claudeMd)).toBe(before);
    expect(commits(deps)).toEqual([]);
  });

  it('does not let failed cleanup block the next close of the same packet', async () => {
    const f = await packetNode();
    const before = new Map(f.deps.files);
    const first = await apply(withFailingRemoves(f.deps, (path) => path.startsWith(`${layout.mergeClosingDir}/`)));
    expect(first).toMatchObject({ exit: 0, out: expect.stringContaining('could not be removed') });
    expect(first.out).not.toContain('packet apply');
    const closed = [...f.deps.files.keys()].filter((path) => path.startsWith(`${layout.mergeClosingDir}/`));
    expect(closed.length).toBeGreaterThan(0);
    for (const [path, text] of before) if (!path.startsWith(`${layout.backupsDir}/`)) f.deps.seed(path, text);
    f.deps.advance(1_000);
    expect(await apply(f.deps)).toMatchObject({ exit: 0, out: expect.stringContaining('Applied') });
    expect(f.deps.files.has(f.packetPath)).toBe(false);
  });

  it('keeps unusable package text in place and names the file to move away', async () => {
    const { deps, packet, packetPath, draftPath } = await packetNode();
    const base = join(layout.mergeBasesDir, packet.binding.newHash);
    deps.seed(base, 'Wrong package text.');
    const files = new Map(deps.files);
    const result = await apply(deps);
    expect(result.exit).toBe(4);
    expect(result.err).toContain(basename(base));
    expect(result.err).toContain('Move this item away, then run "factory packet apply coordinator"');
    for (const path of [base, packetPath, draftPath, layout.claudeMd, layout.nodeJson]) {
      expect(deps.files.get(path)).toBe(files.get(path));
    }
  });

  it('refuses to write if Git does not ignore the store and names upgrade', async () => {
    const { deps } = await packetNode();
    deps.seed(layout.stateGitignoreFile, read(deps, layout.stateGitignoreFile).replace(MERGE_GITIGNORE_LINE, ''));
    const files = new Map(deps.files);
    expect(await apply(deps)).toMatchObject({ exit: 4, err: expect.stringContaining('factory upgrade') });
    expect(deps.files).toEqual(files);
  });
});
