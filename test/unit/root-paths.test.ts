import { describe, expect, it } from 'vitest';
import type { CliError } from '../../src/cli/errors.js';
import {
  ignoreProbesOf,
  isClaudeSettingsPath,
  isInstructionPath,
  requireNoLinks,
  trackedProblems,
  trackedUnder,
} from '../../src/core/root-paths.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps } from '../helpers/fake-deps.js';

const ROOT = '/w/acme';
const layout = layoutOf(ROOT);

const refusal = (result: Awaited<ReturnType<typeof requireNoLinks>>): CliError => {
  if (result.ok) throw new Error('expected a refusal');
  return result.error;
};

describe('requireNoLinks', () => {
  it('passes a path list that is empty', async () => {
    expect((await requireNoLinks(createFakeDeps(), ROOT, [])).ok).toBe(true);
  });

  it('refuses a path that is not inside the factory folder', async () => {
    const error = refusal(await requireNoLinks(createFakeDeps(), ROOT, ['/w/other/setup/coordinator.md']));
    expect(error.kind).toBe('safety');
    expect(error.message).toContain('is not inside the factory folder');
  });

  it('refuses a path that climbs out of the factory folder', async () => {
    const error = refusal(await requireNoLinks(createFakeDeps(), ROOT, [`${ROOT}/../other/file`]));
    expect(error.kind).toBe('safety');
  });

  it('refuses a path with more parts than the bound allows', async () => {
    const deep = `${ROOT}/${Array.from({ length: 40 }, (_unused, index) => `d${index}`).join('/')}`;
    expect(refusal(await requireNoLinks(createFakeDeps(), ROOT, [deep])).kind).toBe('safety');
  });

  it('takes the remedy line of the caller', async () => {
    const deps = createFakeDeps({ links: { [layout.localConfigFile]: '/outside/local.yaml' } });
    deps.seed(layout.localConfigFile, 'x');
    const error = refusal(await requireNoLinks(deps, ROOT, [layout.localConfigFile], 'Move it away.'));
    expect(error.kind === 'safety' && error.hint).toBe('Move it away.');
  });
});

describe('the tracked paths that must stay on this machine', () => {
  const cloneFolders = ['web', 'api'];
  const kinds = (tracked: readonly string[], clones: readonly string[] = cloneFolders) =>
    trackedProblems(tracked, clones).map((problem) => [problem.path, problem.kind]);

  it('passes a root that tracks only its setup', () => {
    expect(kinds(['factory.yaml', '.gitignore', 'setup/coordinator.md', 'setup/roles/worker.md', 'CLAUDE.md'])).toEqual([]);
  });

  it('names a tracked local file', () => {
    expect(kinds(['factory.local.yaml'])).toEqual([['factory.local.yaml', 'local-file']]);
  });

  it.each([['.factory'], ['.factory/node.json'], ['.factory/roles/worker.md']])('names the state path %s', (path) => {
    expect(kinds([path])).toEqual([[path, 'state-folder']]);
  });

  it.each([['coordinator'], ['coordinator/CLAUDE.md'], ['coordinator/deep/er/file']])('names the coordinator path %s', (path) => {
    expect(kinds([path])).toEqual([[path, 'session-folder']]);
  });

  it.each([['web'], ['web/src/index.ts'], ['api/README.md']])('names the path %s under a clone folder', (path) => {
    expect(kinds([path])).toEqual([[path, 'clone']]);
  });

  it('names no clone path when the caller gives no clone folder', () => {
    expect(kinds(['web/src/index.ts'], [])).toEqual([]);
  });

  it('compares the names without letter case and in the normal form of Unicode, as a case-blind file system does', () => {
    expect(kinds(['Factory.Local.YAML', '.FACTORY/node.json', 'Coordinator/CLAUDE.md', 'WEB/x', 'ｗeb/y'])).toEqual([
      ['Factory.Local.YAML', 'local-file'],
      ['.FACTORY/node.json', 'state-folder'],
      ['Coordinator/CLAUDE.md', 'session-folder'],
      ['WEB/x', 'clone'],
      ['ｗeb/y', 'clone'],
    ]);
  });

  it('does not name a path whose name only starts like a stop path', () => {
    expect(kinds(['coordinators/x', '.factory-notes/x', 'factory.local.yaml.example', 'webapp/x', 'setup/web/x', 'x/coordinator/y'])).toEqual([]);
  });

  it('names every problem in the order of the list', () => {
    expect(kinds(['setup/a', 'coordinator/x', 'factory.local.yaml', '.factory/n'])).toEqual([
      ['coordinator/x', 'session-folder'],
      ['factory.local.yaml', 'local-file'],
      ['.factory/n', 'state-folder'],
    ]);
  });
});

