import { z } from 'zod';
import { failure, type CliResult } from '../../cli/errors.js';
import type { Deps } from '../../core/deps.js';
import { ok } from '../../core/result.js';
import { toolNames } from '../../core/tools.js';
import { ghTimeoutMs } from '../../names.js';
import { classOf, type Check } from './check-runs.js';
import { mergeCheck, readGhJson } from './github-pr.js';

const JOB_PATH = /^([0-9]+)\/job\/([0-9]+)$/;
const MAX_API_CHARS = 262_144;
const MAX_ANNOTATIONS = 100;
const NOT_ACQUIRED = /\bnot acquired by Runner\b/;

interface JobLink {
  readonly runId: string;
  readonly jobId: string;
}

interface Target {
  readonly repo: string;
  readonly head: string;
}

type Run = Pick<Deps, 'run'>;

const jobSchema = z.object({
  id: z.int().positive(),
  run_id: z.int().positive(),
  head_sha: z.string().regex(mergeCheck.shaPattern),
  conclusion: z.string().nullable(),
  runner_id: z.int().nonnegative().nullable(),
  steps: z.array(z.unknown()),
});

const runSchema = z.object({
  id: z.int().positive(),
  status: z.enum(['completed', 'queued', 'in_progress', 'requested', 'waiting', 'pending']),
});

const annotationsSchema = z.array(z.object({ message: z.string() })).max(MAX_ANNOTATIONS);

const apiArgs = (repo: string, method: 'GET' | 'POST', path: string): readonly string[] =>
  ['api', '--hostname', mergeCheck.host, '--method', method, `repos/${repo}/${path}`];

/** Accept only a cancelled check with a job link on the pinned repo. GitHub ignores the case of a repo name. Use no part of the link as an API address. */
const jobOf = (repo: string, check: Check): JobLink | null => {
  if (check.__typename !== 'CheckRun' || check.status !== 'COMPLETED' || check.conclusion !== 'CANCELLED') return null;
  const prefix = `https://${mergeCheck.host}/${repo}/actions/runs/`;
  const link = check.detailsUrl ?? '';
  if (link.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  const tail = link.slice(prefix.length);
  const match = JOB_PATH.exec(tail);
  return match !== null && match[0] === tail && match[1] !== undefined && match[2] !== undefined
    ? { runId: match[1], jobId: match[2] }
    : null;
};

/** Count an old cancellation as pending after a successful write for that job. */
export const checksAfterRerun = (repo: string, checks: readonly Check[], started: ReadonlyMap<string, string>): readonly Check[] =>
  started.size === 0 ? checks : checks.map((check) => {
    const link = jobOf(repo, check);
    return link !== null && started.get(link.jobId) === link.runId && check.__typename === 'CheckRun'
      ? { ...check, status: 'QUEUED' }
      : check;
  });

const readApi = async <T>(deps: Run, repo: string, path: string, schema: z.ZodType<T>): Promise<T | null> => {
  const response = await readGhJson(deps, apiArgs(repo, 'GET', path), MAX_API_CHARS);
  const parsed = response.kind === 'parsed' ? schema.safeParse(response.value) : null;
  return parsed?.success === true ? parsed.data : null;
};

type RunState = 'complete' | 'pending' | 'unreadable';

const readRunState = async (deps: Run, repo: string, runId: string): Promise<RunState> => {
  const run = await readApi(deps, repo, `actions/runs/${runId}`, runSchema);
  if (run === null || String(run.id) !== runId) return 'unreadable';
  return run.status === 'completed' ? 'complete' : 'pending';
};

export type RetryProof =
  | { readonly kind: 'proven'; readonly repo: string; readonly job: JobLink }
  | { readonly kind: 'failed' | 'pending' | 'unreadable' };

const readProof = async (
  deps: Run, { repo, head }: Target, link: JobLink, readRun: (runId: string) => Promise<RunState>, stopped: () => boolean,
): Promise<RetryProof> => {
  if (stopped()) return { kind: 'pending' };
  const job = await readApi(deps, repo, `actions/jobs/${link.jobId}`, jobSchema);
  if (job === null) return { kind: 'unreadable' };
  if (String(job.id) !== link.jobId || String(job.run_id) !== link.runId || job.head_sha !== head ||
      job.conclusion !== 'cancelled' || job.runner_id !== 0 || job.steps.length !== 0) return { kind: 'failed' };
  if (stopped()) return { kind: 'pending' };
  const state = await readRun(link.runId);
  if (state === 'unreadable') return { kind: 'unreadable' };
  if (stopped()) return { kind: 'pending' };
  const annotations = await readApi(deps, repo, `check-runs/${link.jobId}/annotations?per_page=${MAX_ANNOTATIONS}`, annotationsSchema);
  if (annotations === null) return { kind: 'unreadable' };
  if (!annotations.some(({ message }) => NOT_ACQUIRED.test(message))) return { kind: 'failed' };
  return state === 'complete' ? { kind: 'proven', repo, job: link } : { kind: 'pending' };
};

/** Check every failed check before a write. One real failure ends the watch, even if another proof is unreadable. */
export const proveRetry = async (
  deps: Run, target: Target, checks: readonly Check[], rerunsLeft: number, stopped: () => boolean,
): Promise<RetryProof> => {
  const links: JobLink[] = [];
  for (const check of checks) {
    if (classOf(check) !== 'failed') continue;
    const link = jobOf(target.repo, check);
    if (link === null) return { kind: 'failed' };
    links.push(link);
  }
  // Each job needs one rerun. The watch cannot pass if there are not enough attempts left.
  if (links.length > rerunsLeft) return { kind: 'failed' };

  const runStates = new Map<string, RunState>();
  const readRun = async (runId: string): Promise<RunState> => {
    const seen = runStates.get(runId);
    if (seen !== undefined) return seen;
    const state = await readRunState(deps, target.repo, runId);
    runStates.set(runId, state);
    return state;
  };
  let ready: RetryProof | undefined;
  let wait = false;
  let unreadable = false;
  for (const link of links) {
    const proof = await readProof(deps, target, link, readRun, stopped);
    if (proof.kind === 'failed') return proof;
    if (proof.kind === 'unreadable') unreadable = true;
    if (proof.kind === 'pending') wait = true;
    if (proof.kind === 'proven') ready ??= proof;
  }
  if (stopped()) return { kind: 'pending' };
  if (unreadable) return { kind: 'unreadable' };
  return wait ? { kind: 'pending' } : ready ?? { kind: 'failed' };
};

/** A pass needs each run that this watch changed to be complete. */
export const rerunState = async (deps: Run, repo: string, runIds: ReadonlySet<string>, stopped: () => boolean): Promise<RunState> => {
  let state: RunState = 'complete';
  for (const runId of runIds) {
    if (stopped()) return 'pending';
    const run = await readRunState(deps, repo, runId);
    if (run === 'unreadable') return run;
    if (run === 'pending') state = run;
  }
  return state;
};

/** Start only the proven job again. Do not repeat text of gh. */
export const rerunJob = async (deps: Run, proof: Extract<RetryProof, { kind: 'proven' }>): Promise<CliResult<void>> => {
  const argv = apiArgs(proof.repo, 'POST', `actions/jobs/${proof.job.jobId}/rerun`);
  const run = await deps.run(toolNames.gh, argv, { timeoutMs: ghTimeoutMs });
  return run.ok && run.value.exitCode === 0 ? ok(undefined) : failure('gh could not start the job again.');
};
