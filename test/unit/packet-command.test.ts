import { basename, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlocks, renderBlock, replaceBlock, sha256Hex } from '../../src/blocks/managed.js';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import { prepareApplyRecord } from '../../src/core/apply-record.js';
import { ownDenyRulesOf } from '../../src/core/claude-settings.js';
import type { Deps } from '../../src/core/deps.js';
import { requireStateRepoCommit } from '../../src/core/git.js';
import { userFileLockPath } from '../../src/core/private-file.js';
import { effectiveModes } from '../../src/core/owner-record.js';
import { allOn } from '../../src/guards/effective.js';
import { ok } from '../../src/core/result.js';
import { blockNames, commands, env, guardIds, guardRecords, maxDisplayWidth, maxFileBytes, mergeLimits, stateLock, stateSaveWords } from '../../src/names.js';
import { MERGE_GITIGNORE_LINE } from '../../src/state/files.js';
import { layoutOf } from '../../src/state/layout.js';
import { saveState } from '../../src/state/save.js';
import { blockInputOf, blockTemplatesFor } from '../../src/templates/index.js';
import { mergedPathOf } from '../../src/upgrade/merge-store.js';
import { applyPacketSchema, maxPacketBytes, mergePacketOf, mergePacketSchema, type PacketBinding } from '../../src/upgrade/packet-data.js';
import { changesOnlyBlock } from '../../src/upgrade/packet-review.js';
import { createFakeDeps, exited, registerRoot, runUntilStop, withFailingRemoves, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler, withoutStateWords } from '../helpers/git-fake.js';
import { GUARD_STORE, guardStoreText, withGuardsOff } from '../helpers/guarded-node.js';
import { currentSpec, loadConfig, runDoctor, runInit, runUpgrade } from '../helpers/package-registry.js';
import { seedConfig } from '../helpers/sample-config.js';
import { schema1Doc, schema1Paths, seedSchema1Node } from '../helpers/schema1.js';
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
const gitFixture = () => gitHandler({
  hooksPath: { [layout.stateDir]: `${layout.stateDir}/.git/factory-guard` },
  repos: { [home]: {} }, saves: { [layout.stateDir]: {} },
});

const valueOf = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const read = (deps: FakeDeps, path: string): string => {
  const text = deps.files.get(path);
  if (text === undefined) throw new Error(`Expected a file at ${path}`);
  return text;
};