describe('the tracked paths that a session can load', () => {
  it.each([
    'CLAUDE.md',
    'CLAUDE.local.md',
    'AGENTS.md',
    'GEMINI.md',
    '.claude/CLAUDE.md',
    '.claude/rules/style.md',
    '.claude/rules/deep/more.md',
    '.github/copilot-instructions.md',
    '.cursor/rules/a.mdc',
    '.claude/settings.json',
    'docs/CLAUDE.md',
    'tools/deep/.claude/settings.local.json',
    'Claude.md',
    'sub/agents.md',
  ])('takes %s as an instruction file or a settings file', (path) => {
    expect(isInstructionPath(path)).toBe(true);
  });

  it.each(['README.md', 'setup/coordinator.md', 'notes/CLAUDE.md.txt', 'claude-notes.md', '.claude-plugin/plugin.json', 'factory.yaml'])(
    'takes %s as neither',
    (path) => {
      expect(isInstructionPath(path)).toBe(false);
    },
  );

  it.each([
    '.claude/settings.json',
    '.claude/settings.local.json',
    'web/.claude/settings.json',
    'a/b/c/.claude/settings.team.json',
    '.CLAUDE/Settings.JSON',
  ])('takes %s as a Claude settings path at any depth', (path) => {
    expect(isClaudeSettingsPath(path)).toBe(true);
  });

  it.each(['.claude/CLAUDE.md', 'settings.json', '.claude/settings.txt', '.claude/notes/settings.json', 'claude/settings.json'])(
    'does not take %s as a Claude settings path',
    (path) => {
      expect(isClaudeSettingsPath(path)).toBe(false);
    },
  );
});

describe('the tracked paths under one folder', () => {
  const tracked = ['factory.yaml', 'web/a.ts', 'Web/b.ts', 'work-copies/x', 'WORK-COPIES/y', 'webapp/c.ts', 'a/web/d.ts'];

  it('gives the paths whose first part is the folder, in any letter case, in the order of the list', () => {
    expect(trackedUnder(tracked, 'web')).toEqual(['web/a.ts', 'Web/b.ts']);
    expect(trackedUnder(tracked, 'work-copies')).toEqual(['work-copies/x', 'WORK-COPIES/y']);
  });

  it('gives nothing for a folder that nothing tracks, and never takes a path with the folder name in the middle', () => {
    expect(trackedUnder(tracked, 'api')).toEqual([]);
    expect(trackedUnder(['a/web/d.ts'], 'web')).toEqual([]);
  });

  it('does not take a file at the top for a folder of the same name', () => {
    expect(trackedUnder(['web'], 'web')).toEqual([]);
  });
});

describe('the paths that the ignore check probes', () => {
  it('names the local file, the node file of the state folder, a coordinator file, a work copies path and a file in each clone', () => {
    expect(ignoreProbesOf(['web', 'api'])).toEqual({
      local: 'factory.local.yaml',
      state: '.factory/node.json',
      coordinator: 'coordinator/CLAUDE.md',
      workCopies: 'work-copies/probe',
      clones: ['web/CLAUDE.md', 'api/CLAUDE.md'],
    });
  });

  it('names no clone for a root without projects', () => {
    expect(ignoreProbesOf([]).clones).toEqual([]);
  });
});
