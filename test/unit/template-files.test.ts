import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { requireStateRepoCommit } from '../../src/core/git.js';
import { guardSourceOf } from '../../src/guards/effective.js';
import { commands, guardIds, guardValues, maxFileBytes, mergeLimits } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { BLOCK_NAME_PATTERN } from '../../src/state/schema.js';
import { templateFiles, type TemplateFile } from '../../src/templates/index.js';
import { stateFileText } from '../../src/upgrade/apply.js';
import { checkTemplateFileBytes, planTemplateFiles, templateFileReadyHint, type TemplatePlanOptions } from '../../src/upgrade/template-files.js';
import { allBlocks } from '../helpers/blocks.js';
import { createFakeDeps, exited } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { currentSpec } from '../helpers/package-registry.js';

const pins = {
  'profile-format': ['2aee9f106ddc163374ce697e7dea6130a03f7051609945a7f822715862148577'],
  'roadmaps-readme': ['7bf9ee0545ef934565d5b71f91505328d1d904ddc242d8b3280d257c78b18ce5'],
};

it('uses separate record names for template files and blocks', () => {
  expect(templateFiles).toMatchObject([
    { name: 'profile-format', path: 'decision-profile/README-format.md' },
    { name: 'roadmaps-readme', path: 'roadmaps/README.md' },
  ]);
  for (const { name } of templateFiles) {
    expect(name).toMatch(BLOCK_NAME_PATTERN);
    expect(allBlocks.map((block) => block.name)).not.toContain(name);
  }
});

it.each(Object.entries(pins))('keeps the released text of %s at each version', (name, expected) => {
  const file = templateFiles.find((entry) => entry.name === name);
  if (file === undefined) throw new Error(`No release list for ${name}`);
  const remedy = 'Move the old text to bases. Raise the version. Add a pin. Never change an old pin.';
  expect(file.bases, remedy).toHaveLength(file.version - 1);
  expect([...file.bases, file.text].map((text) => createHash('sha256').update(text).digest('hex')), remedy).toEqual(expected);
});

const layout = layoutOf('/node');
const profile = { name: 'profile-format', path: 'decision-profile/README-format.md' };
const roadmaps = { name: 'roadmaps-readme', path: 'roadmaps/README.md' };
const path = join(layout.stateDir, profile.path);
const first = 'old rule\nshared\nend\n';
const latest = 'new rule\nshared\nend\n';
const edited = 'my rule\nshared\nend\n';
const second = { ...profile, version: 2, text: latest, bases: [first], oldHashes: [] };
const local: TemplatePlanOptions = { records: {}, overwrite: new Set(), sourceSchema: 2, tree: false };
const overwrite = { overwrite: new Set([profile.name]) };
const record = (version: number) => ({ records: { [profile.name]: version } });
const crlf = (text: string) => text.replaceAll('\n', '\r\n');
const plan = async (original: string | null, file: TemplateFile = second, options: Partial<TemplatePlanOptions> = {}) => {
  const deps = createFakeDeps();
  if (original !== null) deps.seed(join(layout.stateDir, file.path), original);
  const { plans, templateLines } = await planTemplateFiles(deps, layout, [file], { ...local, ...options });
  return { file: plans[0], templateLines };
};

const fixture = (file: typeof profile) => readFileSync(new URL(`../fixtures/node-0.1.0/.factory/${file.path}`, import.meta.url), 'utf8');
const oldProfile = fixture(profile);
const earlyProfile = oldProfile.replace('These are merges, releases and priorities.',
  'These are the approval points of the recipe that the owner did not delegate, and priorities.');

it.each([
  ['the first roadmaps README', roadmaps.name, fixture(roadmaps)],
  ['the first profile format', profile.name, oldProfile],
  ['the next profile format', profile.name, earlyProfile],
])('replaces %s when there is no record', async (_label, name, original) => {
  const file = templateFiles.find((item) => item.name === name);
  if (file === undefined) throw new Error(`No release list for ${name}`);
  expect((await plan(original, file)).file).toMatchObject({ action: 'replace', original, template: { name, version: 1 } });
});