const findBlock = (text: string, blockName: string = name) => {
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
  readonly ownerExtra?: string;
  readonly beforeBlock?: string;
  readonly guardConflict?: boolean;
  readonly noStateChange?: boolean;
  readonly links?: Readonly<Record<string, string>>;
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

const packetNode = async ({ record, off = [], rename, controlInOwner, ownerExtra = '', beforeBlock = '', guardConflict, noStateChange, links }: PacketFixture = {}) => {
  const git = gitFixture();
  const deps = createFakeDeps({ cwd: home, env: { [env.stateHome]: '/state' }, run: git.handler, links: links ?? {},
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
  const owner = packageBefore?.owner ?? `${before.body}\n${edit}${ownerExtra}`;
  if (packageBefore !== null) deps.seed(join(layout.mergeBasesDir, sha256Hex(initial)), initial);
  deps.seed(layout.claudeMd, replaceBlock(text, before, beforeBlock + valueOf(renderBlock({ ...before, body: owner }, sha256Hex(initial)))));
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
    const ready = valueOf(await requireStateRepoCommit(deps, layout.stateDir, ['node.json'], 'the fixture', commands.upgrade));
    const previous = read(deps, layout.nodeJson);
    const saved = await saveState(deps, { stateDir: layout.stateDir, ready, command: commands.upgrade, message: 'test marker',
      files: [{ path: 'node.json', expected: previous, text: JSON.stringify({ ...state, blocks: { ...state.blocks, [target]: packet.binding.to + 1 } }) }],
    });
    expect(saved.kind).toBe('saved');
  }
  deps.calls.length = 0;
  deps.atomicWrites.length = 0;
  deps.prompts.length = 0;
  return { deps, git, packet, packetPath, draftPath, draft, target, guardLine: packageBefore?.line };
};

type Fixture = Awaited<ReturnType<typeof packetNode>>;
const afterQuestion = (deps: FakeDeps, action: () => void, answer = 'yes'): Deps => ({
  ...deps, prompt: async (question) => { deps.prompts.push(question); action(); return ok(answer); },
});
const commits = (deps: FakeDeps) => deps.calls.filter(({ args }) => withoutStateWords(args).includes('update-ref'));
/** Run an apply that must stop, and prove that each file, with the text of the owner, stays as it was. */
const stopped = async (deps: FakeDeps, source: Deps = deps, words: readonly string[] = command) => {
  const files = new Map(deps.files);
  const result = await apply(source, words);
  expect(deps.files.size).toBe(files.size);
  for (const [path, text] of files) expect(deps.files.get(path) === text, path).toBe(true);
  return result;
};
const caseWithFault = async (change: (fixture: Fixture) => void, reason: string, remedy: string) => {
  const f = await packetNode();
  change(f);
  const result = await stopped(f.deps);
  expect(result.exit).not.toBe(0);
  expect(result.err).toContain(reason);
  expect(result.err).toContain(remedy);
  expect(f.deps.prompts).toEqual([]);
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

  it.each([
    ['no off guard, from the command line', [], 'cli'],
    ['an off guard, from the command line', [guardIds.taskFiles], 'cli'],
    ['an off guard, from a direct call', [guardIds.taskFiles], 'direct'],
  ] as const)('applies a new packet with no second upgrade when the upgrade also migrates the config (%s)', async (_label, off, route) => {
    const deps = createFakeDeps({ cwd: home, env: { [env.stateHome]: '/state' }, run: gitFixture().handler,
      stdinIsTTY: true, stdoutIsTTY: true, prompt: () => ok('yes') });
    seedSchema1Node(deps, home, { ...schema1Doc(), guards: Object.fromEntries(off.map((id) => [id, 'off'])) });
    deps.seed(GUARD_STORE, guardStoreText('demo', home, off, deps.now()));
    const oldFile = schema1Paths(home).claude;
    const before = findBlock(read(deps, oldFile));
    const edited = valueOf(renderBlock({ ...before, body: `${before.body}\n${ownerLine}` }, sha256Hex(oldBase)));
    deps.seed(oldFile, replaceBlock(read(deps, oldFile), before, edited));

    if (route === 'cli') {
      registerRoot(deps, home, 'demo');
      expect(await apply(deps, ['upgrade'])).toMatchObject({ exit: 0 });
    } else valueOf(await upgrade(deps));
    const packet = mergePacketSchema.parse(JSON.parse(read(deps, join(layout.mergePacketsDir, `${name}.json`))));
    const draft = `${packet.incoming}\n${ownerLine}`;
    deps.seed(mergedPathOf(layout, packet), draft);
    const next = valueOf(await runUpgrade(deps, { home, dryRun: true, overwrite: [], yes: false }));
    expect(next.json?.['packets']).toEqual([expect.objectContaining({ action: 'open', id: packet.id })]);
    expect(await apply(deps)).toMatchObject({ exit: 0, err: '' });
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
  });

  it.each([false, true])('refuses inside a session (dry run: %s)', async (dryRun) => {
    const { deps } = await packetNode();
    const result = await stopped(deps, { ...deps, env: { ...deps.env, [env.session]: 'yes' } }, [...command, ...(dryRun ? ['--dry-run'] : [])]);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(`Run "factory ${command.join(' ')}" in a terminal window outside`) });
    expect(deps.prompts).toEqual([]);
  });

  it.each(['stdinIsTTY', 'stdoutIsTTY'] as const)('requires a terminal on %s', async (stream) => {
    const { deps } = await packetNode();
    const result = await stopped(deps, { ...deps, [stream]: false });
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('needs a terminal window') });
    expect(result.err).toContain('factory packet apply coordinator');
    expect(deps.prompts).toEqual([]);
  });

  it.each([false, true])('refuses without the prompt terminal (lost during checks: %s)', async (lostAfterChecks) => {
    const { deps } = await packetNode();
    let checks = 0;
    const source = {
      ...afterQuestion(deps, () => undefined, 'no'),
      promptTerminal: () => checks++ === 0 && lostAfterChecks ? { columns: 80 } : null,
    };
    const result = await stopped(deps, source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('apply needs a terminal window') });
    expect(result.err).toContain('in a terminal window with no redirect');
    expect(deps.prompts).toEqual([]);
  });

  it('rejects the yes flag in the parser', async () => {
    const { deps } = await packetNode();
    expect(await stopped(deps, deps, [...command, '--yes'])).toMatchObject({ exit: 2, err: expect.stringContaining('--yes') });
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

  it.each(Object.entries({
    file: 'other', block: 'other', template: blockNames.manager, from: 71, to: 72,
    markerHash: '0'.repeat(64), baseHash: '0'.repeat(64), ownerHash: '0'.repeat(64),
    newHash: '0'.repeat(64), inputHash: '0'.repeat(64),
  } satisfies Record<keyof PacketBinding, string | number>))('refuses a change to %s with the original packet id', async (field, value) => {
    const { deps, packet, packetPath } = await packetNode();
    const changed = { ...packet, binding: { ...packet.binding, [field]: value } };
    deps.seed(packetPath, JSON.stringify(changed));
    const result = await stopped(deps);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('the merge packet is not valid\n') });
    expect(result.err).toContain('Move this item away, then run "factory upgrade" again.');
    expect(deps.prompts).toEqual([]);
    // Apply also checks the file name and target apart from the id check.
    expect(applyPacketSchema.safeParse(changed).success).toBe(false);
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
      const result = await stopped(deps);
      expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('stale') });
      expect(result.err).toContain('factory upgrade');
      expect(deps.prompts).toEqual([]);
      if (part !== 'node config' && part !== 'guard record added') return;
      // These two changes leave the rendered text as it was. Only the hash of the inputs differs.
      deps.advance(1_000);
      valueOf(await upgrade(deps));
      const { binding } = mergePacketSchema.parse(JSON.parse(read(deps, f.packetPath)));
      expect(binding.newHash).toBe(f.packet.binding.newHash);
      expect(binding.inputHash).not.toBe(f.packet.binding.inputHash);
    });

  it.each(['link', 'owner', 'group mode', 'other mode', 'size', 'UTF-8'])('refuses a draft with a bad %s', async (fault) => {
    const f = await packetNode();
    const { deps, draftPath } = f;
    const source: Deps = fault === 'link' ? { ...deps, fs: { ...deps.fs, openChecked: async (path, request) =>
      path === draftPath ? ok({ state: 'link' } as const) : deps.fs.openChecked(path, request) } } : deps;
    if (fault === 'owner') deps.owners.set(draftPath, 99);
    if (fault === 'group mode') deps.modes.set(draftPath, 0o620);
    if (fault === 'other mode') deps.modes.set(draftPath, 0o602);
    if (fault === 'size') deps.seed(draftPath, 'a'.repeat(mergeLimits.maxBytes + 1));
    if (fault === 'UTF-8') deps.invalidUtf8.add(draftPath);
    const result = await stopped(deps, source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(basename(draftPath)) });
    expect(result.err).toContain('the draft file is absent or is not plain text that only you can write');
    expect(result.err).toContain('factory packet apply coordinator');
    expect(deps.prompts).toEqual([]);
  });

  it.each([
    ['JSON', 'the merge packet is not valid JSON'],
    ['unknown key', 'the merge packet is not valid\n'],
    ['link', 'the merge packet must be a private plain file'],
    ['size', 'the merge packet must be a private plain file'],
  ])('refuses a packet with a bad %s', async (fault, reason) => {
    const { deps, packet, packetPath } = await packetNode();
    const source: Deps = fault === 'link' ? { ...deps, fs: { ...deps.fs, openChecked: async (path, request) =>
      path === packetPath ? ok({ state: 'link' } as const) : deps.fs.openChecked(path, request) } } : deps;
    if (fault === 'JSON') deps.seed(packetPath, '{');
    if (fault === 'unknown key') deps.seed(packetPath, JSON.stringify({ ...packet, extra: true }));
    if (fault === 'size') deps.seed(packetPath, JSON.stringify(packet).padEnd(maxPacketBytes + 1));
    const result = await stopped(deps, source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(basename(packetPath)) });
    expect(result.err).toContain(reason);
    expect(result.err).toContain('factory upgrade');
    expect(deps.prompts).toEqual([]);
  });

  it('shows the ordered diff with escapes and counts lines of new text before the question', async () => {
    const { deps, packet, draftPath, draft } = await packetNode({ controlInOwner: true });
    deps.seed(draftPath, `${draft.replace(ownerLine, newLine)}\n${newLine}`);
    await apply(afterQuestion(deps, () => undefined, 'no'));
    const prompt = deps.prompts[0] ?? '';
    const lines = prompt.split('\n');
    expect(lines.splice(-4)).toEqual(['2 new lines not in either input.', '0 package lines are not in the draft.', '', `Apply this draft to block ${name}? [y/N] `]);
    // Join the rows of each line on the owner or draft side of the diff.
    const side = (mark: string) => {
      const text: string[] = [];
      for (const line of lines.filter((row) => row.startsWith('  ') || row.startsWith(mark))) {
        const row = line.startsWith('+ [new] ') ? line.slice(8) : line.slice(2);
        if (row.startsWith('> ')) text[text.length - 1] += row.slice(2);
        else text.push(row);
      }
      return text;
    };
    expect(side('- ')).toEqual(packet.owner.replace('\u001b', '\\x1b').split('\n'));
    expect(side('+ ')).toEqual(read(deps, draftPath).split('\n'));
    expect(lines.filter((line) => line.includes('[new]'))).toEqual([`+ [new] ${newLine}`, `+ [new] ${newLine}`]);
    expect(prompt).not.toContain('\u001b');
  });

  it.each([50, 80, 120, 140])('marks each row of a wide diff at %s columns', async (columns) => {
    const lineOf = (label: string, rest: string) => `${label}${' '.repeat(240)}${rest}`;
    const equal = lineOf('Same.', 'End.');
    const removed = lineOf('Old.', 'End.');
    const added = lineOf('New.', '- End.');
    const wide = `Wide. ${'界'.repeat(130)}`;
    const { deps, draftPath, draft } = await packetNode({ ownerExtra: `\n${equal}\n${removed}` });
    deps.seed(draftPath, `${draft}\n${equal}\n${added}\n${wide}`);
    const decline = afterQuestion(deps, () => undefined, 'no');
    let checks = 0;
    const width = Math.min(columns, maxDisplayWidth);
    const source = { ...decline, promptTerminal: () => ({ columns: checks++ === 0 ? maxDisplayWidth : columns }) };
    expect(await stopped(deps, source)).toMatchObject({ exit: 0 });
    const dry = await stopped(deps, source, [...command, '--dry-run']);
    for (const shown of [deps.prompts[0] ?? '', dry.out]) {
      const rows = shown.split('\n');
      expect(rows.every((row) => row.length <= width)).toBe(true);
      for (const [mark, text, label] of [['  ', equal, 'Same.'], ['- ', removed, 'Old.'], ['+ [new] ', added, 'New.'], ['+ [new] ', wide, 'Wide.']] as const) {
        const [first = '', ...following] = rows.slice(rows.findIndex((row) => row.startsWith(`${mark}${label}`)));
        const end = following.findIndex((row) => !row.startsWith(`${mark}> `));
        const continued = end < 0 ? following : following.slice(0, end);
        expect(continued.length).toBeGreaterThan(0);
        expect(first.slice(mark.length) + continued.map((row) => row.slice(mark.length + 2)).join('')).toBe(text);
        expect([first, ...continued].every((row) => row.length + (row.match(/界/g)?.length ?? 0) <= width)).toBe(true);
      }
    }
  });

  it('refuses before the question if the terminal cannot fit a marked row', async () => {
    const { deps } = await packetNode();
    const source = { ...afterQuestion(deps, () => undefined, 'no'), promptTerminal: () => ({ columns: 10 }) };
    const result = await stopped(deps, source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('the terminal is too narrow for a marked review') });
    expect(result.err).toContain('Make the terminal window wider.');
    expect(deps.prompts).toEqual([]);
  });

  it('counts absent package lines by text, without blank lines or a JSON field', async () => {
    const { deps, draftPath, draft } = await packetNode();
    const lines = draft.split('\n').filter((line) => line !== '');
    const [removed, moved, ...rest] = lines;
    expect(removed).toBeDefined();
    expect(moved).toBeDefined();
    deps.seed(draftPath, [...rest, moved].join('\n'));
    expect(await stopped(deps, afterQuestion(deps, () => undefined, 'no'))).toMatchObject({ exit: 0 });
    expect(deps.prompts[0]).toContain('1 package line is not in the draft.\n\nApply');
    const noTerminal = { ...deps, stdoutIsTTY: false, promptTerminal: () => null };
    const result = await stopped(deps, noTerminal, [...command, '--dry-run']);
    expect(result.out).toContain('0 new lines not in either input.\n1 package line is not in the draft.');
    const json = await stopped(deps, noTerminal, [...command, '--dry-run', '--json']);
    expect(JSON.parse(json.out)).not.toHaveProperty('missingPackageLines');
  });

  it.each([
    ['@guide.md', 1],
    [' @guide.md', 1],
    ['- @guide.md', 1],
    ['See @guide.md', 1],
    ['    @guide.md', 1],
    ['    `Example @guide.md`', 1],
    ['````\n@guide.md\n```', 2],
    ['```\n@guide.md', 2],
    ['```info`\n@guide.md\n```', 2],
    ['```\n@guide.md\n``` \n```', 2],
    ['    ```\n\n```\n@guide.md\n```', 4],
    ['> ```\n\n```\n@guide.md\n```', 4],
    ['1. ```\n\n```\n@guide.md\n```', 4],
    ['`@guide.md`` and @guide.md', 1],
    ['`Example @guide.md` and `', 1],
    ['\\`Example @guide.md`', 1],
    ['`An open span\n`Example @guide.md`', 2],
    ['`Example @guide.md` then see @guide.md', 1],
    ['<!--\n```\n-->\n@guide.md\n```', 4],
    ['- <!--\n\n  ` --> @guide.md `', 3],
    ['<a title="`"> @guide.md `', 1],
    ['See <a\ntitle="`"> @guide.md `', 2],
    ['<!-- ` --> @guide.md ` -->', 1],
  ] as const)('refuses an import outside clear code at draft offset %s (%s)', async (extra, offset) => {
    const { deps, draftPath, draft } = await packetNode();
    deps.seed(draftPath, `${draft}\n\n${extra}`);
    const result = await stopped(deps, afterQuestion(deps, () => undefined, 'no'));
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(`line ${draft.split('\n').length + 1 + offset} of the draft file is new and has an @ import`) });
    expect(result.err).toContain('Remove the import or put it in code marks.');
    expect(result.err).toContain('factory packet apply coordinator');
    expect(result.err).not.toContain('guide.md');
    expect(deps.prompts).toEqual([]);
  });

  it.each([
    ['a backtick fence from before the block', '```md\n', '@guide.md\n   ````'],
    ['a tilde fence', '', '~~~~md\n@guide.md\n~~~\n@guide.md\n~~~~'],
    ['a backtick span with equal runs', '', 'See ``the ` example @guide.md``.'],
    ['a new paragraph', '', '`An open span\n\n`Example @guide.md`'],
    ['a block marker', '`An open span\n', '`Example @guide.md`'],
    ['a fence after a comment on one line', '', '<!-- Example -->\n```\n@guide.md\n```'],
    ['a code span with an angle bracket', '', 'Use `<name> @guide.md` here.'],
    ['an email address', '', 'Write to test@example.org.'],
  ])('accepts %s', async (_label, beforeBlock, extra) => {
    const { deps, draftPath, draft } = await packetNode({ beforeBlock });
    deps.seed(draftPath, beforeBlock === '' ? `${draft}\n\n${extra}` : `${extra}\n${draft}`);
    const result = await stopped(deps, afterQuestion(deps, () => undefined, 'no'));
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining('Nothing changed.') });
    expect(deps.prompts).toHaveLength(1);
  });

  it('accepts an import line that the owner body has', async () => {
    const extra = '\n@guide.md';
    const { deps, draftPath, draft } = await packetNode({ ownerExtra: extra });
    deps.seed(draftPath, draft + extra);
    expect(await stopped(deps, afterQuestion(deps, () => undefined, 'no'))).toMatchObject({ exit: 0 });
  });

  it('refuses an oversized review without text or a question', async () => {
    const f = await packetNode();
    const draft = `${f.draft}\n${Array.from({ length: 40 }, () => 'z'.repeat(1_200)).join('\n')}`;
    f.deps.seed(f.draftPath, draft);
    const result = await stopped(f.deps);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('display limit') });
    expect(result.err).toContain(`cat -- ${f.draftPath}`);
    expect(result.err).toContain(sha256Hex(draft));
    expect(result.err).toContain('factory packet apply coordinator');
    const shown = result.err + result.out;
    for (const text of [ownerLine, 'zzz', ...f.packet.incoming.split('\n').filter((line) => line.trim() !== '')]) expect(shown).not.toContain(text);
    expect(f.deps.prompts).toEqual([]);
  });

  it.each(['shorten the block', 'replace the old block name'])('gives a working remedy when no draft can fit: %s', async (remedy) => {
    const ownerExtra = `\n${'Private test note. '.padEnd(1_100, '.').concat('\n').repeat(31).trimEnd()}`;
    const { deps, packet, packetPath, draftPath, target, draft } = await packetNode({ ownerExtra, rename: remedy === 'replace the old block name' });
    const words = ['packet', 'apply', target];
    const result = await stopped(deps, afterQuestion(deps, () => undefined, 'no'), words);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('the block in coordinator/CLAUDE.md is over the display limit, so no draft can pass') });
    expect(result.err).toContain('Shorten the block in coordinator/CLAUDE.md and run "factory upgrade".');
    expect(result.err).toContain('factory upgrade --overwrite coordinator');
    expect(result.err).toContain('.factory/backups/<time>-block-coordinator.md');
    expect(result.err + result.out).not.toContain('Private test note.');
    expect(deps.prompts).toEqual([]);
    expect(deps.files.get(draftPath) === draft).toBe(true);
    expect(deps.files.has(packetPath)).toBe(true);
    deps.advance(1_000);

    let backedUp = packet.owner;
    if (remedy === 'shorten the block') {
      const old = read(deps, layout.claudeMd);
      deps.seed(layout.claudeMd, old.replace(ownerExtra, ''));
      expect(await apply(deps, ['upgrade'])).toMatchObject({ exit: 0 });
      const current = mergePacketSchema.parse(JSON.parse(read(deps, packetPath)));
      expect(current.id).not.toBe(packet.id);
      backedUp = current.owner;
      deps.seed(mergedPathOf(layout, current), draft);
      expect(await apply(deps, words)).toMatchObject({ exit: 0, out: expect.stringContaining('Applied the draft') });
      expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
    } else {
      expect(await apply(deps, ['upgrade', '--overwrite', name])).toMatchObject({ exit: 0 });
      expect(findBlock(read(deps, layout.claudeMd), target).body).toBe(packet.incoming);
    }
    expect(deps.files.has(packetPath)).toBe(false);
    const backup = [...deps.files.keys()].find((path) => path.startsWith(`${layout.backupsDir}/`) && path.endsWith(`-block-${name}.md`));
    expect(backup === undefined ? false : read(deps, backup) === `${backedUp}\n`).toBe(true);
  });

  it('lets a shorter draft fit after a full diff exceeds the display limit', async () => {
    const ownerExtra = `\n${'Owner note. '.padEnd(1_000, '.').concat('\n').repeat(9).trimEnd()}`;
    const { deps, draftPath, draft } = await packetNode({ ownerExtra });
    const decline = afterQuestion(deps, () => undefined, 'no');
    const extra = Array.from({ length: mergeLimits.maxEdits + 1 }, (_, index) => `Draft line ${index}.`.padEnd(80, '.')).join('\n');
    deps.seed(draftPath, `${draft}\n${extra}`);
    const result = await stopped(deps, decline);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('the review exceeds the display limit') });
    expect(result.err).toContain('Shorten it, then run "factory packet apply coordinator" again.');
    expect(deps.prompts).toEqual([]);
    deps.seed(draftPath, draft);
    expect(await stopped(deps, decline)).toMatchObject({ exit: 0, out: expect.stringContaining('Nothing changed.') });
  });

  describe.each([false, true])('with setup-text guard off: %s', (off) => {
    it.each(['<!-- factory:begin bad v1 sha=0 -->', '\u0000', '\u200b'])('refuses non-body text %j', async (extra) => {
      const { deps, draftPath, draft } = await packetNode({ off: off ? [guardIds.setupText] : [] });
      deps.seed(draftPath, `${draft}\n${extra}`);
      const result = await stopped(deps);
      expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('factory packet apply coordinator') });
      expect(result.err).toContain('is not plain body text');
      expect(deps.prompts).toEqual([]);
    });
  });

  it.each([true, false])('requires the on guard line (guard record: %s)', async (record) => {
    const { deps, draftPath, draft, guardLine } = await packetNode({ record, guardConflict: true });
    expect(deps.files.has(GUARD_STORE)).toBe(record);
    const guard = guardIds.taskFiles;
    deps.seed(draftPath, draft.split('\n').filter((line) => line !== guardLine).join('\n'));
    const result = await stopped(deps);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(`lacks the text of the on guard ${guard}`) });
    expect(result.err).toContain('Put the guard text back');
    expect(result.err).toContain(`turn off ${guard} and run "factory upgrade" again`);
    expect(deps.prompts).toEqual([]);
    deps.seed(draftPath, draft);
    expect(await apply(deps)).toMatchObject({ exit: 0, out: expect.stringContaining('Applied') });
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
  });

  it.each([false, true])('refuses a safety target (safety guard off: %s)', async (off) => {
    const { deps, packet, packetPath, draft } = await packetNode({ off: off ? [guardIds.safetyBlock] : [] });
    const result = await stopped(deps, deps, ['packet', 'apply', blockNames.safety]);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('safety block') });

    const changed = mergePacketOf({ ...packet.binding, block: blockNames.safety }, packet.base, packet.owner, packet.incoming, packet.diff);
    deps.seed(packetPath, JSON.stringify(changed));
    deps.seed(mergedPathOf(layout, changed), draft);
    expect(await stopped(deps)).toMatchObject({ exit: 4, err: expect.stringContaining('the merge packet is not valid\n') });
    expect(deps.prompts).toEqual([]);
  });

  it.each([blockNames.setup, blockNames.worker, 'unknown'])('refuses the target %s with a usage error', async (block) => {
    const { deps } = await packetNode();
    expect(await stopped(deps, deps, ['packet', 'apply', block])).toMatchObject({ exit: 2, err: expect.stringContaining('packet target') });
  });

  it.each(['file', 'config', 'guards'])('checks the %s again under the lock after yes', async (part) => {
    const { deps } = await packetNode();
    // Another run holds the lock at the yes. It changes one input and only then lets the lock go.
    deps.seed(lock, 'held');
    let waited = false;
    let files = new Map<string, string>();
    const source = withFsWatch(deps, (method, path) => {
      if (method !== 'writeTextExclusive' || path !== lock) return;
      if (waited) {
        expect(deps.prompts).toHaveLength(1);
        deps.files.delete(lock);
        if (part === 'file') deps.seed(layout.claudeMd, read(deps, layout.claudeMd).replace(ownerLine, newLine));
        if (part === 'config') deps.seed(layout.localConfigFile, read(deps, layout.localConfigFile).replace(/^  prefix:.*$/m, '  prefix: "Note for {owner}"'));
        if (part === 'guards') changeGuard(deps);
        files = new Map(deps.files);
      }
      waited = true;
    });
    expect(await apply(source)).toMatchObject({ exit: 4, err: expect.stringContaining('stale') });
    expect(deps.files).toEqual(files);
    expect(deps.prompts).toHaveLength(1);
    expect(deps.sleeps.length).toBeGreaterThan(0);
  });

  it('names the apply command when the state lock stays held', async () => {
    const { deps } = await packetNode();
    deps.seed(lock, 'held');
    const result = await stopped(deps);
    expect(result).toMatchObject({ exit: 1, err: expect.stringContaining(`another process holds the lock ${lock}`) });
    expect(result.err).toContain('Wait for the other process to finish, then run "factory packet apply coordinator" again.');
    expect(deps.prompts).toHaveLength(1);
  });

  it('saves only apply metadata after the packet closes and before the state commit', async () => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode({ guardConflict: true, record: true });
    const source = { ...deps, run: (...args: Parameters<Deps['run']>) => {
      if (withoutStateWords(args[1]).includes('update-ref')) {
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

  it.each([false, true])('reports a failed record save with no commit (lock lost: %s)', async (lost) => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    const basePath = join(layout.mergeBasesDir, packet.binding.newHash);
    deps.files.delete(basePath);
    const before = new Map(deps.files);
    const result = await apply(withFailingWrites(deps, (path) => {
      if (path !== recordStore) return false;
      expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
      expect(read(deps, basePath)).toBe(packet.incoming);
      expect(deps.files.has(packetPath)).toBe(false);
      if (lost) deps.seed(lock, 'Other run');
      return true;
    }));
    expect(result.err).toContain(`${recordStore} cannot be used`);
    expect(result.err).toContain('disk full');
    expect(result.err).toContain('holds the old text of block coordinator.');
    expect(commits(deps)).toEqual([]);
    expect(result.err).toContain('The apply record is not certain.');
    expect(result.err.match(/Wait for the other command to finish\./g) ?? []).toHaveLength(lost ? 1 : 0);
    if (lost) {
      expect(result).toMatchObject({ exit: 1, err: expect.stringContaining('A commit of node.json alone does not complete the apply.') });
      expect(result.err).not.toContain('commit only');
      expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
      expect(deps.files.has(recordStore)).toBe(false);
      return;
    }
    for (const path of [layout.nodeJson, layout.claudeMd, packetPath, draftPath, basePath, recordStore]) {
      expect(deps.files.get(path)).toBe(before.get(path));
    }
  });

  it('keeps both packets if rollback finds a new packet at the old path', async () => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    const closedPath = join(layout.mergeClosingDir, `${packet.id}.json`);
    const before = read(deps, packetPath);
    const ownerFile = read(deps, layout.claudeMd);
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
    expect(deps.files.get(layout.claudeMd)).toBe(ownerFile);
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
    const ownerFile = read(deps, layout.claudeMd);
    let attempted = false;
    const source = withFailingRemoves({ ...deps, run: (tool, args, options) => {
      const words = withoutStateWords(args);
      if (words.includes('update-ref')) {
        attempted = true;
        deps.files.delete(recordLock);
        return Promise.resolve(exited(1, '', 'commit error'));
      }
      return deps.run(tool, args, options);
    } }, (path) => path === recordLock && (!attempted || (stays && recordRows(deps).length === 1)));
    const result = await apply(source);
    expect(result.exit).not.toBe(0);
    expect(deps.files.get(layout.claudeMd)).toBe(ownerFile);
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
        if (words.includes('update-ref')) {
          expect(deps.files.get(recordStore)).toContain(home);
          attempted = true;
          if (outcome === 'made') return deps.run(tool, args, options).then(() => exited(1, '', 'commit error'));
          return Promise.resolve(exited(1, '', 'commit error'));
        }
        if (attempted && outcome === 'unknown' && words.includes('HEAD') && words.includes('rev-parse')) {
          return Promise.resolve(exited(128, '', 'bad HEAD'));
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
      expect(result.err).toContain('The files covered by the undo are as they were.');
      expect(deps.files.get(layout.claudeMd)).toBe(before.get(layout.claudeMd));
      expect(deps.files.get(layout.nodeJson)).toBe(before.get(layout.nodeJson));
      expect(deps.files.get(packetPath)).toBe(before.get(packetPath));
      expect(deps.files.get(draftPath)).toBe(draft);
      expect(deps.files.has(join(layout.mergeBasesDir, packet.binding.newHash))).toBe(false);
      expect(recordRows(deps)).toEqual(outcome === 'remove-fails' ? [otherRecord, expect.objectContaining({ root: home })] : [otherRecord]);
      expect(result.err).toContain(outcome === 'remove-fails' ? 'The apply record is not certain.' : 'The apply record is not saved.');
      if (outcome === 'remove-fails') expect(result.err).toContain(`Cannot remove this apply record: ${recordStore}`);
    } else {
      expect(deps.files.has(packetPath) || deps.files.has(draftPath)).toBe(false);
      expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
      expect(read(deps, join(layout.mergeBasesDir, packet.binding.newHash))).toBe(packet.incoming);
      expect(JSON.parse(read(deps, layout.nodeJson)).blocks[name]).toBe(packet.binding.to);
      expect(recordRows(deps)).toEqual([otherRecord, expect.objectContaining({ root: home })]);
      if (outcome === 'unknown') expect(result.err).toContain('git log -1 --stat');
      expect(result.exit === 0).toBe(outcome === 'made');
    }
  });

  it.each([false, true])('gives a remedy for an unknown commit result (draft changed: %s)', async (changed) => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    const closedAt = (suffix: string) => join(layout.mergeClosingDir, `${packet.id}${suffix}`);
    const savedPacket = read(deps, packetPath);
    const laterDraft = `${draft}\nA later draft edit.`;
    const earlier = read(deps, layout.nodeJson);
    let refusedCommit = false;
    const source: Deps = { ...afterQuestion(deps, () => { if (changed) deps.seed(draftPath, laterDraft); }),
      run: async (tool, args, options) => {
        const [, dir, ...words] = withoutStateWords(args);
        if (tool === 'git' && dir === layout.stateDir) {
          if (words[0] === 'update-ref') {
            refusedCommit = true;
            return exited(1, '', 'commit error');
          }
          if (words[0] === 'rev-parse' && words.includes('HEAD') && refusedCommit) return exited(128, '', 'bad HEAD');
        }
        return deps.run(tool, args, options);
      },
    };
    const result = await apply(source);
    expect(result).toMatchObject({ exit: 1, err: expect.stringContaining('The reviewed draft is in the block.') });
    expect(result.err).toContain('to check the files. Use "git log -1 --stat" to check the last commit.');
    expect(result.err).toContain('If node.json still needs its commit, commit only that file in .factory.');
    expect(result.err).toContain('The apply record is saved.');
    expect(result.err).not.toContain('again');
    expect(result.err).not.toContain('records version');
    expect(result.err).not.toContain('  ');
    expect(result.err).toContain('holds the old text of block coordinator.');
    expect(read(deps, closedAt('.json'))).toBe(savedPacket);
    expect(result.err).toContain(relative(home, closedAt('.json')));
    if (changed) {
      expect(result.err).not.toContain(relative(home, closedAt('.md')));
      expect(result.err).toContain(`${draftPath.slice(home.length + 1)} changed during the review. That file stays.`);
      expect(read(deps, draftPath)).toBe(laterDraft);
      expect(deps.files.has(closedAt('.md'))).toBe(false);
    } else {
      expect(result.err).toContain(relative(home, closedAt('.md')));
      expect(read(deps, closedAt('.md'))).toBe(draft);
    }

    const file = read(deps, layout.claudeMd);
    const state = read(deps, layout.nodeJson);
    expect(findBlock(file).body).toBe(draft);
    expect(state).not.toBe(earlier);
    expect(await apply(deps)).toMatchObject({ exit: 4, err: expect.stringContaining('no packet exists for block coordinator') });
    expect(valueOf(await upgrade(deps)).lines).toContainEqual({ level: 'text', text: 'Nothing to upgrade.' });
    expect(read(deps, layout.claudeMd)).toBe(file);
    expect(read(deps, layout.nodeJson)).toBe(state);
  });

  it('refuses a fault in the base folder before it asks or writes', async () => {
    const { deps } = await packetNode();
    deps.modes.set(layout.mergeBasesDir, 0o770);
    expect(await stopped(deps)).toMatchObject({ exit: 4, err: expect.stringContaining(
      `cannot use ${layout.mergeBasesDir}: it belongs to another user or other users can write it\n` +
      'Use a folder that you own and that only you can write, then run "factory packet apply coordinator" again.',
    ) });
    expect(deps.prompts).toEqual([]);
  });

  it.each([
    ['the question fails', 'the terminal closed'],
    ['the prefix differs from its record', 'prefix differs from its record'],
    ['the state repository is not ready', 'git has no user.name and user.email'],
    ['the block backup cannot be written', 'disk full'],
    ['HEAD cannot be read', 'cannot read the last commit'],
  ])('keeps the owner file, the packet and the draft when %s', async (stop, reason) => {
    const { deps, packetPath, draftPath, draft } = await packetNode();
    if (stop.startsWith('the prefix')) {
      const at = deps.now().toISOString();
      deps.seed(GUARD_STORE, JSON.stringify({ schema: guardRecords.schema,
        records: [{ node: 'demo', root: home, prefix: { hash: sha256Hex('Another prefix'), at }, values: {} }] }));
    }
    const kept = [layout.claudeMd, layout.nodeJson, packetPath, draftPath];
    const before = kept.map((path) => read(deps, path));
    const isBackup = (path: string) => path.startsWith(`${layout.backupsDir}/`) && path.endsWith('.md');
    const sources: Record<string, Deps> = {
      'the question fails': { ...deps, prompt: async () => failure('the terminal closed') },
      'the state repository is not ready': { ...deps, run: (tool, args, options) =>
        args.includes('user.name') || args.includes('user.email') ? Promise.resolve(exited(1)) : deps.run(tool, args, options) },
      'the block backup cannot be written': { ...deps, fs: { ...deps.fs, writeTextExclusive: async (path, text, mode) =>
        isBackup(path) ? failure('disk full') : deps.fs.writeTextExclusive(path, text, mode) } },
      'HEAD cannot be read': { ...deps, run: (tool, args, options) => {
        const words = withoutStateWords(args);
        return words.includes('HEAD') && words.includes('rev-parse') ? Promise.resolve(exited(128, '', 'bad HEAD')) : deps.run(tool, args, options);
      } },
    };
    const result = await apply(sources[stop] ?? deps);
    expect(result.exit).not.toBe(0);
    expect(result.err).toContain(reason);
    expect(kept.map((path) => read(deps, path))).toEqual(before);
    expect(read(deps, draftPath)).toBe(draft);
    expect(commits(deps)).toEqual([]);
    expect(deps.files.has(recordStore)).toBe(false);
    expect(deps.files.has(lock)).toBe(false);
  });

  it.each(['before the close', 'before the commit'])('keeps the reviewed text after a stop %s', async (point) => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    const beforeClose = point === 'before the close';
    const packetText = read(deps, packetPath);
    const ownerFile = read(deps, layout.claudeMd);
    const expectedFile = replaceBlock(ownerFile, findBlock(ownerFile), valueOf(renderBlock({
      name, body: draft, version: packet.binding.to,
    }, packet.binding.newHash)));
    const state = JSON.parse(read(deps, layout.nodeJson));
    const expectedState = valueOf(currentSpec.state.finish({ ...state, blocks: { ...state.blocks, [name]: packet.binding.to } }));
    const closedAt = (suffix: string) => join(layout.mergeClosingDir, `${packet.id}${suffix}`);

    expect(await runUntilStop((stop) => apply({ ...deps, fs: { ...deps.fs,
      rename: (from, to) => beforeClose && from === packetPath ? stop() : deps.fs.rename(from, to),
      writeTextAtomic: (path, ...args) => !beforeClose && path === recordStore ? stop() : deps.fs.writeTextAtomic(path, ...args),
    } }))).toBe('stopped');
    expect(deps.files.has(lock)).toBe(true);
    expect(commits(deps)).toEqual([]);
    expect(read(deps, layout.claudeMd)).toBe(expectedFile);
    expect(read(deps, layout.nodeJson)).toBe(expectedState);
    expect(read(deps, beforeClose ? packetPath : closedAt('.json'))).toBe(packetText);
    expect(read(deps, beforeClose ? draftPath : closedAt('.md'))).toBe(draft);
    expect(deps.files.has(recordStore)).toBe(false);

    deps.advance(stateLock.lock.staleMs + 1);
    const second = await apply(deps);
    expect(second.exit).toBe(4);
    expect(second.err).toContain(beforeClose ? 'the packet is stale' : 'no packet exists for block coordinator');
    expect(second.err).toContain('Run "factory upgrade" to check or replace the packet.');
    expect(read(deps, layout.claudeMd)).toBe(expectedFile);
    expect(read(deps, layout.nodeJson)).toBe(expectedState);
    expect(read(deps, beforeClose ? draftPath : closedAt('.md'))).toBe(draft);

    const followUp = valueOf(await upgrade(deps)).lines.map(({ text }) => text).join('\n');
    if (beforeClose) {
      expect(deps.files.has(draftPath)).toBe(false);
      expect(followUp).toContain('closed the old merge packet');
      const saved = [...deps.files].filter(([path]) => path.startsWith(`${layout.backupsDir}/`) && path.endsWith(basename(draftPath)));
      expect(saved).toEqual([[expect.any(String), draft]]);
      expect(deps.files.has(lock)).toBe(false);
    } else {
      expect(followUp).toContain('Nothing to upgrade.');
      const { lines } = valueOf(await runDoctor(deps, { home }));
      expect(lines).toContainEqual({ level: 'warn', text: expect.stringMatching(
        /^packets +\.factory\/merge\/closing\/ has 2 entries\. Read the files, then move them away\.$/,
      ) });
      expect(read(deps, closedAt('.md'))).toBe(draft);
      expect(read(deps, closedAt('.json'))).toBe(packetText);
    }
    expect(read(deps, layout.claudeMd)).toBe(expectedFile);
    expect(read(deps, layout.nodeJson)).toBe(expectedState);
    expect(commits(deps)).toEqual([]);
  });

  it('does not save an apply record for a block that changed before the record write', async () => {
    const { deps, draft, draftPath, packetPath } = await packetNode();
    const changed = draft.replace(ownerLine, 'A later note.');
    const result = await apply(withFsWatch(deps, (verb, path) => {
      if (verb === 'rename' && path === draftPath) deps.rewrite(layout.claudeMd, read(deps, layout.claudeMd).replace(draft, changed));
    }));
    expect(result.exit).toBe(1);
    expect(result.err).toContain('The apply record is not saved.');
    expect(result.err).toContain('Do not commit yet.');
    expect(result.err).not.toContain('again');
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(changed);
    expect(deps.files.has(recordStore)).toBe(false);
    expect(deps.files.has(packetPath)).toBe(true);
  });

  it('backs up the owner body, stores the package base and commits only node state', async () => {
    const { deps, git, packet, packetPath, draftPath, draft } = await packetNode();
    deps.files.delete(join(layout.mergeBasesDir, packet.binding.newHash));
    const moves: string[] = [];
    const result = await apply(withFsWatch(deps, (verb, path) => { if (verb === 'rename') moves.push(path); }));
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining('Applied') });
    expect(findBlock(read(deps, layout.claudeMd))).toMatchObject({ body: draft, sha: packet.binding.newHash });
    expect(read(deps, join(layout.mergeBasesDir, packet.binding.newHash))).toBe(packet.incoming);
    expect(moves).toEqual(expect.arrayContaining([packetPath, draftPath]));
    expect(deps.files.has(packetPath) || deps.files.has(draftPath)).toBe(false);
    expect(commits(deps)).toHaveLength(1);
    const saved = git.log.saves(layout.stateDir);
    expect(saved?.landedPaths.at(-1)).toEqual(['node.json']);
    expect(saved?.commits.get(saved.head ?? '')?.get('node.json')).toBe(read(deps, layout.nodeJson));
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
    const result = await stopped(deps);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(basename(mergedPathOf(layout, packet))) });
    expect(result.err).toContain('factory packet apply coordinator');
  });

  const expectNoOwnerText = async (deps: FakeDeps, { out, err }: Awaited<ReturnType<typeof apply>>) => {
    const { prefix } = valueOf(await loadConfig(deps, home)).core.owner;
    for (const text of [ownerLine, newLine, oldBase, 'Test Owner', prefix]) expect(out + err).not.toContain(text);
  };

  it('keeps the text and the names of the owner out of apply JSON', async () => {
    const { deps, packet, draftPath, draft } = await packetNode();
    deps.seed(draftPath, `${draft}\n${newLine}`);
    const result = await apply(deps, [...command, '--json']);
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ schema: 'factory.packet-apply/v1', id: packet.id });
    await expectNoOwnerText(deps, result);
    const packageLines = packet.incoming.split('\n').filter((line) => line.length > 20);
    expect(packageLines.length).toBeGreaterThan(0);
    for (const line of packageLines) expect(result.out).not.toContain(line);
  });

  it.each<readonly [string, string, (f: Fixture) => Deps | void]>([
    ['a missing guard line', 'lacks the text of the on guard',
      ({ deps, draftPath, draft, guardLine }) => { deps.seed(draftPath, `${draft.split('\n').filter((line) => line !== guardLine).join('\n')}\n${newLine}`); }],
    ['a new import line', 'is new and has an @ import', ({ deps, draftPath, draft }) => { deps.seed(draftPath, `${draft}\n@${newLine}`); }],
    ['a marker line', 'is not plain body text', ({ deps, draftPath, draft }) => { deps.seed(draftPath, `${draft}\n<!-- factory:begin ${newLine} -->`); }],
    ['a long review', 'display limit', ({ deps, draftPath, draft }) => { deps.seed(draftPath, `${draft}\n${`${newLine}\n`.repeat(1_300)}`); }],
    ['a stale packet', 'stale', ({ deps }) => { deps.seed(layout.claudeMd, read(deps, layout.claudeMd).replace(oldBase, newLine)); }],
    ['a failed write', 'disk full', ({ deps }) => withFailingWrites(deps, (path) => path === layout.claudeMd)],
  ])('keeps the text and the names of the owner out of the JSON after %s', async (_name, reason, act) => {
    const f = await packetNode({ guardConflict: true, record: true });
    const source = act(f) ?? f.deps;
    const ownerFile = read(f.deps, layout.claudeMd);
    const result = await apply(source, [...command, '--json']);
    expect(result.exit).not.toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ error: { message: expect.stringContaining(reason) } });
    await expectNoOwnerText(f.deps, result);
    expect(f.deps.files.get(layout.claudeMd)).toBe(ownerFile);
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
    const result = await stopped(deps, deps, ['packet', 'apply', target]);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('stale') });
    expect(result.err).toContain('factory upgrade');
    expect(deps.prompts).toEqual([]);
  });

  it('accepts a composed file text only if the names, the order and all other text stay, with the bound rename', () => {
    const block = (blockName: string, body: string) => valueOf(renderBlock({ name: blockName, version: 1, body }));
    const fileOf = (...parts: readonly string[]) => ['Owner text before.', ...parts, 'Owner text after.', ''].join('\n');
    const [first, last] = [block('first', 'One.'), block('last', 'Three.')];
    const original = fileOf(first, block('old', 'Two.'), last);
    const accepts = (composed: string) => changesOnlyBlock(original, composed, findBlock(original, 'old'), 'new', 'Merged.');
    const merged = block('new', 'Merged.');
    expect(accepts(fileOf(first, merged, last))).toBe(true);
    for (const composed of [
      fileOf(first, block('old', 'Merged.'), last), fileOf(first, block('new', 'Other.'), last), fileOf(merged, first, last),
      fileOf(first, last, merged), fileOf(block('other', 'One.'), merged, last), fileOf(first, merged), fileOf(first, merged, last, block('more', 'Four.')),
      fileOf(block('first', 'Changed.'), merged, last), `${fileOf(first, merged, last)}More text.`, 'no block', '<!-- factory:begin bad -->',
    ]) expect(accepts(composed), composed).toBe(false);
  });

  it.each(['packetPath', 'draftPath'] as const)('does not read or move a replacement at %s after the question', async (key) => {
    const f = await packetNode();
    const path = f[key];
    const { watched, readPaths } = watchPrivateReads(f, afterQuestion(f.deps, () => f.deps.seed(path, read(f.deps, path))));
    const ownerFile = read(f.deps, layout.claudeMd);
    const result = await apply(watched);
    expect(result.exit).toBe(key === 'packetPath' ? 4 : 0);
    expect(result.err + result.out).toContain(basename(path));
    expect(result.err + result.out).toContain('changed');
    expect(readPaths).toEqual([f.packetPath, f.draftPath]);
    expect(f.deps.files.has(path)).toBe(true);
    expect(read(f.deps, layout.claudeMd) === ownerFile).toBe(key === 'packetPath');
  });

  it('keeps an in-place draft edit after the question and applies only the reviewed text', async () => {
    const { deps, draftPath, draft } = await packetNode();
    const later = draft.replace(ownerLine, ownerLine.toUpperCase());
    const source = afterQuestion(deps, () => {
      deps.advance(1_000);
      deps.rewrite(draftPath, later);
    });
    const result = await apply(source);
    expect(deps.files.get(draftPath)).toBe(later);
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining(`${relative(home, draftPath)} changed during the review. That file stays.`) });
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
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
    const ownerFile = read(f.deps, layout.claudeMd);
    const result = await apply(watched);
    expect(result.err + result.out).toContain(basename(path));
    expect(result.err + result.out).toContain('changed');
    // With the packet moved away, only an upgrade makes a new one.
    if (key === 'packetPath') expect(result.err).toContain('Move this item away, then run "factory upgrade" again.');
    expect(readPaths).toEqual([f.packetPath, f.draftPath]);
    expect(f.deps.files.has(path)).toBe(true);
    expect(read(f.deps, layout.claudeMd) === ownerFile).toBe(key === 'packetPath');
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
    expect(result.err).toContain('Do not commit yet.');
    expect(result.err).not.toContain('again');
    expect(deps.files.get(packetPath)).toBe('A later packet.');
    expect(deps.files.get(layout.claudeMd)).toBe(before);
    expect(commits(deps)).toEqual([]);
  });

  it('keeps all files after the packet close loses the lock during its own undo', async () => {
    const f = await packetNode();
    const { deps, packetPath, draftPath, packet, draft } = f;
    const records = recordText([otherRecord]);
    deps.seed(recordStore, records);
    const listPath = '/state/factory/homes.json';
    const list = read(deps, listPath);
    const packetText = read(deps, packetPath);
    const closedPacket = join(layout.mergeClosingDir, `${packet.id}.json`);
    let filesAtLoss: Map<string, string> | undefined;
    let dirsAtLoss: Set<string> | undefined;
    const replaced = replaceOnRename(f, packetPath);
    const result = await apply({ ...replaced, fs: { ...replaced.fs, rename: async (from, to) => {
      const moved = await replaced.fs.rename(from, to);
      if (from === packetPath) {
        deps.seed(lock, 'another run');
        filesAtLoss = new Map(deps.files);
        dirsAtLoss = new Set(deps.dirs);
      }
      return moved;
    } } });
    expect(result.exit).toBe(1);
    expect(result.err).toContain('The apply record is not saved.');
    expect(result.err).toContain(relative(home, closedPacket));
    expect(read(deps, closedPacket)).toBe(packetText);
    expect(result.err).toContain('Do not commit yet.');
    expect(result.err).not.toContain('again');
    expect(deps.files.has(packetPath)).toBe(false);
    expect(read(deps, draftPath)).toBe(draft);
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
    expect(JSON.parse(read(deps, layout.nodeJson)).blocks[name]).toBe(packet.binding.to);
    expect(deps.files).toEqual(filesAtLoss);
    expect(deps.dirs).toEqual(dirsAtLoss);
    expect(read(deps, recordStore)).toBe(records);
    expect(read(deps, listPath)).toBe(list);
    expect(commits(deps)).toEqual([]);
  });

  it('keeps an in-place draft edit in closing before cleanup', async () => {
    const { deps, packet, draft } = await packetNode();
    const closedDraft = join(layout.mergeClosingDir, `${packet.id}.md`);
    const later = `${draft}\nA later draft note.`;
    const source: Deps = { ...deps, run: (...args) => {
      if (withoutStateWords(args[1]).includes('update-ref')) deps.rewrite(closedDraft, later);
      return deps.run(...args);
    } };
    const result = await apply(source);
    expect(deps.files.get(closedDraft)).toBe(later);
    expect(result).toMatchObject({ exit: 0, out: expect.stringContaining('a closed file changed during the run') });
    expect(result.out).toContain(relative(home, closedDraft));
    expect(findBlock(read(deps, layout.claudeMd)).body).toBe(draft);
  });

  it('does not let failed cleanup block the next close of the same packet', async () => {
    const f = await packetNode();
    const before = new Map(f.deps.files);
    const first = await apply(withFailingRemoves(f.deps, (path) => path.startsWith(`${layout.mergeClosingDir}/`)));
    expect(first).toMatchObject({ exit: 0, out: expect.stringContaining('could not be removed') });
    expect(first.out).not.toContain('packet apply');
    const closed = [...f.deps.files.keys()].filter((path) => path.startsWith(`${layout.mergeClosingDir}/`));
    expect(closed.sort()).toEqual(['json', 'md'].map((type) => join(layout.mergeClosingDir, `${f.packet.id}.${type}`)));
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

  it.each(['link', 'other owner', 'group write'] as const)('refuses the packets folder with %s', async (fault) => {
    const links: Record<string, string> = {};
    const { deps } = await packetNode({ links });
    const folder = layout.mergePacketsDir;
    if (fault === 'link') links[folder] = join(home, 'other-folder');
    if (fault === 'other owner') deps.owners.set(folder, (deps.uid ?? 0) + 1);
    if (fault === 'group write') deps.modes.set(folder, 0o720);
    const result = await stopped(deps);
    const reason = fault === 'link' ? 'it is not a plain folder' : 'it belongs to another user or other users can write it';
    const remedy = fault === 'link' ? 'Move this item away' : 'Use a folder that you own and that only you can write';
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(`cannot use ${folder}: ${reason}`) });
    expect(result.err).toContain(`${remedy}, then run "factory packet apply coordinator" again.`);
    expect(deps.prompts).toEqual([]);
  });

  it.each([
    { path: layout.stateDir, store: false, late: false },
    { path: layout.coordinatorDir, store: false, late: false },
    { path: layout.mergeDir, store: true, late: false },
    { path: layout.mergeClosingDir, store: true, late: true },
    { path: layout.nodeJson, store: false, late: false },
  ])('refuses a link at $path', async ({ path, store, late }) => {
    const links: Record<string, string> = {};
    const f = await packetNode({ links });
    const { deps } = f;
    const link = () => { links[path] = join(home, 'other-item'); };
    if (!late) link();
    const { watched, readPaths } = watchPrivateReads(f, late ? afterQuestion(deps, link) : deps);
    const result = await stopped(deps, watched);
    if (path === layout.stateDir) expect(readPaths).toEqual([]);
    const reason = store ? `cannot use ${path}: it is not a plain folder` : `${relative(home, path)} is a link`;
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining(reason) });
    expect(result.err).toContain(store ? 'Move this item away, then run "factory packet apply coordinator" again.'
      : 'Replace the link with a plain file inside the factory folder, then run "factory doctor".');
    expect(deps.prompts).toHaveLength(late || path === layout.nodeJson ? 1 : 0);
  });

  it.each([false, true])('refuses a link at the backup folder and keeps the owner text in the node (link after the question: %s)', async (late) => {
    const { deps } = await packetNode();
    let linked = !late;
    const source: Deps = { ...afterQuestion(deps, () => { linked = true; }), fs: { ...deps.fs,
      lstat: async (path) => linked && path === layout.backupsDir ? ok('link') : deps.fs.lstat(path) } };
    const result = await stopped(deps, source);
    expect(result).toMatchObject({ exit: 4, err: expect.stringContaining('.factory/backups is a link') });
    expect(result.err).toContain('Replace the link');
    expect(deps.prompts).toHaveLength(late ? 1 : 0);
  });

  it.each(['\n', '\r\n'])('takes the last line end of the draft file (%j) as the end of the file, not as a blank line', async (end) => {
    const same = await packetNode();
    same.deps.seed(same.draftPath, `${same.packet.incoming.replaceAll('\n', end)}${end}`);
    expect(await apply(same.deps)).toMatchObject({ exit: 0 });
    expect(findBlock(read(same.deps, layout.claudeMd))).toMatchObject({ body: same.packet.incoming, sha: sha256Hex(same.packet.incoming) });

    const blank = await packetNode();
    blank.deps.seed(blank.draftPath, `${blank.draft}${end}${end}`);
    expect(await apply(blank.deps)).toMatchObject({ exit: 0 });
    expect(findBlock(read(blank.deps, layout.claudeMd)).body).toBe(`${blank.draft}\n`);
  });

  it('keeps the safety block and each byte outside the block in a file with CRLF line ends', async () => {
    const { deps, draft } = await packetNode();
    const before = `Outside text.\n\n${read(deps, layout.claudeMd)}\nOutside end.\n`.replaceAll('\n', '\r\n');
    deps.seed(layout.claudeMd, before);
    expect(await apply(deps)).toMatchObject({ exit: 0 });
    const after = read(deps, layout.claudeMd);
    const [old, now, safety] = [findBlock(before), findBlock(after), findBlock(before, blockNames.safety)];
    expect(now.body).toBe(draft);
    expect(after.slice(0, now.start)).toBe(before.slice(0, old.start));
    expect(after.slice(now.end)).toBe(before.slice(old.end));
    expect(after).toContain(before.slice(safety.start, safety.end));
  });

  it('keeps a later owner edit and its base, and puts the packet and the draft back, after a failed commit', async () => {
    const { deps, packet, packetPath, draftPath, draft } = await packetNode();
    const base = join(layout.mergeBasesDir, packet.binding.newHash);
    deps.files.delete(base);
    const saved = [layout.nodeJson, packetPath].map((path) => read(deps, path));
    let later = '';
    const result = await apply({ ...deps, run: (tool, args, options) => {
      const words = withoutStateWords(args);
      if (words.includes('update-ref')) {
        later = `${read(deps, layout.claudeMd)}\nLater owner text.\n`;
        deps.seed(layout.claudeMd, later);
        return Promise.resolve(exited(1, '', 'commit error'));
      }
      return deps.run(tool, args, options);
    } });
    expect(result.exit).not.toBe(0);
    expect(result.err).toContain('coordinator/CLAUDE.md changed after the write. Your edit stays');
    expect(result.err).toContain(`Block ${name} has version ${packet.binding.to}, but .factory/node.json records version ${packet.binding.to + 1}.`);
    expect(result.err).toContain('The apply record is saved.');
    const partHint = `Do not commit yet. Make the files fit together with all the old text or all the new text. Keep each of your edits. ${stateSaveWords.checkFiles}.`;
    const output = result.err + result.out;
    expect(output).toContain(partHint);
    const rest = output.replace(partHint, '');
    expect(rest).not.toMatch(/\b(?:commit (?:yet|only|or|the|your|these|it)|(?:git|to|you|should|must|can) commit)\b|(?:^|[.!?]\s+)commit\b/i);
    expect(rest).not.toMatch(/\b(?:run\b[^\n]*\bagain|re-?run|retry)\b/i);
    expect(result.err).toContain('holds the old text of block coordinator');
    expect(later).toContain(draft);
    expect(read(deps, layout.claudeMd)).toBe(later);
    expect(read(deps, base)).toBe(packet.incoming);
    expect([layout.nodeJson, packetPath].map((path) => read(deps, path))).toEqual(saved);
    expect(read(deps, draftPath)).toBe(draft);
    expect(recordRows(deps)).toEqual([expect.objectContaining({ root: home })]);
  });
});
