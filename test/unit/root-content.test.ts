import { describe, expect, it } from 'vitest';
import {
  reportRoot,
  rootCheckResults,
  rootWarnings,
  scanRoot,
  scanTrackedTexts,
  type RootFinding,
} from '../../src/commands/root-content.js';
import type { FactoryConfig } from '../../src/config/schema.js';
import {
  checkIds,
  trackedFiles,
} from '../../src/names.js';
import { createFakeDeps, registerRoot, type FakeDeps } from '../helpers/fake-deps.js';
import { FAKE_GITHUB_TOKEN } from '../helpers/fake-secret.js';
import { gitHandler, type GitFixture } from '../helpers/git-fake.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';

const HOME = '/w/node';
const STATE_HOME = '/state';
/** A text that the scan of the tracked files warns about. */
const ADDRESS = 'url: file:///srv/repos/web.git\n';

interface Setup {
  readonly tracked?: readonly string[];
  /** The paths that git ignores. Default: git ignores every path. */
  readonly ignored?: readonly string[];
  readonly config?: FactoryConfig | null;
  readonly git?: GitFixture;
  readonly os?: string;
  readonly env?: Record<string, string | undefined>;
  readonly links?: Record<string, string>;
  readonly noRepo?: boolean;
}

const make = (setup: Setup = {}): FakeDeps => {
  const git = gitHandler({
    ...(setup.noRepo === true ? {} : { repos: { [HOME]: {} } }),
    tracked: { [HOME]: setup.tracked ?? [] },
    ...(setup.ignored === undefined ? {} : { ignored: { [HOME]: setup.ignored } }),
    ...setup.git,
  });
  const deps = createFakeDeps({
    env: { PATH: '/bin', XDG_STATE_HOME: STATE_HOME, HOME: '/users/example', ...setup.env },
    run: git.handler,
    ...(setup.os === undefined ? {} : { os: setup.os }),
    ...(setup.links === undefined ? {} : { links: setup.links }),
  });
  const config = setup.config === undefined ? sampleConfig() : setup.config;
  seedConfig(deps, HOME, config ?? sampleConfig());
  deps.seedDir(`${HOME}/web`);
  registerRoot(deps, HOME, 'demo');
  for (const path of setup.tracked ?? []) if (!deps.files.has(`${HOME}/${path}`)) deps.seed(`${HOME}/${path}`, 'text\n');
  return deps;
};

const scan = (deps: FakeDeps, config: FactoryConfig | null = sampleConfig()): Promise<readonly RootFinding[]> => scanRoot(deps, HOME, config);

const of = (found: readonly RootFinding[], id: string): readonly RootFinding[] => found.filter((finding) => finding.id === id);

const levelsOf = (found: readonly RootFinding[], id: string): readonly string[] => of(found, id).map((finding) => finding.level);

const textOf = (found: readonly RootFinding[], id: string): string => of(found, id).map((finding) => `${finding.text} ${finding.remedy}`).join(' | ');

interface Call {
  readonly method: string;
  readonly path: string;
}

/** Deps whose file system notes the method and every path argument of each call. */
const recorded = (deps: FakeDeps): { readonly guarded: FakeDeps; readonly calls: readonly Call[] } => {
  const calls: Call[] = [];
  const fs = new Proxy(deps.fs, {
    get: (target, key, receiver) => {
      const member: unknown = Reflect.get(target, key, receiver);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        for (const arg of args) if (typeof arg === 'string') calls.push({ method: String(key), path: arg });
        return member.apply(target, args);
      };
    },
  });
  return { guarded: { ...deps, fs }, calls };
};

const withConfig = (change: (config: FactoryConfig) => FactoryConfig): FactoryConfig => change(sampleConfig());

describe('a clean root', () => {
  it('has no finding on a root that tracks nothing', async () => {
    expect(await scan(make())).toEqual([]);
  });

  it('has no finding for the files that init writes and that a share list tracks', async () => {
    const tracked = ['.gitignore', 'factory.yaml'];
    const found = await scan(make({ tracked }));
    expect(found).toEqual([]);
  });
});

