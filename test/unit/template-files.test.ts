import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderBlock, sha256Hex } from '../../src/blocks/managed.js';
import { changeStateIndex, requireStateRepoCommit, stateBlobId } from '../../src/core/git.js';
import { commands, maxFileBytes, mergeLimits } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { BLOCK_NAME_PATTERN } from '../../src/state/schema.js';
import { templateFiles, type TemplateFile } from '../../src/templates/index.js';
import { stateFileText } from '../../src/upgrade/apply.js';
import { stoppedRunFiles } from '../../src/upgrade/stopped-run.js';
import { checkTemplateFileBytes, planTemplateFiles, type TemplatePlanOptions } from '../../src/upgrade/template-files.js';
import { allBlocks } from '../helpers/blocks.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { gitHandler } from '../helpers/git-fake.js';
import { currentSpec } from '../helpers/package-registry.js';

const pins = {
  'profile-format': [
    '2aee9f106ddc163374ce697e7dea6130a03f7051609945a7f822715862148577',
    '183bf29150ce30b4563aa6d4d0a06fd1274eb7c92050303e7def3b6eda12d414',
    'f4c28e2e6639a0719e25b13f6cededade2013fa62678b87d8b1657e7c86bead7',
  ],
  'roadmaps-readme': [
    '7bf9ee0545ef934565d5b71f91505328d1d904ddc242d8b3280d257c78b18ce5',
    '1801881672fac0bc418bf2b7236080c970c2810dbcd83543b38a8351291c617d',
  ],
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
const plan = async (original: string | null, file: TemplateFile = second, options: Partial<TemplatePlanOptions> = {}, node = layout) => {
  const deps = createFakeDeps();
  if (original !== null) deps.seed(join(node.stateDir, file.path), original);
  const { plans, templateLines } = await planTemplateFiles(deps, node, [file], { ...local, ...options });
  return { file: plans[0], templateLines };
};

it('recovers only package files after a stop, not later edits or a deleted worker block', async () => {
  const oldNode = '{"blocks":{"safety":1}}';
  const node = '{"blocks":{}}';
  const oldWorker = renderBlock({ name: 'worker', version: 1, body: 'Old worker text.' });
  if (!oldWorker.ok) throw new Error(oldWorker.error.message);
  const files = { 'node.json': oldNode, 'roles/worker.md': oldWorker.value, [profile.path]: first };
  const git = gitHandler({ saves: { [layout.stateDir]: { files } } });
  const deps = createFakeDeps({ run: git.handler });
  deps.seedDir(join(layout.stateDir, '.git'));
  deps.seed(layout.nodeJson, node);
  deps.seed(layout.workerMd, '');
  deps.seed(path, latest);
  const { plans } = await planTemplateFiles(deps, layout, [second], local);
  const recover = () => stoppedRunFiles(deps, layout, node, [], plans);
  expect(await recover()).toEqual({ ok: true, value: [
    { path: layout.nodeJson, text: node, expected: node },
    { path, text: latest, expected: latest },
  ] });
  deps.seed(path, edited);
  deps.seed(layout.nodeJson, '{"blocks":{},"created_with":"later"}');
  expect(await recover()).toEqual({ ok: true, value: [] });
});

describe('the worker file of a stopped upgrade', () => {
  const template = { name: 'worker', version: 2, target: 'workerFile', body: 'New worker text.' } as const;
  const oldBody = 'Old worker text.';
  const blockText = (block: { name: string; version: number; body: string }, hash?: string): string => {
    const rendered = renderBlock(block, hash);
    if (!rendered.ok) throw new Error(rendered.error.message);
    return rendered.value;
  };
  const packageText = `${blockText(template)}\n`;
  const nodeState = (keys: object = {}) => JSON.stringify({ blocks: { worker: 2 }, ...keys });
  /** The commit holds version 1 of the worker block and the record of a retired block. The disk holds the given texts. */
  const recover = async (worker: string, node = nodeState()) => {
    const files = {
      'node.json': '{"blocks":{"worker":1,"safety":1}}',
      'roles/worker.md': `${blockText({ name: 'worker', version: 1, body: oldBody })}\n`,
    };
    const deps = createFakeDeps({ run: gitHandler({ saves: { [layout.stateDir]: { files } } }).handler });
    deps.seedDir(join(layout.stateDir, '.git'));
    deps.seed(layout.nodeJson, node);
    deps.seed(layout.workerMd, worker);
    return stoppedRunFiles(deps, layout, node, [template], []);
  };
  const recovered = (path: string, text: string) => ({ path, text, expected: text });

  it('is in the result when it holds the text of the package', async () => {
    expect(await recover(packageText)).toEqual({ ok: true, value: [
      recovered(layout.nodeJson, nodeState()), recovered(layout.workerMd, packageText),
    ] });
  });

  it.each([
    ['an owner line outside the block', `My own line.\n${packageText}`],
    ['a block body that does not agree with the hash of its marker', `${blockText(template, sha256Hex(oldBody))}\n`],
  ])('is not in the result with %s', async (_name, worker) => {
    expect(await recover(worker)).toEqual({ ok: true, value: [recovered(layout.nodeJson, nodeState())] });
  });

  it('gives no file when another key of the node state changed too', async () => {
    expect(await recover(packageText, nodeState({ created_with: 'later' }))).toEqual({ ok: true, value: [] });
  });
});

it.each([
  ['is no git repo', false],
  ['has no commit', true],
])('recovers no file and does not stop when the state folder %s', async (_name, repo) => {
  const deps = createFakeDeps({ run: (call) => repo
    ? gitHandler({ saves: { [layout.stateDir]: {} } }).handler(call)
    : { ok: true, value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' } } });
  if (repo) deps.seedDir(join(layout.stateDir, '.git'));
  const node = '{"blocks":{}}';
  deps.seed(layout.nodeJson, node);
  expect(await stoppedRunFiles(deps, layout, node, [], [])).toEqual({ ok: true, value: [] });
});

const fixture = (file: typeof profile) => readFileSync(new URL(`../fixtures/node-0.1.0/.factory/${file.path}`, import.meta.url), 'utf8');
it('updates the roadmaps README without its Rules section', async () => {
  const file = templateFiles.find((item) => item.name === roadmaps.name);
  if (file === undefined) throw new Error('No roadmaps template');
  const { file: update } = await plan(fixture(roadmaps), file);
  expect(update).toMatchObject({ action: 'replace', template: { version: 2 } });
  expect(update).toHaveProperty('text', expect.stringContaining('how we know that each step is done.\n\n## Template\n'));
});

it('keeps an owner note when it updates the roadmaps README', async () => {
  const file = templateFiles.find((item) => item.name === roadmaps.name);
  const released = file?.bases[0];
  if (file === undefined || released === undefined) throw new Error('No version 1 roadmaps template');
  const original = `${released}\nSee \`release.md\` for the schedule.\n`;
  const { file: update } = await plan(original, file, { records: { 'roadmaps-readme': 1 } });
  expect(update).toMatchObject({ action: 'merge', template: { version: 2 } });
  expect(update).toHaveProperty('text', expect.stringContaining('how we know that each step is done.\n\n## Template\n'));
  expect(update).toHaveProperty('text', expect.stringMatching(/See `release\.md` for the schedule\.\n$/));
});

const oldProfile = fixture(profile);
const earlyProfile = oldProfile.replace('These are merges, releases and priorities.',
  'These are the approval points of the recipe that the owner did not delegate, and priorities.');

const profileFormat = (): { readonly file: TemplateFile; readonly released: string } => {
  const file = templateFiles.find((item) => item.name === profile.name);
  const released = file?.bases[1];
  if (file === undefined || released === undefined) throw new Error('No version 2 profile format');
  // Only version 2 has both of these texts.
  expect(released).toContain('## Update procedure');
  expect(released).toContain('decided_by: name ');
  return { file, released };
};

it('gives a profile format of version 2 with no edit the text of version 3', async () => {
  const { file, released } = profileFormat();
  const { file: update } = await plan(released, file, { records: { 'profile-format': 2 } });
  expect(update).toMatchObject({ action: 'replace', original: released, text: file.text, template: { version: 3 } });
  expect(file.text).not.toContain('Update procedure');
});

it('keeps an owner note when it updates a profile format of version 2', async () => {
  const { file, released } = profileFormat();
  const note = '- **parked**: a principle that the owner does not use now.\n';
  const original = released.replace('### Scope\n', `${note}\n### Scope\n`);
  expect(original).not.toBe(released);
  const { file: update } = await plan(original, file, { records: { 'profile-format': 2 } });
  expect(update).toMatchObject({ action: 'merge', template: { version: 3 } });
  const merged = file.text.replace('### Scope\n', `${note}\n### Scope\n`);
  expect(update).toHaveProperty('text', merged);
});

it.each([
  ['the first roadmaps README', roadmaps.name, 2, fixture(roadmaps)],
  ['the first profile format', profile.name, 3, oldProfile],
  ['the next profile format', profile.name, 3, earlyProfile],
])('replaces %s when there is no record', async (_label, name, version, original) => {
  const file = templateFiles.find((item) => item.name === name);
  if (file === undefined) throw new Error(`No release list for ${name}`);
  expect((await plan(original, file)).file).toMatchObject({
    action: 'replace', original, template: { name, version },
  });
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
  ['tree before CR', crlf(edited), { tree: true }, 'keep', { level: 'warn', text: /was edited.*factory upgrade --home \/node/ }],
] as const)('uses the correct action for %s', async (_label, original, options, action, line) => {
  const result = await plan(original, second, options);
  if (action === 'replace') {
    expect(result.file).toMatchObject({ action, original, text: latest, template: { version: 2 } });
  } else if (action === 'current') {
    expect(result.file).toEqual({ action, template: second, currentText: original });
  } else {
    expect(result.file).toEqual({ action, template: second, ...(line === undefined ? {} : {
      line: { level: line.level, text: expect.stringMatching(line.text), ...(action === 'keep' ? { fullWidth: true } : {}) },
    }) });
  }
  expect(result.templateLines()).toEqual([]);
});

it.each([
  ['bad UTF-8', true, edited, /not valid UTF-8.*plain UTF-8/],
  ['oversize file', false, 'x'.repeat(maxFileBytes + 1), /larger than 1048576 bytes.*try again/i],
] as const)('does not overwrite a file with a %s', async (_label, invalidUtf8, original, message) => {
  expect((await plan(original.slice(0, maxFileBytes), second, overwrite)).file).toMatchObject({ action: 'replace' });
  const deps = createFakeDeps();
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

it.each([
  ['file', { [path]: '/target' }, '/target'],
  ['folder', { [dirname(path)]: '/target' }, join('/target', basename(path))],
])('updates a file behind a linked %s as any other file', async (_label, links, target) => {
  const deps = createFakeDeps({ links });
  deps.seed(target, first);
  const result = await planTemplateFiles(deps, layout, [second], local);
  expect(result.plans).toEqual([{ action: 'replace', template: second, original: first, text: latest }]);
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
    line: { level: 'warn', text: expect.stringMatching(message), ...(kind === 'tree' ? { fullWidth: true } : {}) } });
  expect((await plan(original, one)).file).toEqual({ action: 'owner-text', template: one });
  expect((await plan(original, two)).file).toMatchObject({ action: 'merge', text: 'new rule\nshared\nmy end\n' });
});

it('reports only skipped package lines, then the remedy, with an optional backup path', async () => {
  const result = await plan(edited);
  expect(result.file).toMatchObject({ action: 'conflict', original: edited, text: edited, skipped: ['+ new rule'] });
  const skipped = '+ new rule\n.factory/decision-profile/README-format.md has a conflict. Your edits stay. The package lines above were skipped.';
  const remedy = 'Run "factory upgrade --overwrite profile-format" to take the package text.';
  expect(result.templateLines()).toEqual([{ level: 'warn', text: `${skipped} ${remedy}` }]);
  expect(result.templateLines('.factory/backups/save')).toEqual([{ level: 'warn',
    text: `${skipped} The backup is in .factory/backups/save/.factory/decision-profile/README-format.md. ${remedy}` }]);
});

it('lists a package removal that the owner version still holds', async () => {
  const result = await plan('my note\nold rule\nshared\nend\n', { ...second, text: 'shared\nend\n' });
  expect(result.file).toMatchObject({ action: 'conflict', skipped: ['- old rule'], text: 'my note\nold rule\nshared\nend\n' });
});

it('does not report a clean removal when the same line stays elsewhere', async () => {
  const result = await plan(`${edited}shared\n`, { ...second, bases: [`${first}shared\n`] });
  expect(result.file).toMatchObject({ action: 'conflict', text: edited, skipped: ['+ new rule'] });
});

it('keeps the owner location of a shared addition with no skipped line', async () => {
  const result = await plan('a\nx\nb\nc\nd\ne\n', { ...second, bases: ['a\nb\nc\nd\ne\n'], text: 'a\nb\nx\nc\nD\ne\n' });
  expect(result.file).toMatchObject({ action: 'merge', text: 'a\nx\nb\nc\nD\ne\n' });
  expect(result.templateLines()).toEqual([{ level: 'warn', text: 'Read .factory/decision-profile/README-format.md after the merge.' }]);
});

it.each([
  ['lists a rule skipped in one of two sections', 'old rule\nmiddle\nold rule\nend\n', 'my rule\nmiddle\nold rule\nend\n',
    'new rule\nmiddle\nnew rule\nend\n', 'my rule\nmiddle\nnew rule\nend\n', ['+ new rule']],
  ['lists repeated lines skipped at the end', 'Frontmatter:\n```\n---\n```\nend\n', 'Frontmatter:\n```\n---\n```\nend\nmy note\n',
    'Frontmatter:\n```\n---\n```\nend\n## Review record\nFrontmatter:\n```\n---\nreviewer: name\n```\n',
    'Frontmatter:\n```\n---\n```\nend\nmy note\n', ['+ ## Review record', '+ Frontmatter:', '+ ```', '+ ---', '+ reviewer: name', '+ ```']],
  ['keeps the whole file if a move would drop a rule', 'rule\nmiddle\nold detail\nend\n', 'rule\nmiddle\nold detail\nend\nmy note\n',
    'middle\nnew detail\nend\nrule\n', 'rule\nmiddle\nold detail\nend\nmy note\n', ['- old detail', '+ new detail', '+ rule']],
  ['keeps a shared copy after a clean merge drops both', 'start\nrule\nmiddle\nrule\nend\n', 'start\nrule\nmiddle\nend\n',
    'start\nmiddle\nrule\nend\n', 'start\nrule\nmiddle\nend\n', []],
  ['does not list a removal when two rules change places', 'a\nb\nc\n', 'a\nB\nc\n', 'b\na\nc\n', 'a\nB\nc\n', []],
  ['does not list a removal for an extra owner copy of a moved rule', 'a\nb\nc\n', 'a\nB\nc\na\n', 'b\na\nc\n', 'a\nB\nc\na\n', []],
  ['lists a removal when the merge makes an extra copy', 'a\nb\nc\nd\n', 'note\na\nb\nc\nd\n',
    'b\nc\na\nd\n', 'note\na\nb\nc\na\nd\n', ['- a']],
  ['does not list a removal outside the conflict part', 'old rule\nmid\nend\nshared\n', 'my rule\nshared\nmid\nend\nshared\n',
    'new rule\nmid\nend\n', 'my rule\nshared\nmid\nend\n', ['+ new rule']],
] as const)('%s', async (_name, base, original, text, expected, skipped) => {
  const result = await plan(original, { ...second, bases: [base], text });
  expect(result.file).toMatchObject({ original, text: expected, ...(skipped.length === 0
    ? { action: 'merge' } : { action: 'conflict', skipped }) });
});

it('merges an edited profile from schema 1', async () => {
  expect((await plan(edited, second, { sourceSchema: 1 })).file).toMatchObject({ action: 'conflict', skipped: ['+ new rule'] });
});

it('uses the last base when a release restores an old text', async () => {
  const fourth = { ...second, version: 4, bases: [first, latest, first], text: 'newer rule\nshared\nend\n' };
  expect((await plan(first, fourth, record(2))).file).toMatchObject({ action: 'replace', text: 'newer rule\nshared\nend\n' });
});

it.each([
  ["/node's folder", 'Run "factory upgrade --home \'/node\'\\\'\'s folder\'" to check for a merge.'],
  ['/node\tfolder', 'Go to the folder of this node. Then run "factory upgrade" to check for a merge.'],
])('gives the child merge command for %j', async (home, remedy) => {
  const result = await plan(edited, second, { tree: true }, layoutOf(home));
  expect(result.file).toMatchObject({ action: 'keep', line: { text:
    `.factory/decision-profile/README-format.md was edited, so factory keeps it. ${remedy}`,
  } });
});

it('does not add a final line end in a conflict', async () => {
  expect((await plan(edited.slice(0, -1))).file).toMatchObject({ action: 'conflict', text: 'my rule\nshared\nend' });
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
const unmark = `${git} update-index --no-skip-worktree -- decision-profile/README-format.md`;
const commit = `Run "${unmark} && ${git} commit -m 'Keep my edit' -- decision-profile/README-format.md"`;
const add = `Run "${unmark} && ${git} add -f -- decision-profile/README-format.md && ${git} commit -m 'Keep my edit' -- decision-profile/README-format.md"`;
const diff = `Review the staged edit with "${git} diff --cached -- decision-profile/README-format.md". Commit or remove the staged edit first.`;
const again = ' Then run "factory upgrade" again.';

it.each([
  ['an edit', 'edit\n', null, `${add}.${again}`],
  ['a removed file', null, null, `${commit}.${again}`],
  ['an edit with another staged edit', 'edit\n', 'staged\n', `${diff}${again}`],
  ['a staged edit', 'edit\n', 'edit\n', `${add}.${again}`],
  ['an edit in a folder with a control character', 'edit\n', null,
    `Go to the folder of this node. ${add.replaceAll(git, 'git -C .factory --work-tree=.')}.${again}`, '/node\u0007/.factory'],
] as const)('names the step that keeps %s', async (_name, disk, staged, hint, stateDir: string = repo) => {
  const saved = 'committed\n';
  const fixture = gitHandler({ saves: { [stateDir]: { files: { [profile.path]: saved } } } });
  const deps = createFakeDeps({ cwd: dirname(stateDir), run: fixture.handler });
  deps.seedDir(join(stateDir, '.git'));
  const layout = layoutOf(dirname(stateDir));
  const check = async (original: string | null) => {
    if (original === null) deps.files.delete(join(stateDir, profile.path));
    else deps.seed(join(stateDir, profile.path), original);
    const ready = await requireStateRepoCommit(deps, stateDir, [profile.path], commands.upgrade);
    if (!ready.ok) throw new Error(ready.error.message);
    const notices: string[] = [];
    const result = await checkTemplateFileBytes(deps, layout, [{ action: 'replace', template: second, original, text: second.text }],
      ready.value, [], (notice) => { notices.push(notice); });
    return { result, notices };
  };
  expect(await check(saved)).toEqual({ result: { ok: true, value: undefined }, notices: [] });
  if (staged !== null) {
    const id = await stateBlobId(deps, stateDir, staged, true);
    if (!id.ok) throw new Error(id.error.message);
    expect(await changeStateIndex(deps, stateDir, new Map([[profile.path, { mode: '100644', id: id.value }]]), null)).toMatchObject({ ok: true });
  }
  const message = '.factory/decision-profile/README-format.md has uncommitted changes';
  expect(await check(disk)).toEqual({ result: { ok: false, error: { kind: 'failure', message, hint } }, notices: [`${message}. ${hint}`] });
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
  const alphabet = ['a', 'b'];
  const short = bodies(alphabet);
  const releases = [...short, ...short.filter((body) => body.includes('\n')).flatMap((body) => alphabet.map((line) => `${body}\n${line}`))];
  const owners = new Set([...bodies(['a', 'b', 'x', 'y']), ...releases]);
  for (const base of releases) {
    for (const incoming of releases) {
      if (base === incoming) continue;
      for (const owner of owners) {
        if (owner === base || owner === incoming) continue;
        const { file } = await plan(owner, { ...second, bases: [`${base}\n`], text: `${incoming}\n` });
        if (file?.action !== 'merge' && file?.action !== 'conflict') throw new Error(`No merge for ${JSON.stringify({ base, owner, incoming })}`);
        const released = new Set([...base.split('\n'), ...incoming.split('\n')]);
        const count = (text: string, line: string) => text.split('\n').filter((item) => item === line).length;
        for (const line of new Set(owner.split('\n'))) {
          const owned = count(owner, line);
          const kept = count(file.text, line);
          if (!released.has(line)) expect(kept).toBeGreaterThanOrEqual(owned);
          if (line !== '') expect(kept, JSON.stringify({ base, owner, incoming, line }))
            .toBeGreaterThanOrEqual(Math.min(owned, count(incoming, line)));
        }
      }
    }
  }
});