it.each([
  ['absent without overwrite', null, {}, 'absent', { level: 'text', text: /is absent/ }],
  ['overwrite before absent', null, overwrite, 'replace', undefined],
  ['overwrite before CR', crlf(edited), overwrite, 'replace', undefined],
  ['current text before overwrite', latest, overwrite, 'current', undefined],
  ['newer record before overwrite', edited, { ...record(3), ...overwrite }, 'skip', { level: 'warn', text: /version 3.*Install/ }],
  ['newer record before current text', latest, record(3), 'skip', { level: 'warn', text: /version 3.*Install/ }],
  ['newer record before base text', first, record(3), 'skip', { level: 'warn', text: /version 3.*Install/ }],
  ['CR before merge', crlf(edited), {}, 'skip', { level: 'warn', text: /CR.*LF.*--overwrite profile-format/ }],
  ['CRLF base before merge', crlf(first), {}, 'skip', { level: 'warn', text: /CR.*LF.*--overwrite profile-format/ }],
  ['current text before CR', crlf(latest), {}, 'current', undefined],
  ['current record before CR', crlf(edited), record(2), 'owner-text', undefined],
  ['base text before tree', first, { tree: true }, 'replace', undefined],
  ['tree before merge', edited, { tree: true }, 'keep', { level: 'warn', text: /was edited.*factory upgrade --home \/node/ }],
] as const)('uses the correct action for %s', async (_label, original, options, action, line) => {
  const result = await plan(original, second, options);
  if (action === 'replace') {
    expect(result.file).toMatchObject({ action, original, text: latest, template: { version: 2 } });
  } else {
    expect(result.file).toEqual({ action, template: second, ...(line === undefined ? {} : {
      line: { level: line.level, text: expect.stringMatching(line.text) },
    }) });
  }
  expect(result.templateLines()).toEqual([]);
});

it.each([
  ['linked file', { [path]: '/target' }, false, edited, /README-format\.md is a link.*Replace the link/],
  ['linked folder', { [dirname(path)]: '/target' }, false, edited, /decision-profile is a link.*Replace the link/],
  ['bad UTF-8', {}, true, edited, /not valid UTF-8.*plain UTF-8/],
  ['oversize file', {}, false, 'x'.repeat(maxFileBytes + 1), /larger than 1048576 bytes.*try again/i],
] as const)('does not overwrite a file with a %s', async (_label, links, invalidUtf8, original, message) => {
  expect((await plan(original.slice(0, maxFileBytes), second, overwrite)).file).toMatchObject({ action: 'replace' });
  const deps = createFakeDeps({ links });
  deps.seed(path, original);
  if (invalidUtf8) deps.invalidUtf8.add(path);
  const sibling = { ...second, ...roadmaps };
  deps.seed(join(layout.stateDir, sibling.path), first);
  const result = await planTemplateFiles(deps, layout, [second, sibling], { ...local, ...overwrite });
  expect(result.plans).toEqual([
    { action: 'skip', template: second, line: { level: 'warn', text: expect.stringMatching(message) } },
    { action: 'replace', template: sibling, original: first, text: latest },
  ]);
  expect(result.plans[0]).toMatchObject({ line: { text: expect.stringContaining('.factory/decision-profile/README-format.md') } });
});

it('skips even with overwrite when the needed base is absent', async () => {
  expect((await plan(edited, second, overwrite)).file).toMatchObject({ action: 'replace' });
  expect((await plan(edited, { ...second, bases: [] }, overwrite)).file).toEqual({
    action: 'skip', template: { ...second, bases: [] },
    line: { level: 'warn', text: expect.stringMatching(/no text for version 1.*Install/) },
  });
});

