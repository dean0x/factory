import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderBlock, sha256Hex } from '../../src/blocks/managed.js';
import { inspectBlocks } from '../../src/blocks/status.js';
import { blockNames, commands, maxFileBytes, mergeLimits, stateLock } from '../../src/names.js';
import { STATE_GITIGNORE } from '../../src/state/files.js';
import { layoutOf } from '../../src/state/layout.js';
import type { BlockTemplate } from '../../src/templates/types.js';
import { baseFilesFor, packetBindingOf, pruneBases, readBase } from '../../src/upgrade/merge-store.js';
import { mergePacketOf } from '../../src/upgrade/packet-data.js';
import { planBlock } from '../../src/upgrade/plan.js';
import { writeBlockPlans } from '../../src/upgrade/render.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';

const HOME = '/node';
const layout = layoutOf(HOME);
const entry: BlockTemplate = { name: blockNames.coordinator, version: 1, target: 'claudeFile', body: 'New role text.' };
const basePath = join(layout.mergeBasesDir, sha256Hex(entry.body));
const lockPath = join(layout.locksDir, `${stateLock.name}${stateLock.lock.suffix}`);

const makeDeps = (links: Record<string, string> = {}) => createFakeDeps({
  links, run: gitHandler({ repos: { [layout.stateDir]: {} } }).handler,
});

const make = async (deps = makeDeps(), templates: readonly BlockTemplate[] = [entry]) => {
  const blocks = templates.map((template) => renderBlock({ ...template, body: 'Old text.' }));
  deps.seed(layout.claudeMd, blocks.map((block) => block.ok ? block.value : '').join('\n\n'));
  deps.seed(layout.stateGitignoreFile, STATE_GITIGNORE);
  const changes = (await inspectBlocks(deps, HOME, templates)).map((status) => planBlock(status, false));
  return { changes, deps, before: deps.files.get(layout.claudeMd) };
};

const startWrites = (deps: FakeDeps, changes: Awaited<ReturnType<typeof make>>['changes']) =>
  writeBlockPlans(deps, HOME, changes, commands.start);

