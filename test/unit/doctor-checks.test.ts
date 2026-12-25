import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { checkIds, commands, dirs, files, flags, flagText, values } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { exited, FOLDER_ORIGINS } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { gitHandler, NO_REPO_AT_MOUNT_POINT, type GitFixture } from '../helpers/git-fake.js';
import { LISTED_HOME, listedNode, type ListedSetup } from '../helpers/listed-node.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

interface CheckLine {
  readonly id: string;
  readonly level: string;
  readonly text: string;
}

const HOME = LISTED_HOME;
const LAYOUT = layoutOf(HOME);
const SETTINGS_FOLDER = `${HOME}/${dirs.claude}`;
const SETTINGS_FILE = `${SETTINGS_FOLDER}/settings.json`;
const NOTES = 'notes.md';
const TOKEN_TEXT = 'looks like a password or a token';
const [OWNER_MODE, DELEGATED_MODE] = values.approvalModes;
const POINT = sampleConfig().entry.approvalPoints[0]?.id ?? '';

/** The checks of doctor for the node, through the command line. */
const doctorChecksOf = async (deps: Parameters<typeof runCli>[1]): Promise<readonly CheckLine[]> => {
  const sink = captureSink();
  await runCli([commands.doctor, flagText(flags.home), HOME, flagText(flags.json)], deps, sink);
  return (JSON.parse(sink.out.join('')) as { readonly checks: readonly CheckLine[] }).checks;
};

const checkOf = async (id: string, deps: Parameters<typeof runCli>[1]): Promise<CheckLine | undefined> =>
  (await doctorChecksOf(deps)).find((check) => check.id === id);

/** A listed node whose folder is a git repo of this fixture. */
const repoNode = (fixture: GitFixture, setup: ListedSetup, links: Readonly<Record<string, string>> = {}) =>
  listedNode({ run: gitHandler({ repos: { [HOME]: {} }, ...fixture }).handler, links }, setup);

/** The sample config with the first approval point delegated in the local file, and no approval record. */
const delegatedConfig = () => {
  const sample = sampleConfig();
  return { ...sample, core: { ...sample.core, approval: { ...sample.core.approval, [POINT]: DELEGATED_MODE } } };
};

/** The sample config with a token in the heavy test command of its first project. */
const configWithToken = () => {
  const sample = sampleConfig();
  const [project] = sample.recipe.projects;
  if (project === undefined) throw new Error('the sample config has no project');
  return { ...sample, recipe: { ...sample.recipe, projects: [{ ...project, heavy_test: `curl -H ${FAKE_GITHUB_TOKEN}` }] } };
};

/** Each fault of the root repo: the git fixture of the folder and a piece of the text of its finding. */
const REPO_FAULTS: readonly (readonly [string, GitFixture, string])[] = [
  ['a tracked local config', { tracked: { [HOME]: [files.localConfig] } }, 'tracks files that must stay on this machine'],
  ['a local config and a state folder that git does not ignore', { ignored: { [HOME]: [] } }, `git does not ignore ${files.localConfig}`],
  ['a coordinator folder that git does not ignore', { ignored: { [HOME]: [files.localConfig, `${dirs.state}/${files.nodeState}`] } }, `git does not ignore ${dirs.coordinator}/`],
  ['a tracked file in the work copies folder', { tracked: { [HOME]: [`${dirs.workCopies}/a/notes.md`] } }, 'in the work copies folder'],
];

