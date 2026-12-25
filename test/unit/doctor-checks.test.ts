import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { checkIds, commands, dirs, files, flags, flagText } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { exited, FOLDER_ORIGINS } from '../helpers/fake-deps.js';
import { gitHandler, NO_REPO_AT_MOUNT_POINT, type GitFixture } from '../helpers/git-fake.js';
import { LISTED_HOME, listedNode, type ListedSetup } from '../helpers/listed-node.js';
import { captureSink } from '../helpers/sink.js';

interface CheckLine {
  readonly id: string;
  readonly level: string;
  readonly text: string;
}

const HOME = LISTED_HOME;
const LAYOUT = layoutOf(HOME);
const NOTES = 'notes.md';

/** The checks of doctor for the node, through the command line. */
const doctorChecksOf = async (deps: Parameters<typeof runCli>[1]): Promise<readonly CheckLine[]> => {
  const sink = captureSink();
  await runCli([commands.doctor, flagText(flags.home), HOME, flagText(flags.json)], deps, sink);
  return (JSON.parse(sink.out.join('')) as { readonly checks: readonly CheckLine[] }).checks;
};

const checkOf = async (id: string, deps: Parameters<typeof runCli>[1]): Promise<CheckLine | undefined> =>
  (await doctorChecksOf(deps)).find((check) => check.id === id);

/** A listed node whose folder is a git repo of this fixture. */
const repoNode = (fixture: GitFixture, setup: ListedSetup) =>
  listedNode({ run: gitHandler({ repos: { [HOME]: {} }, ...fixture }).handler }, setup);

/** Each fault of the root repo: the git fixture of the folder and a piece of the text of its finding. */
const REPO_FAULTS: readonly (readonly [string, GitFixture, string])[] = [
  ['a tracked local config', { tracked: { [HOME]: [files.localConfig] } }, 'tracks files that must stay on this machine'],
  ['a local config and a state folder that git does not ignore', { ignored: { [HOME]: [] } }, `git does not ignore ${files.localConfig}`],
  ['a coordinator folder that git does not ignore', { ignored: { [HOME]: [files.localConfig, `${dirs.state}/${files.nodeState}`] } }, `git does not ignore ${dirs.coordinator}/`],
  ['a tracked file in the work copies folder', { tracked: { [HOME]: [`${dirs.workCopies}/a/notes.md`] } }, 'in the work copies folder'],
];

describe.each(FOLDER_ORIGINS)('the checks of doctor in %s', (_title, origin) => {
  it('fails a link at the backup folder in the block check', async () => {
    const deps = listedNode({ links: { [LAYOUT.backupsDir]: '/elsewhere/backups' } }, { origin });
    deps.seed(LAYOUT.claudeMd, 'A line of the owner.\n');
    deps.seedDir(LAYOUT.stateDir);
    const linked = (await doctorChecksOf(deps)).filter((check) => check.text.includes('is a link'));
    expect(linked.map((check) => [check.id, check.level])).toEqual([[checkIds.blocks, 'fail']]);
  });

  it('fails a link at a setup file in the block check', async () => {
    const deps = listedNode({ links: { [LAYOUT.setupCoordinatorFile]: '/elsewhere/coordinator.md' } }, { origin });
    deps.seed(LAYOUT.claudeMd, 'A line of the owner.\n');
    deps.seedDir(LAYOUT.setupDir);
    const own: readonly string[] = [checkIds.blocks, checkIds.setupText];
    const linked = (await doctorChecksOf(deps)).filter((check) => own.includes(check.id) && check.text.includes('setup/coordinator.md is a link'));
    expect(linked.map((check) => [check.id, check.level])).toEqual([[checkIds.blocks, 'fail']]);
  });

  it.each([
    ['git names the parent folders', undefined],
    ['git stops at a mount point', NO_REPO_AT_MOUNT_POINT],
  ])('reports a folder that is not the top of a git work tree when %s', async (_answer, noRepoText) => {
    const deps = listedNode({ run: gitHandler(noRepoText === undefined ? {} : { noRepoText }).handler }, { origin });
    expect((await checkOf(checkIds.rootRepo, deps))?.level).toBe('warn');
  });

  it('warns about a git read of the folder that does not work', async () => {
    const { handler } = gitHandler({ repos: { [HOME]: {} } });
    const deps = listedNode({ run: (call) => (call.args.includes('--is-inside-work-tree') ? exited(128, '', 'read failed') : handler(call)) }, { origin });
    expect(await checkOf(checkIds.rootRepo, deps)).toMatchObject({ level: 'warn', text: expect.stringContaining('not checked') });
  });

  it.each(REPO_FAULTS)('names %s in the root check', async (_fault, fixture, piece) => {
    expect((await checkOf(checkIds.rootRepo, repoNode(fixture, { origin })))?.text).toContain(piece);
  });

  it('warns about a tracked text file that holds a file URL', async () => {
    const deps = repoNode({ tracked: { [HOME]: [NOTES] } }, { origin });
    deps.seed(`${HOME}/${NOTES}`, 'See file:///tmp/notes.md.\n');
    expect(await checkOf(checkIds.rootFiles, deps)).toMatchObject({ level: 'warn', text: expect.stringContaining('file URL') });
  });

  it('passes a tracked text file with plain text', async () => {
    const deps = repoNode({ tracked: { [HOME]: [NOTES] } }, { origin });
    deps.seed(`${HOME}/${NOTES}`, 'Plain notes.\n');
    expect(await checkOf(checkIds.rootFiles, deps)).toMatchObject({ level: 'ok', text: expect.stringContaining('no tracked text file holds a file URL') });
  });
});
