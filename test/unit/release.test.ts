import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = join(__dirname, '..', '..');
const NOTES_SCRIPT = join(ROOT, 'scripts', 'release-notes.sh');
const WORKFLOW = join(ROOT, '.github', 'workflows', 'release.yml');

const notes = (args: readonly string[]) => {
  const result = spawnSync('sh', [NOTES_SCRIPT, ...args], { encoding: 'utf8' });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

describe('the release notes script', () => {
  let dir: string;
  let changelog: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'factory-notes-'));
    changelog = join(dir, 'CHANGELOG.md');
    await writeFile(
      changelog,
      [
        '# Changelog',
        '',
        '## [10.2.0] - 2030-02-01',
        '',
        '- Ten.',
        '',
        '## [0.2.0-rc.1] - 2030-01-15',
        '- Candidate.',
        '',
        '## [0.2.0] - 2030-01-02',
        '',
        'Summary',
        '',
        '- One.',
        '',
        '## [0.1.0] - 2030-01-01',
        '',
        '## 0.0.1 (not released)',
        '- Old.',
        '',
      ].join('\n'),
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('prints the section of the exact version, without the blank lines at the edges', () => {
    expect(notes(['0.2.0', changelog])).toEqual({ code: 0, out: 'Summary\n\n- One.\n', err: '' });
    expect(notes(['0.2.0-rc.1', changelog]).out).toBe('- Candidate.\n');
  });

  it('exits with code 1 for a missing or empty section', () => {
    expect(notes(['0.3.0', changelog]).code).toBe(1);
    expect(notes(['0.1.0', changelog]).code).toBe(1);
    expect(notes(['0.0.1', changelog]).code).toBe(1);
  });

  it('exits with code 2 for a bad version, a missing file or a wrong count of arguments', () => {
    expect(notes(['0.2', changelog]).code).toBe(2);
    expect(notes(['0.2.0', join(dir, 'missing.md')]).code).toBe(2);
    expect(notes([]).code).toBe(2);
  });

  it('prints the notes of the version in package.json from the real CHANGELOG', () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
    const result = spawnSync('sh', [NOTES_SCRIPT, version], { cwd: ROOT, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(100);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(125_000);
  });
});

interface Step {
  readonly name?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
}
interface Job {
  readonly environment?: string;
  readonly permissions?: Record<string, string>;
  readonly steps: readonly Step[];
}
interface Workflow {
  readonly on: { readonly push: { readonly tags: readonly string[] } };
  readonly permissions: Record<string, string>;
  readonly jobs: Record<string, Job>;
}

describe('the release workflow', () => {
  const text = readFileSync(WORKFLOW, 'utf8');
  const workflow = parse(text) as Workflow;

  it('runs on a release tag and skips the early-access tags', () => {
    expect(workflow.on.push.tags).toEqual(['v*.*.*', '!v*-ea.*']);
  });

  it('holds no npm token and no registry-url, so the publish can only use trusted publishing', () => {
    const code = text
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|registry-url|secrets\./);
  });

  it('gives id-token write only to the publish job, which runs in the environment npm-publish', () => {
    expect(workflow.permissions).toEqual({});
    const withIdToken = Object.entries(workflow.jobs)
      .filter(([, job]) => job.permissions?.['id-token'] === 'write')
      .map(([name]) => name);
    expect(withIdToken).toEqual(['publish']);
    expect(workflow.jobs.publish?.environment).toBe('npm-publish');
  });

  it('publishes only in the publish job, with provenance and with no install scripts', () => {
    const publishers = Object.entries(workflow.jobs).flatMap(([name, job]) =>
      job.steps.filter((step) => /\bnpm(@[\d.]+)? publish\b/.test(step.run ?? '')).map((step) => ({ name, run: step.run })),
    );
    expect(publishers).toHaveLength(1);
    expect(publishers[0]?.name).toBe('publish');
    expect(publishers[0]?.run).toContain('--provenance');
    expect(publishers[0]?.run).toContain('--ignore-scripts');
  });

  it('builds and checks the program in the publish job before the publish, which runs no build of its own', () => {
    const names = (workflow.jobs.publish?.steps ?? []).map((step) => step.name);
    const build = names.indexOf('Build');
    const check = names.indexOf('Verify the build');
    const publish = names.indexOf('Publish');
    expect(build).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(build);
    expect(publish).toBeGreaterThan(check);
  });

  it('installs the dependencies with no install scripts in every job', () => {
    const installs = Object.values(workflow.jobs).flatMap((job) =>
      job.steps.flatMap((step) => (step.run ?? '').split('\n')).filter((line) => /^\s*npm (ci|install)\b/.test(line)),
    );
    expect(installs.length).toBeGreaterThan(0);
    for (const run of installs) expect(run).toContain('--ignore-scripts');
  });
});