describe('root repo: tracked paths that must stay on this machine', () => {
  it('fails when git tracks the local file', async () => {
    const found = await scan(make({ tracked: ['factory.local.yaml', 'factory.yaml'] }));
    expect(levelsOf(found, checkIds.rootRepo)).toContain('fail');
    const text = textOf(found, checkIds.rootRepo);
    expect(text).toContain('factory.local.yaml');
    expect(text).toContain('git rm --cached');
    expect(text).toContain('First check the values in this file, because they can come from the commit.');
  });

  it('fails when git tracks a path under the state folder', async () => {
    const found = await scan(make({ tracked: ['.factory/node.json'] }));
    expect(levelsOf(found, checkIds.rootRepo)).toContain('fail');
    expect(textOf(found, checkIds.rootRepo)).toContain('.factory/node.json');
    expect(textOf(found, checkIds.rootRepo)).not.toContain('check the values');
  });

  it('fails when git tracks a path under the coordinator folder', async () => {
    const found = await scan(make({ tracked: ['coordinator/CLAUDE.md'] }));
    expect(levelsOf(found, checkIds.rootRepo)).toContain('fail');
    expect(textOf(found, checkIds.rootRepo)).toContain('coordinator/CLAUDE.md');
  });

  it('names at most five paths and counts the rest', async () => {
    const tracked = Array.from({ length: 8 }, (_value, index) => `coordinator/f${index}.md`);
    const text = textOf(await scan(make({ tracked })), checkIds.rootRepo);
    expect(text).toContain('coordinator/f0.md');
    expect(text).not.toContain('coordinator/f7.md');
    expect(text).toContain('and 3 more');
  });

  it('does not stop for a tracked path that has the name of a folder in the middle', async () => {
    const found = await scan(make({ tracked: ['docs/coordinator/a.md', 'notes/.factory/b.md'] }));
    expect(levelsOf(found, checkIds.rootRepo)).not.toContain('fail');
  });
});

