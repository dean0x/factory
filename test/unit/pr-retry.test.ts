import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { proveRetry } from '../../src/recipes/software/pr-retry.js';
import { createFakeDeps, exited, registerRoot } from '../helpers/fake-deps.js';
import { seedConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';
import { HOME, NODE } from '../helpers/slot-fixture.js';

const fixture = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'gh', 'job-not-acquired.json'), 'utf8'));
const LINK = 'https://github.com/acme/web/actions/runs/123/job/456';
const HOSTILE = 'NO-GH-TEXT-IN-OUTPUT';
const replies = {
  job: JSON.stringify(fixture.job),
  run: JSON.stringify(fixture.run),
  annotations: JSON.stringify(fixture.annotations),
};

const watch = async (detailsUrl: unknown = LINK, answers: Partial<typeof replies> = {}, command = ['watch']) => {
  const deps = createFakeDeps({
    env: { PATH: '/bin', XDG_STATE_HOME: '/state' },
    run: ({ args }) => {
      if (args.includes('POST')) return exited(1, HOSTILE, HOSTILE);
      const path = args.find((arg) => arg.startsWith('repos/'));
      if (path?.includes('/annotations')) return exited(0, answers.annotations ?? replies.annotations);
      if (path?.includes('/jobs/')) return exited(0, answers.job ?? replies.job);
      if (path?.includes('/runs/')) return exited(0, answers.run ?? replies.run);
      return exited(0, JSON.stringify({
        headRefOid: fixture.job.head_sha, state: 'OPEN', reviewDecision: '',
        statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl }],
      }));
    },
  });
  seedConfig(deps, HOME);
  registerRoot(deps, HOME, NODE);
  deps.seed('/bin/gh', '');
  const sink = captureSink();
  const code = await runCli(['pr', ...command, '12', '--retry', '--home', HOME], deps, sink);
  const calls = deps.calls.filter((call) => call.command === 'gh');
  const out = sink.out.join('');
  expect(`${out}${sink.errors.join('')}`).not.toContain(HOSTILE);
  return { code, out, posts: calls.filter(({ args }) => args.includes('POST')), calls };
};

describe('pr watch retry: the job proof', () => {
  it('does not return proof when a stop comes during the final read', async () => {
    let stopped = false;
    const deps = createFakeDeps({ run: ({ args }) => {
      const path = args.at(-1);
      if (path?.includes('/jobs/')) return exited(0, replies.job);
      if (path?.includes('/runs/')) return exited(0, replies.run);
      stopped = true;
      return exited(0, replies.annotations);
    } });
    const proof = await proveRetry(deps, { repo: 'acme/web', head: fixture.job.head_sha }, [
      { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'CANCELLED', detailsUrl: LINK },
    ], 3, () => stopped);
    expect(proof.kind).toBe('pending');
  });

  it('uses only the pinned repo and IDs for its reads and each write, and stops after three refused writes', async () => {
    const result = await watch();
    expect(result.calls.slice(1, 5).map(({ args }) => args)).toEqual([
      ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/acme/web/actions/jobs/456'],
      ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/acme/web/actions/runs/123'],
      ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/acme/web/check-runs/456/annotations?per_page=100'],
      ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/web/actions/jobs/456/rerun'],
    ]);
    expect(result.posts).toHaveLength(3);
    expect(result.out).toContain('Reruns: 3 of 3 (3 not confirmed)');
    expect(result.out).toContain('FAILED');
    expect(result.out).not.toContain(LINK);
  });

  it('uses the same three-attempt limit when a merge waits', async () => {
    const result = await watch(LINK, {}, ['merge', '--wait']);
    expect(result.posts.map(({ args }) => args.at(-1))).toEqual(Array(3).fill('repos/acme/web/actions/jobs/456/rerun'));
    expect(result.calls.some(({ args }) => args[1] === 'merge')).toBe(false);
    expect(result.code).toBe(3);
    expect(result.out).toContain('Reruns: 3 of 3 (3 not confirmed)');
  });

  it('does not start a job with a runner again when a merge waits', async () => {
    const result = await watch(LINK, { job: JSON.stringify({ ...fixture.job, runner_id: 2 }) }, ['merge', '--wait']);
    expect(result.posts).toEqual([]);
    expect(result.code).toBe(3);
    expect(result.out).toContain('FAILED');
  });

  it('accepts a link with another case of the repo name, and writes to the pinned repo', async () => {
    const result = await watch(LINK.replace('acme/web', 'Acme/Web'));
    expect(result.posts[0]?.args.at(-1)).toBe('repos/acme/web/actions/jobs/456/rerun');
  });

  it.each([
    ['another host', LINK.replace('github.com', 'example.test')],
    ['another repo', LINK.replace('acme/web', 'acme/api')],
    ['another scheme', LINK.replace('https:', 'http:')],
    ['a run link', LINK.replace('/job/456', '')],
    ['a job id with other characters', LINK.replace('456', '45a')],
    ['a run id with other characters', LINK.replace('123', '12a')],
    ['a suffix', `${LINK}?text=${HOSTILE}`],
    ['a new line', `${LINK}\n`],
    ['a non-text link', { value: LINK }],
  ])('refuses %s without a POST', async (_name, link) => {
    const result = await watch(link);
    expect(result.posts).toHaveLength(0);
    expect(result.calls).toHaveLength(1);
    expect(result.code).toBe(3);
    expect(result.out).toContain('FAILED');
  });

  it.each([
    ['another job id', { id: 457 }],
    ['another run id', { run_id: 124 }],
    ['another head', { head_sha: 'b'.repeat(40) }],
    ['a different conclusion', { conclusion: 'failure' }],
    ['a runner', { runner_id: 2 }],
    ['steps', { steps: [{ name: HOSTILE }] }],
  ])('refuses a job with %s without a POST', async (_name, fields) => {
    const result = await watch(LINK, { job: JSON.stringify({ ...fixture.job, ...fields }) });
    expect(result.posts).toHaveLength(0);
    expect(result.code).toBe(3);
    expect(result.out).toContain('FAILED');
  });

  it('ends with FAILED and no POST when a person cancelled the job', async () => {
    const result = await watch(LINK, { annotations: JSON.stringify([{ message: 'The operation was canceled.' }]) });
    expect(result.posts).toHaveLength(0);
    expect(result.code).toBe(3);
    expect(result.out).toContain('FAILED');
  });

  it.each(['job', 'run', 'annotations'] as const)('counts an unreadable %s as a failed read and makes no POST', async (key) => {
    const result = await watch(LINK, { [key]: HOSTILE });
    expect(result.posts).toHaveLength(0);
    expect(result.code).toBe(1);
    expect(result.out).toContain('UNREADABLE');
    expect(result.out).toContain('Reads: 3 of 240');
  });
});