it.each([
  [first.slice(0, -1), 'replace', latest],
  [`${first}\n`, 'merge', `${latest}\n`],
  ['old rule\nshared\nend\nowner line', 'merge', 'new rule\nshared\nend\nowner line'],
  ['old rule\nshared\nend\nowner line\n', 'merge', 'new rule\nshared\nend\nowner line\n'],
] as const)('uses the raw original and keeps the owner line ends for %j', async (original, action, text) => {
  const result = await plan(original);
  expect(result.file).toMatchObject({ action, original, text });
});

it.each([{}, record(1)])('uses a newer matching base with record options %j', async (options) => {
  const third = { ...second, version: 3, bases: [first, latest], text: 'newer rule\nshared\nend\n' };
  expect((await plan(latest, third, options)).file).toMatchObject({ action: 'replace', text: 'newer rule\nshared\nend\n' });
});

it.each([first, oldProfile])('keeps old text at the current record, and applies the update after a revert', async (original) => {
  const file = { ...second, oldHashes: [createHash('sha256').update(oldProfile).digest('hex')] };
  expect((await plan(original, file, record(2))).file).toEqual({ action: 'owner-text', template: file });
  expect((await plan(original, file)).file).toMatchObject({ action: 'replace', text: latest });
});

it.each(['schema 1', 'tree'])('keeps the edit in %s and uses version 1 at the next home upgrade', async (kind) => {
  const one = { ...roadmaps, version: 1, bases: [], text: first, oldHashes: [] };
  const two = { ...one, version: 2, bases: [first], text: latest };
  const original = 'old rule\nshared\nmy end\n';
  const before = await plan(original, kind === 'schema 1' ? one : two, kind === 'schema 1' ? { sourceSchema: 1 } : { tree: true });
  const message = kind === 'schema 1' ? /was edited.*old names.*factory help words/ : /was edited.*factory upgrade --home \/node/;
  expect(before.file).toEqual({ action: 'keep', template: kind === 'schema 1' ? one : two,
    line: { level: 'warn', text: expect.stringMatching(message) } });
  expect((await plan(original, one)).file).toEqual({ action: 'owner-text', template: one });
  expect((await plan(original, two)).file).toMatchObject({ action: 'merge', text: 'new rule\nshared\nmy end\n' });
});

it('reports only skipped package lines, then the remedy, with an optional backup path', async () => {
  const result = await plan(edited);
  expect(result.file).toMatchObject({ action: 'conflict', original: edited, text: edited, skipped: ['+ new rule'] });
  const skipped = '+ new rule\n.factory/decision-profile/README-format.md has a conflict. Factory kept your edits and skipped the package lines above.';
  const remedy = 'Run "factory upgrade --overwrite profile-format" to take the package text.';
  expect(result.templateLines()).toEqual([{ level: 'warn', text: `${skipped} ${remedy}` }]);
  expect(result.templateLines('.factory/backups/save')).toEqual([{ level: 'warn',
    text: `${skipped} The backup is in .factory/backups/save/.factory/decision-profile/README-format.md. ${remedy}` }]);
});

it('lists a package removal that the owner version still holds', async () => {
  const result = await plan('my note\nold rule\nshared\nend\n', { ...second, text: 'shared\nend\n' });
  expect(result.file).toMatchObject({ action: 'conflict', skipped: ['- old rule'], text: 'my note\nold rule\nshared\nend\n' });
});

it('keeps the owner location of a shared addition with no skipped line', async () => {
  const result = await plan('a\nx\nb\nc\nd\ne\n', { ...second, bases: ['a\nb\nc\nd\ne\n'], text: 'a\nb\nx\nc\nD\ne\n' });
  expect(result.file).toMatchObject({ action: 'merge', text: 'a\nx\nb\nc\nD\ne\n' });
  expect(result.templateLines()).toEqual([{ level: 'warn', text: 'Read .factory/decision-profile/README-format.md after the merge.' }]);
});

