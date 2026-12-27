import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlocks, renderBlock, replaceBlock, sha256Hex, verifyBlock } from '../../src/blocks/managed.js';
import { inspectBlocks } from '../../src/blocks/status.js';
import { failure } from '../../src/cli/errors.js';
import { runCli } from '../../src/cli/run.js';
import type { Deps } from '../../src/core/deps.js';
import { ok } from '../../src/core/result.js';
import { blockNames, commands, env, maxFileBytes, mergeLimits, schemaIds, stateLock } from '../../src/names.js';
import { checkReport } from '../../src/report/build.js';
import { MERGE_GITIGNORE_LINE } from '../../src/state/files.js';
import { layoutOf, type Layout } from '../../src/state/layout.js';
import { blockInputOf, blockTemplatesFor } from '../../src/templates/index.js';
import { isChange, planBlock } from '../../src/upgrade/plan.js';
import { writeBlockPlans } from '../../src/upgrade/render.js';
import type { UpgradeSpec } from '../../src/upgrade/spec.js';
import { createFakeDeps, exited, withFailingRemoves, withFailingWrites, withFsWatch, type FakeDeps } from '../helpers/fake-deps.js';
import { gitHandler, noGitFilters, traceGitLimits, withoutStateWords } from '../helpers/git-fake.js';
import { currentSpec, loadConfig, runInit, runStart, runUpgrade } from '../helpers/package-registry.js';
import { expectPartSaveOutput } from '../helpers/part-save-output.js';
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
  blocksOf: (raw, setup) => {
    const result = currentSpec.blocksOf(raw, setup);
    if (!result.ok || !at.home.endsWith(`/${result.value.config.core.node.id}`)) return result;
    return ok({ ...result.value, templates: result.value.templates.map((template) =>
      template.name === name ? { ...template, body, version: version ?? template.version } : template) });
  },
});