describe('root repo: the project folders and the work copies folder', () => {
  it('warns when git tracks a path under a project folder, and names the path', async () => {
    const found = await scan(make({ tracked: ['web/src/a.ts'] }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain('web/src/a.ts');
  });

  it('warns when git tracks a path under the work copies folder', async () => {
    const found = await scan(make({ tracked: ['work-copies/a/file.ts'] }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain('work-copies/a/file.ts');
  });

  it('finds the project folder in any letter case', async () => {
    const found = await scan(make({ tracked: ['WEB/a.ts'] }));
    expect(textOf(found, checkIds.rootRepo)).toContain('WEB/a.ts');
  });

  it('does not look for project folders when the config is not valid', async () => {
    const found = await scan(make({ tracked: ['web/src/a.ts'], config: null }), null);
    expect(levelsOf(found, checkIds.rootRepo)).toEqual([]);
  });
});

describe('root repo: the ignore rules', () => {
  const ALL = ['factory.local.yaml', '.factory/node.json', 'coordinator/CLAUDE.md', 'work-copies/probe', 'web/CLAUDE.md'];
  const withoutRule = (...missing: readonly string[]): readonly string[] => ALL.filter((path) => !missing.includes(path));

  it('fails when git does not ignore the local file', async () => {
    const found = await scan(make({ ignored: withoutRule('factory.local.yaml') }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['fail']);
    expect(textOf(found, checkIds.rootRepo)).toContain('factory.local.yaml');
    expect(textOf(found, checkIds.rootRepo)).toContain('.gitignore');
  });

  it('fails when git does not ignore the state folder, and names both when git ignores neither', async () => {
    const one = await scan(make({ ignored: withoutRule('.factory/node.json') }));
    expect(levelsOf(one, checkIds.rootRepo)).toEqual(['fail']);
    expect(textOf(one, checkIds.rootRepo)).toContain('.factory/');
    const both = await scan(make({ ignored: withoutRule('.factory/node.json', 'factory.local.yaml') }));
    expect(of(both, checkIds.rootRepo)).toHaveLength(1);
    expect(textOf(both, checkIds.rootRepo)).toContain('factory.local.yaml and .factory/');
  });

  it.each([
    ['the coordinator folder', 'coordinator/CLAUDE.md', 'coordinator/'],
    ['the work copies folder', 'work-copies/probe', 'work-copies/'],
    ['a project folder', 'web/CLAUDE.md', 'web/'],
  ])('warns, and does not fail, when git does not ignore %s', async (_name, probe, shown) => {
    const found = await scan(make({ ignored: withoutRule(probe) }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain(shown);
    expect(textOf(found, checkIds.rootRepo)).toContain('.gitignore');
  });

  it('warns when git does not ignore a temp folder of a stopped init', async () => {
    const deps = make({ ignored: ALL });
    deps.seedDir(`${HOME}/.factory.tmp-4242`);
    const ignoredWithoutTemp = await scan(deps);
    expect(levelsOf(ignoredWithoutTemp, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(ignoredWithoutTemp, checkIds.rootRepo)).toContain('.factory.tmp-4242');
    const covered = make({ ignored: [...ALL, '.factory.tmp-4242/node.json'] });
    covered.seedDir(`${HOME}/.factory.tmp-4242`);
    expect(await scan(covered)).toEqual([]);
  });

  it('does not say that git fails to ignore a path that git tracks: the tracked path is the problem', async () => {
    const found = await scan(make({ tracked: ['factory.local.yaml'], ignored: withoutRule('factory.local.yaml') }));
    expect(of(found, checkIds.rootRepo)).toHaveLength(1);
    expect(textOf(found, checkIds.rootRepo)).toContain('must stay on this machine');
  });

  it('fails, and names the command that fixes it, when git cannot answer for the local file or the state folder', async () => {
      const found = await scan(make({ git: { checkIgnoreFailsFor: ['factory.local.yaml'] } }));
      expect(levelsOf(found, checkIds.rootRepo)).toEqual(['fail']);
      expect(textOf(found, checkIds.rootRepo)).toContain('run "factory doctor"');
    },
  );

  it('fails when git cannot answer for the state folder, too', async () => {
    const found = await scan(make({ git: { checkIgnoreFailsFor: ['.factory/node.json'] } }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['fail']);
  });

  it('warns that it did not check, and does not stop, when git cannot answer for the advised folders only', async () => {
    const found = await scan(make({ git: { checkIgnoreFailsFor: ['coordinator/CLAUDE.md'] } }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain('not checked');
  });
});

describe('root repo: an instruction file or a settings path in the repo', () => {
  it.each(['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md', '.claude/rules/a.md', 'docs/CLAUDE.md', '.claude/settings.json'])(
    'warns for the tracked path %s, names it and says that it goes to every receiver',
    async (path) => {
      const found = await scan(make({ tracked: [path] }));
      expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
      expect(textOf(found, checkIds.rootRepo)).toContain(path);
      expect(textOf(found, checkIds.rootRepo)).toContain('every receiver');
    },
  );

  it('does not warn for a path in a project folder: that case has its own warning', async () => {
    const found = await scan(make({ tracked: ['web/CLAUDE.md'] }));
    expect(textOf(found, checkIds.rootRepo)).not.toContain('every receiver');
  });

});

describe('root repo: the tracked files', () => {
  it.each([sampleConfig(), null])('has no finding for tracked files and a setup text, and asks for nothing (config %#)', async (config) => {
    const tracked = ['setup/coordinator.md', 'scripts/run.sh', 'factory.yaml', '.gitignore'];
    const found = await scan(make({ tracked, config }), config);
    expect(of(found, checkIds.rootRepo)).toEqual([]);
  });

  it('warns when a file is over its byte cap', async () => {
    const deps = make({ tracked: ['docs/big.md'] });
    deps.seed(`${HOME}/docs/big.md`, 'a'.repeat(trackedFiles.maxFileBytes + 1));
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.rootFiles)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootFiles)).toContain('docs/big.md');
  });

  it('shows a control character in a path as an escape', async () => {
    const deps = make({ tracked: ['.factory/a\u001bb.json'] });
    const text = textOf(await scan(deps), checkIds.rootRepo);
    expect(text).not.toContain('\u001b');
    expect(text).toContain('\\x1b');
  });
});

describe('root repo: git can not list the files', () => {
  it.each([
    ['the folder is no git repo', { noRepo: true }],
    ['the folder is inside the work tree of another repo', { git: { repos: { [HOME]: { topLevel: false } } } }],
  ] as const)('warns that it did not check when %s', async (_name, setup) => {
    const found = await scan(make(setup));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain('not checked');
  });

  it.each([
    ['the command of git fails', { lsFilesExit: 1 }],
    ['the output of git is larger than the program reads', { lsFilesOverflow: true }],
  ] as const)('warns that it did not check, and names the command for it, when %s', async (_name, git) => {
    const found = await scan(make({ git }));
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain('not checked');
    expect(textOf(found, checkIds.rootRepo)).toContain('run "factory doctor"');
  });

  it('warns that it did not check a list at its cap, and reads no text file', async () => {
    const tracked = Array.from({ length: trackedFiles.maxCount + 1 }, (_value, index) => `docs/f${index}.md`);
    const deps = make({ tracked });
    deps.seed(`${HOME}/docs/f0.md`, ADDRESS);
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootRepo)).toContain('not checked');
    expect(textOf(found, checkIds.rootRepo)).toContain(String(trackedFiles.maxCount));
    expect(textOf(found, checkIds.rootRepo)).toContain('git rm --cached');
    expect(levelsOf(found, checkIds.rootFiles)).toEqual([]);
  });

  it('still names a private file in a list at its cap', async () => {
    const tracked = ['factory.local.yaml', ...Array.from({ length: trackedFiles.maxCount }, (_value, index) => `docs/f${index}.md`)];
    expect(levelsOf(await scan(make({ tracked })), checkIds.rootRepo)).toEqual(['warn', 'fail']);
  });
});

describe('root files: what the scan reads', () => {
  it('is quiet for a value that looks like a token', async () => {
    const deps = make({ tracked: ['docs/notes.md'] });
    deps.seed(`${HOME}/docs/notes.md`, `The key is ${FAKE_GITHUB_TOKEN} for now.\n`);
    expect(of(await scan(deps), checkIds.rootFiles)).toEqual([]);
  });

  it('is ok for a tracked text file with plain prose and paths', async () => {
    const deps = make({ tracked: ['docs/notes.md'] });
    deps.seed(`${HOME}/docs/notes.md`, 'Plain words.\nSee /var/folders/zz/c0d1e2f3g4h5j6k7m8n9p0q10000gn/T/Work/payments-team-factory-2.\n');
    expect(of(await scan(deps), checkIds.rootFiles)).toEqual([]);
  });

  it('scans the tracked config file, too', async () => {
    const deps = make({ tracked: ['factory.yaml'] });
    deps.seed(`${HOME}/factory.yaml`, ADDRESS);
    expect(levelsOf(await scan(deps), checkIds.rootFiles)).toEqual(['warn']);
  });

  it('names every file with an address, in the order of the list', async () => {
    const deps = make({ tracked: ['a.md', 'b.md', 'c.md'] });
    deps.seed(`${HOME}/a.md`, ADDRESS);
    deps.seed(`${HOME}/c.md`, ADDRESS);
    const text = textOf(await scan(deps), checkIds.rootFiles);
    expect(text.indexOf('a.md')).toBeLessThan(text.indexOf('c.md'));
    expect(text).not.toContain('b.md');
  });

  it('does not scan a file that is not text, and names it as not scanned', async () => {
    const deps = make({ tracked: ['bin/data'] });
    deps.seed(`${HOME}/bin/data`, `\u0000${ADDRESS}`);
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.rootFiles)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootFiles)).toContain('bin/data (binary or UTF-16)');
  });

  it('names a file in UTF-16 as not scanned', async () => {
    const deps = make({ tracked: ['docs/.env.txt'] });
    deps.seed(`${HOME}/docs/.env.txt`, Array.from(ADDRESS).join('\u0000'));
    expect(textOf(await scan(deps), checkIds.rootFiles)).toContain('docs/.env.txt (binary or UTF-16)');
  });

  it('skips a tracked path that is not on disk', async () => {
    const deps = make({ tracked: ['gone.md'] });
    deps.files.delete(`${HOME}/gone.md`);
    expect(of(await scan(deps), checkIds.rootFiles)).toEqual([]);
  });

  it('does not read a tracked link, and names it as not scanned', async () => {
    const deps = make({ tracked: ['notes.md'], links: { [`${HOME}/notes.md`]: '/elsewhere/notes.md' } });
    deps.seed('/elsewhere/notes.md', ADDRESS);
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.rootFiles)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootFiles)).toContain('notes.md (a link)');
  });
});