it('writes file versions even when no managed block changes', () => {
  const raw = { schema_version: 2, created_with: '0.6.0', blocks: { 'work-rules': 3 } };
  expect(stateFileText({ kind: 'current', version: 2, raw, text: null }, currentSpec, [], [second])).toEqual({
    ok: true, value: `${JSON.stringify({ ...raw, blocks: { 'work-rules': 3, 'profile-format': 2 } }, null, 2)}\n`,
  });
  expect(currentSpec.templateFiles.map(({ name }) => name)).toEqual(['profile-format', 'roadmaps-readme']);
});

const repo = "/node's folder/.factory";
const git = "git -C '/node'\\''s folder/.factory' --work-tree=.";
const commit = `Run "${git} commit -m 'Keep my edit' -- decision-profile/README-format.md"`;
const add = `Run "${git} add -f -- decision-profile/README-format.md && ${git} commit -m 'Keep my edit' -- decision-profile/README-format.md"`;
const diff = `Review the staged edit with "${git} diff --cached -- decision-profile/README-format.md". Commit or remove the staged edit first.`;
const again = ' Then run "factory upgrade" again.';
const editedPath = '.factory/decision-profile/README-format.md';

it.each([
  ['an edit', first, edited, edited, undefined, add],
  ['an ignored file without an entry', null, edited, edited, undefined, add],
  ['an absent file that HEAD holds', first, null, null, undefined, commit],
  ['staged text that differs from the later edit', first, edited, edited, true, diff],
  ['an open edit in a record-only conflict', first, edited, edited, undefined, add],
  ['a later write', edited, edited, latest, undefined, 'changed'],
  ['a later creation', null, null, latest, undefined, 'changed'],
  ['an unreadable blob id', edited, edited, edited, undefined, 'read error'],
] as const)('refuses %s before a template file update', async (label, saved, original, live, staged, hint) => {
  const fixture = gitHandler({ saves: { [repo]: { files: saved === null ? {} : { [profile.path]: saved } } } });
  const deps = createFakeDeps({ cwd: dirname(repo), run: fixture.handler });
  deps.seedDir(join(repo, '.git'));
  const ready = await requireStateRepoCommit(deps, repo, [profile.path], 'the upgrade', commands.upgrade);
  if (!ready.ok) throw new Error(ready.error.message);
  const file = join(repo, profile.path);
  const at = layoutOf(dirname(repo));
  if (saved !== null) deps.seed(file, saved);
  const replacement = { template: second, action: 'replace', original: saved, text: latest } as const;
  expect(await checkTemplateFileBytes(deps, at, [replacement], ready.value)).toEqual({ ok: true, value: undefined });
  if (live === null) await deps.fs.removeFile(file);
  else deps.seed(file, live);
  const faulty = { ...deps, run: async (...args: Parameters<typeof deps.run>) => {
    if (hint === 'read error' && args[1].includes('hash-object')) return exited(0, '');
    if (staged && args[1].includes('--stage')) return exited(0, `100644 ${'1'.repeat(40)} 0\t${profile.path}\0`);
    return deps.run(...args);
  } };
  const update = label === 'an open edit in a record-only conflict'
    ? { template: second, action: 'conflict', original: edited, text: edited, skipped: ['+ new rule'] } as const
    : { ...replacement, original };
  expect(await checkTemplateFileBytes(faulty, at, [update], ready.value)).toEqual({ ok: false, error: { kind: 'failure', ...(hint === 'changed' ? {
    message: `${editedPath} changed during the run`,
    hint: 'In .factory, use "git status", "git diff" and "git diff --cached" to check the files. Run "factory upgrade" again.',
  } : hint === 'read error' ? {
    message: `${editedPath}: cannot get the id of the state text: git printed an invalid object id`,
  } : { message: `${editedPath} has uncommitted changes`, hint: `${hint}${hint === diff ? '' : '.'}${again}` }) } });
});