const makeNode = async (terminal = false) => {
  const git = gitHandler();
  let run = git.handler;
  const deps = createFakeDeps({ cwd: HOME, env: { [env.stateHome]: '/state' }, run: (call) => run(call), stdinIsTTY: terminal, stdoutIsTTY: terminal });
  const init = await runInit(deps, {
    home: HOME, name: 'demo', layer: '1', ownerName: 'Test Owner', ownerGithub: undefined, projects: [], recipe: undefined,
  });
  expect(init.ok).toBe(true);
  run = gitHandler({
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
  runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [], ...options }, spec);
const valueOf = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const errorOf = (result: Awaited<ReturnType<typeof upgrade>>) => {
  if (result.ok) throw new Error('Expected a refusal');
  return result.error;
};
const atLock = (deps: FakeDeps, act: () => void) => withFsWatch(deps, (method, path) => {
  if (method === 'writeTextExclusive' && path === lock) act();
});
const baseFiles = (deps: FakeDeps) => [...deps.files].filter(([file]) => file.startsWith(`${layout.mergeBasesDir}/`)).sort();
const conflicted = base.replace('Line before owner edit.', 'A different package line.');

describe('upgrade merge', () => {
  it.each([
    ['terminal', true, false, false],
    ['no terminal', false, false, false],
    ['session', false, true, false],
    ['with yes', false, false, true],
  ] as const)('merges and asks no question: %s', async (_label, terminal, session, yes) => {
    const deps = await editedNode(terminal);
    const output = valueOf(await upgrade({ ...deps, env: { ...deps.env, ...(session ? { [env.session]: '1' } : {}) } }, specWith(incoming), { yes }));
    const block = blockOf(read(deps, layout.claudeMd));
    expect(output.json).toMatchObject({ schema: schemaIds.upgrade, changed: true, blocks: expect.arrayContaining([{ name: target, action: 'merge', from: block.version, to: block.version, renamedFrom: null }]) });
    expect(block.body).toBe(merged);
    expect(block.sha).toBe(sha256Hex(incoming));
    expect(verifyBlock(block)).toBe('edited');
    expect(read(deps, basePath(incoming))).toBe(incoming);
    expect(deps.prompts).toEqual([]);
    expect(JSON.stringify(output)).not.toMatch(/Local note|after update|packet/);
  });

  it('updates two role blocks in one run and keeps both new bases', async () => {
    const deps = await editedNode();
    const context = blockOf(read(deps, layout.claudeMd), blockNames.context);
    const nextContext = `${context.body}\n\nNew context line.`;
    const next = specWith(incoming);
    const spec: UpgradeSpec = { ...next, blocksOf: (...args) => {
      const result = next.blocksOf(...args);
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

  it.each([
    ['missing', 'There is no stored base for this block.'],
    ['corrupt', 'There is no stored base for this block.'],
    ['overlap', 'The new text conflicts with the edit.'],
  ] as const)('keeps the edit, writes nothing and names a command that replaces it: %s', async (kind, reason) => {
    const deps = await editedNode();
    const next = kind === 'overlap' ? conflicted : incoming;
    if (kind === 'missing') deps.files.delete(basePath(base));
    if (kind === 'corrupt') deps.seed(basePath(base), 'Different base text.');
    deps.seed(layout.claudeMd, `Local text outside the blocks.\n${read(deps, layout.claudeMd)}`);
    const before = new Map(deps.files);
    const version = blockOf(read(deps, layout.claudeMd)).version;
    const spec = specWith(next, layout, target, version + 1);
    const line = `block coordinator was edited, so factory keeps it. ${reason} Run "factory upgrade --overwrite coordinator" to replace it.`;
    for (const dryRun of [true, false]) {
      const output = valueOf(await upgrade(deps, spec, { dryRun }));
      expect(output.warnings).toEqual([line]);
      expect(output.failed).toBe(false);
      expect(output.json).toMatchObject({ schema: schemaIds.upgrade, changed: false, committed: false,
        blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'skip-edited' })]) });
      expect(JSON.stringify(output)).not.toMatch(/Local note|A different package line|after update/);
    }
    expect(deps.files).toEqual(before);

    const replaced = valueOf(await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [target] }, spec));
    expect(read(deps, join(HOME, String((replaced.json?.['blockBackups'] as readonly string[])[0])))).toBe(`${owner}\n`);
    expect(blockOf(read(deps, layout.claudeMd))).toMatchObject({ body: next, version: version + 1 });
    expect(read(deps, layout.claudeMd)).toContain('Local text outside the blocks.\n');
  });

  it('keeps a conflict and writes each other change of the same run', async () => {
    const deps = await editedNode();
    deps.seed(layout.stateGitignoreFile, read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, ''));
    const before = read(deps, layout.claudeMd);
    const output = valueOf(await upgrade(deps, specWith(conflicted)));
    expect(output.json).toMatchObject({ changed: true });
    expect(output.warnings).toContainEqual(expect.stringContaining('Run "factory upgrade --overwrite coordinator" to replace it.'));
    expect(read(deps, layout.claudeMd)).toBe(before);
    expect(read(deps, basePath(base))).toBe(base);
    expect(read(deps, layout.stateGitignoreFile).split('\n')).toContain(MERGE_GITIGNORE_LINE);
  });

  it.each([['nothing to change', false, incoming], ['a dry run', true, incoming], ['a merge', false, incoming]] as const)(
    'names each waiting packet file and leaves it in place: %s', async (name, dryRun, next) => {
      const deps = name === 'nothing to change' ? await makeNode() : await editedNode();
      const files = ['packets/coordinator.json', 'packets/coordinator-0123abcd.md', 'closing/89ab.json', 'closing/89ab.md-4567'];
      for (const file of files) deps.seed(join(layout.mergeDir, file), `Text of ${file}.\n`);
      const output = valueOf(await upgrade(deps, name === 'nothing to change' ? currentSpec : specWith(next), { dryRun }));
      const line = 'These packet files of an older version stay: .factory/merge/packets/coordinator-0123abcd.md, ' +
        '.factory/merge/packets/coordinator.json, .factory/merge/closing/89ab.json, .factory/merge/closing/89ab.md-4567. No command reads them. ' +
        'Move the text that you need into the block. Then you can delete the files.';
      expect(output.warnings.filter((text) => text.includes('packet'))).toEqual([line]);
      expect(output.json?.['packetFiles']).toEqual([
        '.factory/merge/packets/coordinator-0123abcd.md', '.factory/merge/packets/coordinator.json',
        '.factory/merge/closing/89ab.json', '.factory/merge/closing/89ab.md-4567',
      ]);
      expect(output.json).toMatchObject({ changed: name !== 'nothing to change' });
      for (const file of files) expect(read(deps, join(layout.mergeDir, file))).toBe(`Text of ${file}.\n`);
      if (name === 'a merge') expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
    },
  );

  it('goes on with a warning when it cannot list the packet folder', async () => {
    const deps = await editedNode();
    deps.seed(join(layout.mergeDir, 'packets', 'coordinator.json'), '{}');
    const output = valueOf(await upgrade({ ...deps, fs: { ...deps.fs,
      listLimited: async (path, limit) => path.endsWith('/packets') ? failure(`cannot list ${path}: EACCES`) : deps.fs.listLimited(path, limit),
    } }));
    expect(output.warnings).toContain(`Packet files of an older version can be there: cannot list ${join(layout.mergeDir, 'packets')}: EACCES.`);
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(merged);
  });

  it('names the old block name when a renamed block has a conflict', async () => {
    const deps = await editedNode();
    const oldName = 'old-role';
    const text = read(deps, layout.claudeMd);
    const block = blockOf(text);
    deps.seed(layout.claudeMd, replaceBlock(text, block,
      valueOf(renderBlock({ ...block, name: oldName }, block.sha))));
    const next = specWith(conflicted);
    const spec: UpgradeSpec = { ...next, blocksOf: (...args) => {
      const result = next.blocksOf(...args);
      return result.ok ? ok({ ...result.value, renames: [{ from: oldName, to: target }, ...result.value.renames] }) : result;
    } };
    const output = valueOf(await upgrade(deps, spec));
    expect(output.warnings).toContainEqual(expect.stringContaining('Run "factory upgrade --overwrite old-role" to replace it.'));
    expect(blockOf(read(deps, layout.claudeMd), oldName).body).toBe(owner);
    valueOf(await runUpgrade(deps, { home: HOME, dryRun: false, overwrite: [oldName] }, spec));
    expect(blockOf(read(deps, layout.claudeMd)).body).toBe(conflicted);
  });

  it('keeps an edit past the edit limit', async () => {
    const deps = await editedNode();
    const lines = Array.from({ length: mergeLimits.maxEdits + 1 }, (_, index) => `owner line ${index}`);
    seedBlock(deps, layout.claudeMd, target, base, lines.join('\n'));
    const before = new Map(deps.files);
    const output = valueOf(await upgrade(deps));
    expect(output.warnings).toContainEqual(expect.stringContaining('edit limit'));
    expect(deps.files).toEqual(before);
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

  it('refuses a file at the merge folder before backup for an upgrade of only the share list', async () => {
    const deps = await makeNode();
    deps.seed(layout.gitignoreFile, '/*\n!/factory.yaml\n');
    await deps.fs.remove(layout.mergeDir);
    deps.seed(layout.mergeDir, 'text\n');
    const before = new Map(deps.files);
    const result = await upgrade(deps, currentSpec);
    expect(result).toEqual({ ok: false, error: { kind: 'safety',
      message: `cannot use ${layout.mergeDir}: it is not a folder`,
      hint: 'Move this item away, then run "factory upgrade" again.',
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
    const result = valueOf(await runUpgrade(deps, { home: ROOT, tree: true, dryRun: false, overwrite: [] }, specWith(incoming, child)));
    expect(result.json).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ id: 'leaf', result: expect.objectContaining({
      blocks: expect.arrayContaining([expect.objectContaining({ name: target, action: 'skip-merge' })]),
    }) })]) });
    expect(result.lines.filter(({ text }) => text.includes('upgrade --home'))).toEqual([
      expect.objectContaining({ level: 'warn', text: expect.stringContaining(`factory upgrade --home ${LEAF}`) }),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Local note|after update|packet/);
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
    expect(report).not.toMatch(/Local note|after update|packet/);
  });

  it('keeps the lines of the root .gitignore out of the report that report and status write', async () => {
    const deps = await makeNode();
    const ownerLine = 'owner-only-share-rule';
    const original = read(deps, layout.gitignoreFile);
    deps.seed(layout.gitignoreFile, original.replace('/*\n', `/*\n${ownerLine}\n`));
    expect(read(deps, layout.gitignoreFile)).toContain(ownerLine);
    const cliDeps: Deps = { ...deps, run: async (command, args, options) =>
      command === 'tmux' && args.includes('has-session') ? exited(1) : deps.run(command, args, options) };
    const sink = captureSink();
    expect(await runCli(['upgrade', '--home', HOME], cliDeps, sink), sink.errors.join('')).toBe(0);
    expect(read(deps, layout.gitignoreFile).split('\n').slice(-2)).toEqual([ownerLine, '']);

    for (const command of [commands.report, commands.status]) {
      deps.seed(layout.reportFile, 'Old report.\n');
      const output = captureSink();
      expect(await runCli([command, '--home', HOME, '--json'], cliDeps, output), output.errors.join('')).toBe(0);
      const report = read(deps, layout.reportFile);
      const document: unknown = JSON.parse(report);
      expect(report, command).not.toContain(ownerLine);
      expect(valueOf(checkReport(document))).toMatchObject({ schema: schemaIds.report, id: 'demo' });
    }
  });

  it('writes the new state ignore rule under the lock before a base or the block', async () => {
    const deps = await editedNode();
    deps.seed(layout.stateGitignoreFile, read(deps, layout.stateGitignoreFile).replace(`${MERGE_GITIGNORE_LINE}\n`, ''));
    const order: string[] = [];
    const watched = withFsWatch(deps, (method, file) => {
      if (method === 'writeTextAtomic' && file === layout.stateGitignoreFile) order.push('ignore');
      else if (method === 'writeTextAtomic' && file === basePath(incoming)) order.push('base');
      else if (method === 'writeTextAtomic' && file === layout.claudeMd) order.push('block');
      else return;
      expect(deps.files.has(lock)).toBe(true);
    });
    valueOf(await upgrade(watched));
    expect(order).toEqual(['ignore', 'base', 'block']);
    expect(read(deps, layout.stateGitignoreFile)).toContain(MERGE_GITIGNORE_LINE);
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
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }))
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
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }))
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

    const { handler } = tmuxHandler({ sessions: { demo: HOME } });
    const startDeps = { ...deps, env: { ...deps.env, PATH: '/bin' }, run: (...args: Parameters<Deps['run']>) =>
      args[0] === 'tmux' ? Promise.resolve(handler({ command: args[0], args: args[1], cwd: args[2]?.cwd })) : deps.run(...args) };
    for (const tool of ['tmux', 'claude']) deps.seed(`/bin/${tool}`, '');
    expect(valueOf(await runStart(startDeps, { home: HOME, dryRun: false })).failed).toBe(false);
    expect(deps.warned).toContain('The block coordinator was edited, so it stays. Run "factory upgrade" to check for updates.');
    expectRole(`${local}${first}`, first);

    const nextDay = { ...deps, now: () => new Date(deps.now().getTime() + 60_000) };
    valueOf(await upgrade(nextDay, currentSpec));
    expectRole(`${local}${original.body}`, original.body);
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
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }))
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
      expect(git.log.calls.some(({ args }) => args.includes('status'))).toBe(false);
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
      expect(steps).toHaveLength(41);
      expect(steps.filter((ms) => ms === 15_000)).toHaveLength(4);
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
    const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }))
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