describe('root files: the caps of the text scan', () => {
  const CAPS = { maxCount: 2, maxFileBytes: 40 };

  it('stops at its cap of tracked files and names the files that it did not scan', async () => {
    const deps = make({ tracked: ['a.md', 'b.md', 'c.md', 'd.md'] });
    deps.seed(`${HOME}/c.md`, ADDRESS);
    const findings = await scanTrackedTexts(deps, HOME, ['a.md', 'b.md', 'c.md', 'd.md'], CAPS);
    expect(findings.map((finding) => finding.level)).toEqual(['warn']);
    expect(findings[0]?.text).toContain('c.md');
    expect(findings[0]?.text).toContain('d.md');
    expect(findings[0]?.text).not.toContain('a.md');
  });

  it('stops at its cap of bytes for each file and names the file that it did not read', async () => {
    const deps = make({ tracked: ['a.md', 'big.md'] });
    deps.seed(`${HOME}/big.md`, `${'x '.repeat(30)}${ADDRESS}`);
    const findings = await scanTrackedTexts(deps, HOME, ['a.md', 'big.md'], CAPS);
    expect(findings.map((finding) => finding.level)).toEqual(['warn']);
    expect(findings[0]?.text).toContain('big.md (more than 40 bytes)');
  });

  it('still reports an address in a file that it read', async () => {
    const deps = make({ tracked: ['a.md', 'b.md', 'c.md'] });
    deps.seed(`${HOME}/a.md`, ADDRESS);
    const findings = await scanTrackedTexts(deps, HOME, ['a.md', 'b.md', 'c.md'], { maxCount: 2, maxFileBytes: 100 });
    expect(findings).toHaveLength(2);
    expect(findings[0]?.text).toContain('a.md holds a file URL');
    expect(findings[1]?.text).toContain('c.md');
  });

  it('names at most five files that it did not scan, and counts the rest', async () => {
    const paths = Array.from({ length: 12 }, (_value, index) => `f${index}.md`);
    const deps = make({ tracked: paths });
    const findings = await scanTrackedTexts(deps, HOME, paths, { maxCount: 2, maxFileBytes: 100 });
    expect(findings[0]?.text).toContain('f2.md');
    expect(findings[0]?.text).not.toContain('f9.md');
    expect(findings[0]?.text).toContain('and 5 more');
  });

  it('reads no file when the list is empty', async () => {
    const deps = make();
    expect(await scanTrackedTexts(deps, HOME, [], CAPS)).toEqual([]);
  });
});