describe('the private merge store', () => {
  it('stores the rendered body by marker hash and keeps node state unchanged', async () => {
    const { deps, changes } = await make();
    deps.seed(layout.nodeJson, '{}');
    expect(await startWrites(deps, changes)).toEqual({ ok: true, value: true });
    expect(deps.files.get(basePath)).toBe(entry.body);
    expect(deps.modes.get(layout.mergeDir)).toBe(0o700);
    expect(deps.modes.get(layout.mergeBasesDir)).toBe(0o700);
    expect(deps.modes.get(basePath)).toBe(0o600);
    expect(deps.files.get(layout.nodeJson)).toBe('{}');
  });

  it('prepares bases only for coordinator, manager and context', async () => {
    const { deps } = await make();
    const templates = Object.values(blockNames).map((name) => ({ ...entry, name, body: name }));
    const bases = await baseFilesFor(deps, layout, templates, commands.start);
    expect(bases.ok && bases.value.map(({ text }) => text).sort())
      .toEqual(['context', 'coordinator', 'manager']);
  });

  it('uses only readable bases whose text matches the marker hash', async () => {
    const { deps } = await make();
    const hash = sha256Hex(entry.body);
    expect(await readBase(deps, layout, hash)).toBeNull();
    deps.seed(basePath, 'Different body.');
    expect(await readBase(deps, layout, hash)).toBeNull();
    deps.seed(basePath, entry.body);
    expect(await readBase(deps, layout, hash)).toBe(entry.body);
    deps.invalidUtf8.add(basePath);
    expect(await readBase(deps, layout, hash)).toBeNull();
  });

  it('does not use a base file that belongs to another user', async () => {
    const { deps } = await make();
    const hash = sha256Hex(entry.body);
    deps.seed(basePath, entry.body);
    expect(await readBase(deps, layout, hash)).toBe(entry.body);
    deps.owners.set(basePath, (deps.uid ?? 0) + 1);
    expect(await readBase(deps, layout, hash)).toBeNull();
  });

  it('does not use a base file over the byte limit even if its hash matches', async () => {
    const { deps } = await make();
    const body = 'x'.repeat(mergeLimits.maxBytes);
    const large = `${body}x`;
    const hash = sha256Hex(large);
    deps.seed(join(layout.mergeBasesDir, sha256Hex(body)), body);
    deps.seed(join(layout.mergeBasesDir, hash), large);
    expect(await readBase(deps, layout, sha256Hex(body))).toBe(body);
    expect(await readBase(deps, layout, hash)).toBeNull();
  });

  it.each(['wrong text', 'invalid UTF-8', 'over the size limit'])('repairs an existing base with %s', async (fault) => {
    const { deps, changes } = await make();
    deps.seed(basePath, fault === 'over the size limit' ? 'x'.repeat(mergeLimits.maxBytes + 1) : 'Old base text.');
    if (fault === 'invalid UTF-8') deps.invalidUtf8.add(basePath);
    const fs = { ...deps.fs, writeTextAtomic: async (...args: Parameters<typeof deps.fs.writeTextAtomic>) => {
      const wrote = await deps.fs.writeTextAtomic(...args);
      if (wrote.ok) deps.invalidUtf8.delete(args[0]);
      return wrote;
    } };
    expect(await writeBlockPlans({ ...deps, fs }, HOME, changes, commands.init)).toEqual({ ok: true, value: true });
    expect(await readBase(deps, layout, sha256Hex(entry.body))).toBe(entry.body);
    expect(deps.modes.get(basePath)).toBe(0o600);
  });

  it.each(['link', 'folder', 'other owner'])('names the item to remove when a base is a %s', async (fault) => {
    const deps = makeDeps(fault === 'link' ? { [basePath]: '/elsewhere' } : {});
    const { changes, before } = await make(deps);
    if (fault === 'folder') deps.seedDir(basePath);
    else deps.seed(basePath, entry.body);
    if (fault === 'other owner') deps.owners.set(basePath, (deps.uid ?? 0) + 1);
    expect(await writeBlockPlans(deps, HOME, changes, commands.init)).toEqual({ ok: false, error: {
      kind: 'safety',
      message: `cannot use .factory/merge/bases/${sha256Hex(entry.body)}: it is not a plain file of this user`,
      hint: 'Remove this item, then run "factory init" again.',
    } });
    expect(deps.files.get(layout.claudeMd)).toBe(before);
    expect(deps.atomicWrites).toEqual([]);
  });

  it('keeps a repaired base if the next write fails', async () => {
    const { deps, changes, before } = await make();
    deps.seed(basePath, entry.body);
    deps.modes.set(basePath, 0o644);
    const fs = { ...deps.fs, writeTextAtomic: async (...args: Parameters<typeof deps.fs.writeTextAtomic>) =>
      args[0] === layout.claudeMd ? { ok: false, error: { kind: 'failure', message: 'disk full' } } as const : deps.fs.writeTextAtomic(...args) };
    expect(await writeBlockPlans({ ...deps, fs }, HOME, changes, commands.init)).toEqual({ ok: false, error: { kind: 'failure', message: 'disk full' } });
    expect(deps.files.get(layout.claudeMd)).toBe(before);
    expect(deps.files.get(basePath)).toBe(entry.body);
    expect(deps.modes.get(basePath)).toBe(0o600);
  });

  it('refuses a role render when the state ignore file negates the merge folder', async () => {
    const { deps, changes, before } = await make();
    const rule = '!/merge/';
    const negated = `${STATE_GITIGNORE}${rule}\n`;
    deps.seed(layout.stateGitignoreFile, negated);
    const snapshot = new Map(deps.files);
    const result = await startWrites(deps, changes);
    expect(result).toMatchObject({ ok: false, error: {
      message: `.factory/.gitignore has a rule on line ${negated.split('\n').indexOf(rule) + 1} that includes the merge folder`,
      hint: 'Remove that line. Commit the change in .factory, then run "factory start" again.',
    } });
    expect(deps.files.get(layout.claudeMd)).toBe(before);
    expect(deps.files).toEqual(snapshot);
    expect(deps.dirs.has(layout.mergeDir)).toBe(false);
  });

  it.each(['link', 'other owner', 'group write', 'other write'])('refuses a store folder with %s', async (fault) => {
    const deps = makeDeps(fault === 'link' ? { [layout.mergeDir]: '/elsewhere' } : {});
    const { changes, before } = await make(deps);
    await deps.fs.mkdir(layout.mergeDir);
    if (fault === 'other owner') deps.owners.set(layout.mergeDir, (deps.uid ?? 0) + 1);
    if (fault === 'group write') deps.modes.set(layout.mergeDir, 0o720);
    if (fault === 'other write') deps.modes.set(layout.mergeDir, 0o702);
    expect(await startWrites(deps, changes)).toMatchObject({ ok: false, error: { message: expect.stringContaining(layout.mergeDir) } });
    expect(deps.files.get(layout.claudeMd)).toBe(before);
    expect(deps.files.has(basePath)).toBe(false);
  });

  describe.each([layout.mergeDir, layout.mergeBasesDir])('read and prune in %s', (folder) => {
    it.each(['link', 'other owner', 'group write', 'other write'])('refuses a folder with %s and leaves all files intact', async (fault) => {
      const links: Record<string, string> = {};
      const { deps } = await make(createFakeDeps({ links }));
      const hash = sha256Hex(entry.body);
      deps.seed(basePath, entry.body);
      expect(await readBase(deps, layout, hash)).toBe(entry.body);
      if (fault === 'link') links[folder] = '/elsewhere';
      if (fault === 'other owner') deps.owners.set(folder, (deps.uid ?? 0) + 1);
      if (fault === 'group write') deps.modes.set(folder, 0o720);
      if (fault === 'other write') deps.modes.set(folder, 0o702);
      const before = new Map(deps.files);
      const reason = fault === 'link' ? 'it is not a plain folder' : 'it belongs to another user or other users can write it';
      const hint = fault === 'link' ? 'Move this item away, then run "factory upgrade" again.'
        : 'Use a folder that you own and that only you can write, then run "factory upgrade" again.';
      expect(await readBase(deps, layout, hash)).toBeNull();
      expect(await pruneBases(deps, layout)).toEqual({ ok: false, error: { kind: 'safety', message: `cannot use ${folder}: ${reason}`, hint } });
      expect(deps.files).toEqual(before);
    });
  });

  it('keeps a change to the planned block when the state lock is taken', async () => {
    const { changes, deps, before } = await make();
    const owner = (before ?? '').replace('Old text.', 'Owner text.');
    const wrapped = { ...deps, fs: { ...deps.fs, writeTextExclusive: async (path: string, text: string, mode: number) => {
      if (path === lockPath) deps.seed(layout.claudeMd, owner);
      return deps.fs.writeTextExclusive(path, text, mode);
    } } };
    const result = await startWrites(wrapped, changes);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('changed during the run') } });
    expect(deps.files.get(layout.claudeMd)).toBe(owner);
    expect(deps.files.has(basePath)).toBe(false);
  });

  it('stops a planned add if the block is present when it takes the state lock', async () => {
    const { deps } = await make();
    deps.seed(layout.claudeMd, 'Owner text.\n');
    const changes = (await inspectBlocks(deps, HOME, [entry])).map((status) => planBlock(status, true));
    const rendered = renderBlock({ ...entry, body: 'Late block text.' });
    if (!rendered.ok) throw new Error(rendered.error.message);
    const late = `Owner text.\n${rendered.value}\n`;
    const wrapped = { ...deps, fs: { ...deps.fs, writeTextExclusive: async (path: string, text: string, mode: number) => {
      if (path === lockPath) deps.seed(layout.claudeMd, late);
      return deps.fs.writeTextExclusive(path, text, mode);
    } } };
    expect(changes.map(({ action }) => action)).toEqual(['add']);
    expect(await startWrites(wrapped, changes)).toMatchObject({ ok: false, error: {
      message: 'coordinator/CLAUDE.md changed during the run', hint: 'Run "factory start" again.',
    } });
    expect(deps.files.get(layout.claudeMd)).toBe(late);
    expect(deps.files.has(basePath)).toBe(false);
  });

  it('refuses a render that makes the coordinator file too large', async () => {
    const { changes, deps, before } = await make();
    const original = before ?? '';
    const padded = `${original}\n${'x'.repeat(maxFileBytes - Buffer.byteLength(original) - 1)}`;
    deps.seed(layout.claudeMd, padded);
    const result = await startWrites(deps, changes);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(`larger than ${maxFileBytes} bytes`) } });
    expect(deps.files.get(layout.claudeMd)).toBe(padded);
    expect(deps.files.has(basePath)).toBe(false);
  });

  it('keeps every base when the coordinator file is absent', async () => {
    const { deps } = await make();
    deps.seed(basePath, entry.body);
    deps.seed(layout.workerMd, 'Worker text.');
    await deps.fs.removeFile(layout.claudeMd);
    expect(await pruneBases(deps, layout)).toEqual({ ok: true, value: undefined });
    expect(deps.files.get(basePath)).toBe(entry.body);
  });

  it('prunes unused bases when only the worker file is absent', async () => {
    const { deps, changes } = await make();
    expect(await startWrites(deps, changes)).toEqual({ ok: true, value: true });
    const unused = join(layout.mergeBasesDir, sha256Hex('Unused body.'));
    deps.seed(unused, 'Unused body.');
    expect(await pruneBases(deps, layout)).toEqual({ ok: true, value: undefined });
    expect(deps.files.has(unused)).toBe(false);
    expect(deps.files.get(basePath)).toBe(entry.body);
  });

  it.each([false, true])('skips other JSON names and keeps all bases if a known packet is invalid: %s', async (invalid) => {
    const { deps, changes } = await make();
    expect(await startWrites(deps, changes)).toEqual({ ok: true, value: true });
    const base = 'Base named only by the packet.';
    const owner = 'Local text.';
    const binding = packetBindingOf({ ...entry, sha: sha256Hex(base), body: owner }, entry, base, sha256Hex('inputs'));
    const known = join(layout.mergePacketsDir, `${entry.name}.json`);
    const other = join(layout.mergePacketsDir, 'notes.json');
    const kept = join(layout.mergeBasesDir, sha256Hex(base));
    const unused = join(layout.mergeBasesDir, sha256Hex('Unused body.'));
    const packet = mergePacketOf(binding, base, owner, entry.body, [
      { kind: 'remove', line: owner }, { kind: 'insert', line: entry.body },
    ]);
    deps.seed(known, JSON.stringify(packet));
    deps.seed(other, '{}');
    deps.seed(kept, base);
    deps.seed(unused, 'Unused body.');
    if (invalid) deps.seed(known, '{');

    const result = await pruneBases(deps, layout);
    if (invalid) {
      expect(result).toMatchObject({ ok: false, error: {
        message: expect.stringContaining('coordinator.json: the merge packet is not valid JSON'),
        hint: expect.stringContaining('Move this item away, then run "factory upgrade" again.'),
      } });
    } else expect(result.ok).toBe(true);
    expect(deps.files.has(unused)).toBe(invalid);
    expect(deps.files.get(kept)).toBe(base);
    expect(deps.files.get(basePath)).toBe(entry.body);
    expect(deps.files.get(other)).toBe('{}');
  });

  it('names a way to reduce the store without loss of bases that markers name', async () => {
    const { deps, changes } = await make();
    expect(await startWrites(deps, changes)).toEqual({ ok: true, value: true });
    const extras = Array.from({ length: mergeLimits.maxPruneEntries }, (_, index) => `Old body ${index}.`);
    for (const text of extras) deps.seed(join(layout.mergeBasesDir, sha256Hex(text)), text);
    expect(await pruneBases(deps, layout)).toEqual({ ok: false, error: { kind: 'failure', message:
      '.factory/merge/bases exceeds the prune limit of 256 entries. ' +
      'Check the marker hashes in coordinator/CLAUDE.md and in .factory/roles/worker.md if present. ' +
      'Move entries that match no marker hash out of the base folder until 256 or fewer remain',
    } });
    const saved = extras[0] ?? '';
    const aside = join(HOME, sha256Hex(saved));
    expect((await deps.fs.rename(join(layout.mergeBasesDir, sha256Hex(saved)), aside)).ok).toBe(true);
    expect(await pruneBases(deps, layout)).toEqual({ ok: true, value: undefined });
    expect(await deps.fs.list(layout.mergeBasesDir)).toEqual({ ok: true, value: [sha256Hex(entry.body)] });
    expect(deps.files.get(basePath)).toBe(entry.body);
    expect(deps.files.get(aside)).toBe(saved);
  });

  it('keeps an owner edit between the locked parse and the write', async () => {
    const { changes, deps, before } = await make();
    const owner = `${before}\nOwner text.\n`;
    const wrapped = { ...deps, fs: { ...deps.fs, readTextLimited: async (...args: Parameters<typeof deps.fs.readTextLimited>) => {
      const result = await deps.fs.readTextLimited(...args);
      if (args[0] === layout.claudeMd) deps.seed(layout.claudeMd, owner);
      return result;
    } } };
    const result = await startWrites(wrapped, changes);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('changed during the run') } });
    expect(deps.files.get(layout.claudeMd)).toBe(owner);
    expect(deps.files.has(basePath)).toBe(false);
  });
});