describe.each(FOLDER_ORIGINS)('the checks of doctor in %s', (_title, origin) => {
  it('counts a delegated value with no approval record as the owner mode', async () => {
    const check = await checkOf(checkIds.delegations, listedNode({}, { origin, config: delegatedConfig() }));
    expect(check?.level).toBe('warn');
    expect(check?.text).toContain(`${POINT}: ${OWNER_MODE}`);
  });

  it('fails a link at the backup folder in the block and setup text checks', async () => {
    const deps = listedNode({ links: { [LAYOUT.backupsDir]: '/elsewhere/backups' } }, { origin });
    deps.seed(LAYOUT.claudeMd, 'A line of the owner.\n');
    deps.seedDir(LAYOUT.stateDir);
    const linked = (await doctorChecksOf(deps)).filter((check) => check.text.includes('is a link'));
    expect(linked.map((check) => [check.id, check.level])).toEqual([[checkIds.blocks, 'fail'], [checkIds.setupText, 'fail']]);
  });

  it('fails a link at a setup file in the block and setup text checks', async () => {
    const deps = listedNode({ links: { [LAYOUT.setupCoordinatorFile]: '/elsewhere/coordinator.md' } }, { origin });
    deps.seed(LAYOUT.claudeMd, 'A line of the owner.\n');
    deps.seedDir(LAYOUT.setupDir);
    const own: readonly string[] = [checkIds.blocks, checkIds.setupText];
    const linked = (await doctorChecksOf(deps)).filter((check) => own.includes(check.id) && check.text.includes('setup/coordinator.md is a link'));
    expect(linked.map((check) => [check.id, check.level])).toEqual([[checkIds.blocks, 'fail'], [checkIds.setupText, 'fail']]);
  });

  it.each([
    ['git names the parent folders', undefined],
    ['git stops at a mount point', NO_REPO_AT_MOUNT_POINT],
  ])('reports a folder that is not the top of a git work tree when %s', async (_answer, noRepoText) => {
    const deps = listedNode({ run: gitHandler(noRepoText === undefined ? {} : { noRepoText }).handler }, { origin });
    expect((await checkOf(checkIds.rootRepo, deps))?.level).toBe(origin === 'received' ? 'fail' : 'warn');
  });

  it('fails a git read of the folder that does not work', async () => {
    const { handler } = gitHandler({ repos: { [HOME]: {} } });
    const deps = listedNode({ run: (call) => (call.args.includes('--is-inside-work-tree') ? exited(128, '', 'read failed') : handler(call)) }, { origin });
    expect((await checkOf(checkIds.rootRepo, deps))?.level).toBe('fail');
  });

  it('warns about an agent instruction file in the folder', async () => {
    const deps = repoNode({}, { origin });
    deps.seed(`${HOME}/${files.claudeMd}`, 'Rules.\n');
    const check = await checkOf(checkIds.instructionFiles, deps);
    expect(check?.level).toBe('warn');
    expect(check?.text).toContain(`${HOME}/${files.claudeMd}`);
  });

  it.each([
    ['skips the permission checks', JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }), 'skips the permission checks'],
    ['sets a program variable', JSON.stringify({ env: { FACTORY_ANYTHING: '1' } }), 'sets or clears a variable'],
  ])('fails a settings file that %s', async (_name, text, piece) => {
    const deps = listedNode({}, { origin });
    deps.seed(SETTINGS_FILE, text);
    const check = await checkOf(checkIds.permissionMode, deps);
    expect(check?.level).toBe('fail');
    expect(check?.text).toContain(piece);
  });

  it('fails a settings folder that it can not read', async () => {
    const check = await checkOf(checkIds.permissionMode, listedNode({ links: { [SETTINGS_FOLDER]: '/elsewhere/claude' } }, { origin }));
    expect(check?.level).toBe('fail');
    expect(check?.text).toContain('is a link');
  });

  it.each(REPO_FAULTS)('names %s in the root check', async (_fault, fixture, piece) => {
    expect((await checkOf(checkIds.rootRepo, repoNode(fixture, { origin })))?.text).toContain(piece);
  });

  it.each([
    ['a file URL', 'See file:///tmp/notes.md.\n', 'warn', 'file URL'],
    ['a token', `The key is ${FAKE_GITHUB_TOKEN} for now.\n`, 'fail', TOKEN_TEXT],
  ])('reports a tracked text file that holds %s', async (_name, text, level, piece) => {
    const deps = repoNode({ tracked: { [HOME]: [NOTES] } }, { origin });
    deps.seed(`${HOME}/${NOTES}`, text);
    const check = await checkOf(checkIds.rootFiles, deps);
    expect(check?.level).toBe(level);
    expect(check?.text).toContain(piece);
    expect(check?.text).not.toContain(FAKE_GITHUB_TOKEN);
  });

  it('passes a tracked text file with plain text', async () => {
    const deps = repoNode({ tracked: { [HOME]: [NOTES] } }, { origin });
    deps.seed(`${HOME}/${NOTES}`, 'Plain notes.\n');
    expect(await checkOf(checkIds.rootFiles, deps)).toMatchObject({ level: 'ok', text: expect.stringContaining('holds a token') });
  });

  it('fails a config value that looks like a token, and shows only its key', async () => {
    const check = await checkOf(checkIds.secrets, listedNode({}, { origin, config: configWithToken() }));
    expect(check?.level).toBe('fail');
    expect(check?.text).toContain('recipe.projects.0.heavy_test');
    expect(check?.text).not.toContain(FAKE_GITHUB_TOKEN);
  });
});

it('fails a received folder that tracks a link', async () => {
  const deps = repoNode({ tracked: { [HOME]: [NOTES] } }, { origin: 'received' }, { [`${HOME}/${NOTES}`]: '/elsewhere/notes.md' });
  const check = await checkOf(checkIds.rootRepo, deps);
  expect(check?.level).toBe('fail');
  expect(check?.text).toContain(`${NOTES} is a link`);
});