describe('root files: file URLs and user folder paths', () => {
  it.each([
    ['a file URL', 'url: file:///srv/repos/web.git\n'],
    ['a folder of a user on macOS', 'path: /Users/example/Sandbox/web\n'],
    ['a folder of a user on Linux', 'path: /home/example/work/web\n'],
    ['a folder of a user on Windows', 'path: C:\\Users\\example\\work\\web\n'],
  ])('warns for %s in a tracked file, and names the file', async (_name, text) => {
    const deps = make({ tracked: ['docs/setup.md'] });
    deps.seed(`${HOME}/docs/setup.md`, text);
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.rootFiles)).toEqual(['warn']);
    expect(textOf(found, checkIds.rootFiles)).toContain('docs/setup.md');
  });

  it.each([
    ['a relative path', 'path: ../web\n'],
    ['a URL that a host serves', 'url: https://github.com/acme/web.git\n'],
    ['a path in a folder that is no user folder', 'path: /srv/home/web\n'],
    ['the word home in prose', 'Go home and use /homebrew later.\n'],
  ])('is quiet for %s', async (_name, text) => {
    const deps = make({ tracked: ['docs/setup.md'] });
    deps.seed(`${HOME}/docs/setup.md`, text);
    expect(of(await scan(deps), checkIds.rootFiles)).toEqual([]);
  });

  it('names a file once when it holds both', async () => {
    const deps = make({ tracked: ['docs/setup.md'] });
    deps.seed(`${HOME}/docs/setup.md`, 'a: file:///x\nb: /Users/example/x\n');
    expect(of(await scan(deps), checkIds.rootFiles)).toHaveLength(1);
  });
});