it.each([
  [' M decision-profile/README-format.md\0', `${add}.${again}`],
  [' D decision-profile/README-format.md\0', `${commit}.${again}`],
  ['MM decision-profile/README-format.md\0', `${diff}${again}`],
  ['MM decision-profile/README-format.md\0M  unrelated\0', null],
  ['D  decision-profile/README-format.md\0', null],
] as const)('uses the ready hint for status %j', async (status, hint) => {
  const fixture = gitHandler({ status: { [repo]: status } });
  const deps = createFakeDeps({ cwd: dirname(repo), run: fixture.handler });
  deps.seedDir(join(repo, '.git'));
  expect(await requireStateRepoCommit(deps, repo, [profile.path], 'the upgrade', commands.upgrade, {
    dirtyHint: templateFileReadyHint(repo, templateFiles),
  })).toMatchObject({ ok: false, error: { hint: hint ??
    'In .factory, use "git status", "git diff" and "git diff --cached" to check the files before you commit. Then run "factory upgrade" again.' } });
});

it.each([
  ['h', '--no-assume-unchanged', guardValues.on], ['h', '--no-assume-unchanged', guardValues.off],
  ['S', '--no-skip-worktree', guardValues.on], ['S', '--no-skip-worktree', guardValues.off],
])('refuses the %s index mark with the Git guard %s / %s', async (mark, flag, value) => {
  const fixture = gitHandler({ saves: { [repo]: { files: { [profile.path]: first } } } });
  const deps = createFakeDeps({ cwd: dirname(repo), run: fixture.handler });
  deps.seedDir(join(repo, '.git'));
  const guards = guardSourceOf({ home: dirname(repo), values: { [guardIds.gitSafety]: value }, state: null });
  const check = (run: typeof deps.run) => requireStateRepoCommit({ ...deps, guards, run }, repo, [profile.path], 'the upgrade', commands.upgrade);
  expect(await check(deps.run)).toMatchObject({ ok: true });
  expect(await check(async (...args) => args[1].includes('-v') ? exited(0, `${mark} ${profile.path}\0`) : deps.run(...args)))
    .toMatchObject({ ok: false, error: { message: 'an index mark in .factory hides the edits of these files: decision-profile/README-format.md',
      hint: expect.stringContaining(`Remove the mark with "git -C .factory update-index ${flag} decision-profile/README-format.md".`),
    } });
});

it('does not show owner text when the edit limit prevents a merge', async () => {
  const withinLimit = `shared\nend\nprivate owner note\n${'extra\n'.repeat(mergeLimits.maxEdits - 2)}`;
  expect((await plan(withinLimit)).file).toMatchObject({ action: 'conflict', skipped: ['+ new rule'] });
  const result = await plan(`${withinLimit}extra\n`);
  expect(result.file).toEqual({ action: 'skip', template: second, line: { level: 'warn',
    text: '.factory/decision-profile/README-format.md exceeds the merge edit limit. Run "factory upgrade --overwrite profile-format" to take the package text.' } });
  expect(result.templateLines()).toEqual([]);
});

it('keeps each owner-only line across small generated merges', async () => {
  const bodies = (alphabet: readonly string[]) => ['', ...alphabet, ...alphabet.flatMap((a) => alphabet.map((b) => `${a}\n${b}`))];
  for (const base of bodies(['a', 'b'])) {
    for (const incoming of bodies(['a', 'b'])) {
      if (base === incoming) continue;
      for (const owner of bodies(['a', 'b', 'x', 'y'])) {
        if (owner === base || owner === incoming) continue;
        const { file } = await plan(owner, { ...second, bases: [`${base}\n`], text: `${incoming}\n` });
        if (file?.action !== 'merge' && file?.action !== 'conflict') throw new Error(`No merge for ${JSON.stringify({ base, owner, incoming })}`);
        const released = new Set([...base.split('\n'), ...incoming.split('\n')]);
        for (const line of owner.split('\n').filter((item) => !released.has(item))) {
          expect(file.text.split('\n').filter((item) => item === line).length).toBeGreaterThanOrEqual(owner.split('\n').filter((item) => item === line).length);
        }
      }
    }
  }
});