describe('project paths', () => {
  const REAL = '/elsewhere/web';

  it('is ok for a project folder inside the root, and for a folder that does not exist', async () => {
    expect(await scan(make())).toEqual([]);
    const missing = make();
    missing.dirs.delete(`${HOME}/web`);
    expect(await scan(missing)).toEqual([]);
  });

  it('fails for a project folder that is a link to a folder outside the root', async () => {
    const deps = make({ links: { [`${HOME}/web`]: REAL } });
    deps.seedDir(REAL);
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.projectPaths)).toEqual(['fail']);
    expect(textOf(found, checkIds.projectPaths)).toContain('web');
    expect(textOf(found, checkIds.projectPaths)).toContain('outside');
  });

  it('fails for a project folder that is a link to the root itself', async () => {
    const found = await scan(make({ links: { [`${HOME}/web`]: HOME } }));
    expect(levelsOf(found, checkIds.projectPaths)).toEqual(['fail']);
    expect(textOf(found, checkIds.projectPaths)).toContain('the factory folder itself');
  });

  it.each(['coordinator', 'work-copies', 'setup', '.factory'])('fails for a project folder that is a link into %s', async (reserved) => {
    const deps = make({ links: { [`${HOME}/web`]: `${HOME}/${reserved}/inner` } });
    deps.seedDir(`${HOME}/${reserved}/inner`);
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.projectPaths)).toEqual(['fail']);
    expect(textOf(found, checkIds.projectPaths)).toContain(reserved);
  });

  it('fails for a link into a reserved folder in other letter case', async () => {
    const deps = make({ links: { [`${HOME}/web`]: `${HOME}/Coordinator/inner` } });
    deps.seedDir(`${HOME}/Coordinator/inner`);
    expect(levelsOf(await scan(deps), checkIds.projectPaths)).toEqual(['fail']);
  });

  it('is ok for a project folder that is a link to another folder inside the root', async () => {
    const deps = make({ links: { [`${HOME}/web`]: `${HOME}/repos/web` } });
    deps.seedDir(`${HOME}/repos/web`);
    expect(of(await scan(deps), checkIds.projectPaths)).toEqual([]);
  });

  it('compares the letters of the root in the way of the platform', async () => {
    const deps = make({ os: 'darwin', links: { [`${HOME}/web`]: '/W/Node/repos/web' } });
    deps.seedDir('/W/Node/repos/web');
    expect(of(await scan(deps), checkIds.projectPaths)).toEqual([]);
    const linux = make({ os: 'linux', links: { [`${HOME}/web`]: '/W/Node/repos/web' } });
    linux.seedDir('/W/Node/repos/web');
    expect(levelsOf(await scan(linux), checkIds.projectPaths)).toEqual(['fail']);
  });

  it('fails for a project path that is not one folder name, with the reason', async () => {
    const config = withConfig((base) => ({
      ...base,
      recipe: { ...base.recipe, projects: [{ ...(base.recipe.projects[0] ?? ({} as never)), path: '../escape' }] },
    }));
    const found = await scan(make({ config }), config);
    expect(levelsOf(found, checkIds.projectPaths)).toEqual(['fail']);
    expect(textOf(found, checkIds.projectPaths)).toContain('one folder name');
  });

  it('names the project and its path', async () => {
    const deps = make({ links: { [`${HOME}/web`]: HOME } });
    expect(textOf(await scan(deps), checkIds.projectPaths)).toContain('project web');
  });

  it('warns that it did not check when the real path of the root can not be read', async () => {
    const deps = make();
    const denied = { ...deps, fs: { ...deps.fs, realpath: async () => ({ ok: false as const, error: { kind: 'failure' as const, message: 'cannot resolve: EACCES' } }) } };
    const found = await scanRoot(denied, HOME, sampleConfig());
    expect(levelsOf(found, checkIds.projectPaths)).toEqual(['warn']);
    expect(textOf(found, checkIds.projectPaths)).toContain('EACCES');
  });

  it('is not checked when the config is not valid', async () => {
    const found = await scan(make({ config: null }), null);
    expect(levelsOf(found, checkIds.projectPaths)).toEqual(['warn']);
    expect(textOf(found, checkIds.projectPaths)).toContain('not checked');
  });
});

describe('root files: the user folder of Claude Code is never read', () => {
  it('makes no call for a file that git tracks in the user folder, that is the user home folder', async () => {
      const tracked = ['README.md', '.claude/settings.json', '.claude/notes.txt', '.claude/rules/a.md'];
      const deps = make({ env: { HOME: HOME }, tracked });
      deps.seed(`${HOME}/.claude/notes.txt`, ADDRESS);
      const { guarded, calls } = recorded(deps);
      const found = await scanRoot(guarded, HOME, sampleConfig());
      expect(found).toEqual([]);
      expect(calls.filter((call) => call.path === `${HOME}/.claude` || call.path.startsWith(`${HOME}/.claude/`))).toEqual([]);
      expect(calls.some((call) => call.path === `${HOME}/README.md`)).toBe(true);
    },
  );

  it('still scans a file that git tracks next to the user folder, and in a folder with a similar name', async () => {
    const tracked = ['.claude-notes/a.txt', 'docs/.claude/b.txt'];
    const deps = make({ env: { HOME: HOME }, tracked });
    deps.seed(`${HOME}/.claude-notes/a.txt`, ADDRESS);
    deps.seed(`${HOME}/docs/.claude/b.txt`, ADDRESS);
    expect(textOf(await scan(deps), checkIds.rootFiles)).toContain('.claude-notes/a.txt');
    expect(textOf(await scan(deps), checkIds.rootFiles)).toContain('docs/.claude/b.txt');
  });
});

it('reads no settings file of a session folder', async () => {
  const deps = make();
  for (const folder of ['', '/web', '/coordinator']) deps.seed(`${HOME}${folder}/.claude/settings.json`, '{"permissions":{"defaultMode":"plan"}}');
  const { guarded, calls } = recorded(deps);
  expect(await scanRoot(guarded, HOME, sampleConfig())).toEqual([]);
  expect(calls.filter((call) => call.path.includes('.claude'))).toEqual([]);
});

describe('the results for doctor', () => {
  it('has one result for each check, in a fixed order, all ok for a clean root', async () => {
    const results = rootCheckResults(await scan(make()));
    expect(results.map((result) => result.id)).toEqual([checkIds.rootRepo, checkIds.rootFiles, checkIds.projectPaths]);
    expect(results.map((result) => result.level)).toEqual(['ok', 'ok', 'ok']);
  });

  it('gives the worst level of the findings of one check, and joins their texts with their remedies', async () => {
    const deps = make({ tracked: ['factory.local.yaml', 'web/a.ts'] });
    const result = rootCheckResults(await scan(deps)).find((entry) => entry.id === checkIds.rootRepo);
    expect(result?.level).toBe('fail');
    expect(result?.text).toContain('factory.local.yaml');
    expect(result?.text).toContain('web/a.ts');
  });
});

describe('the warnings of init', () => {
  it('gives each finding with its remedy, also a project folder outside the root', async () => {
    const deps = make({ tracked: ['factory.local.yaml', 'AGENTS.md'], links: { [`${HOME}/web`]: '/elsewhere/web' } });
    deps.seedDir('/elsewhere/web');
    const warnings = rootWarnings(await scan(deps));
    expect(warnings).toEqual([
      expect.stringMatching(/factory\.local\.yaml.*git rm --cached/),
      expect.stringMatching(/AGENTS\.md.*git rm --cached/),
      expect.stringMatching(/holds a file URL.*Use an address that a host serves/),
      expect.stringMatching(/resolves outside.*Use a project folder inside the factory folder/),
    ]);
  });

  it('says that the next start adds a missing line, and gives no step by hand', async () => {
    const warnings = rootWarnings(await scan(make({ ignored: ['.factory/node.json', 'web/CLAUDE.md', 'work-copies/probe'] })));
    expect(warnings).toEqual([
      'git does not ignore factory.local.yaml, so private data could go out with the next commit. The next "factory start" adds the missing lines to .gitignore.',
      'git does not ignore coordinator/. The next "factory start" adds the missing lines to .gitignore.',
    ]);
  });

  it('is empty for a clean root', async () => {
    expect(rootWarnings(await scan(make()))).toEqual([]);
  });
});

describe('the report of start and of each launch', () => {
  it('prints each finding with its remedy and goes on, also for a failure of doctor', async () => {
    const deps = make({ tracked: ['factory.local.yaml', 'AGENTS.md'] });
    const found = await scan(deps);
    expect(levelsOf(found, checkIds.rootRepo)).toEqual(['fail', 'warn']);
    expect(reportRoot(deps, found).ok).toBe(true);
    expect(deps.warned).toHaveLength(found.length);
    expect(deps.warned[0]).toContain('factory.local.yaml');
    expect(deps.warned[0]).toContain('git rm --cached');
    expect(deps.warned[1]).toContain('every receiver');
  });

  it('prints nothing for a clean root', async () => {
    const deps = make();
    expect(reportRoot(deps, await scan(deps)).ok).toBe(true);
    expect(deps.warned).toEqual([]);
  });

  it('stops with exit 4 for a project folder outside the root, and still prints the other findings', async () => {
    const deps = make({ tracked: ['factory.local.yaml'], links: { [`${HOME}/web`]: '/elsewhere/web' } });
    deps.seedDir('/elsewhere/web');
    const stop = reportRoot(deps, await scan(deps));
    if (stop.ok) throw new Error('expected a stop');
    expect(stop.error.kind).toBe('safety');
    expect(stop.error.message).toContain('resolves outside');
    expect(stop.error.message).not.toContain('factory.local.yaml');
    expect(stop.error.hint).toContain('Use a project folder inside the factory folder');
    expect(stop.error.hint).toContain('run "factory doctor"');
    expect(deps.warned.join(' ')).not.toContain('resolves outside');
    expect(deps.warned[0]).toContain('factory.local.yaml');
  });
});
