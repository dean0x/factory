import { z } from 'zod';
import { usageError, type CliResult } from '../../cli/errors.js';
import type { CommandOutput, LineLevel, OutLine } from '../../cli/output.js';
import type { Given } from '../../cli/table.js';
import type { Deps } from '../../core/deps.js';
import { ok } from '../../core/result.js';
import { onPath, toolNames } from '../../core/tools.js';
import { commands, commandText, flags, flagText } from '../../names.js';
import type { RecipeHost } from '../entry.js';
import { checkSchema, countsOf, totalOf, type Counts } from './check-runs.js';
import { githubRepoOf, mergeCheck, parsePrNumber, runPrView, type PrReader } from './github-pr.js';
import { isCutRollup } from './merge-ready.js';
import { checksAfterRerun, proveRetry, rerunJob, rerunState } from './pr-retry.js';
import {
  checkListTooLong,
  checkRollupReason,
  prCommands,
  prFlags,
  prWatchCommand,
  prWatchLabels,
  prWatchPoll,
  prWatchSchemaId,
  prWatchWords,
  type PrWatchResult,
} from './words.js';

/*
 * `pr watch` reads the checks of one PR at one head, one `gh pr view` call at a time, and says in one fixed word what happened.
 * The watch can start a job again only with the retry option. It never prints text of gh. A pass does not show that the PR can merge.
 */

/** The four fields of `gh pr view --json` for the watch. A PR with no checks can give null for the list. */
const snapshotSchema = z.object({
  headRefOid: z.string().regex(mergeCheck.shaPattern),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  statusCheckRollup: z.array(checkSchema).max(prWatchPoll.maxChecks).nullable(),
  reviewDecision: z.enum(['', 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']),
});

type Snapshot = z.infer<typeof snapshotSchema>;

/** The `--json` field list of `gh pr view`: the keys of the schema, in its order. */
const SNAPSHOT_FIELDS = Object.keys(snapshotSchema.shape).join(',');

/** One read: the answer of gh as a snapshot, or null for a read failure. A read failure is never a pass. */
const readSnapshot = async (deps: Deps, repo: string, number: number): Promise<Snapshot | 'too-long' | null> => {
  const read = await runPrView(deps, {
    repo,
    number: String(number),
    fields: SNAPSHOT_FIELDS,
    maxOutputChars: prWatchPoll.maxSnapshotChars,
  });
  if (read.kind === 'too-long') return read.kind;
  if (read.kind !== 'parsed') return null;
  const parsed = snapshotSchema.safeParse(read.value);
  return parsed.success ? parsed.data : null;
};

/**
 * The first event of a read, in this order: the head moved, the PR is merged, the PR is closed, the review decision changed since the
 * baseline, no checks in the first reads, a failed check, and every check passed (at least one). Null means: wait for the next read.
 */
const eventOf = (snapshot: Snapshot, head: string, review: string, counts: Counts, noChecks: boolean): PrWatchResult | null => {
  if (snapshot.headRefOid !== head) return 'head-moved';
  if (snapshot.state === 'MERGED') return 'merged';
  if (snapshot.state === 'CLOSED') return 'closed';
  if (snapshot.reviewDecision !== review) return 'review-changed';
  if (noChecks) return 'no-checks';
  if (counts.failed > 0) return 'failed';
  return counts.pending === 0 && counts.passed > 0 ? 'passed' : null;
};

const STOP_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
/** A handler replaces the default end of the process. HUP gets one that does nothing, so a lost terminal does not end the watch. */
const IGNORED_SIGNALS: readonly NodeJS.Signals[] = ['SIGHUP'];

interface StopWatch {
  /** True after INT or TERM, or when the parent process has changed. */
  ended(): boolean;
  /** A wait of `ms` milliseconds. A stop ends it at once. */
  wait(ms: number): Promise<void>;
  /** Remove every signal handler. */
  release(): void;
}

const startStopWatch = (deps: Deps): StopWatch => {
  const parent = deps.parentPid();
  let signalled = false;
  let wake: () => void = () => undefined;
  const onStop = (): void => {
    signalled = true;
    wake();
  };
  const onIgnored = (): void => undefined;
  for (const signal of STOP_SIGNALS) deps.signals.on(signal, onStop);
  for (const signal of IGNORED_SIGNALS) deps.signals.on(signal, onIgnored);
  return {
    ended: () => signalled || deps.parentPid() !== parent,
    // Each wait makes its own promise, so no promise gains a reaction at each wait.
    wait: (ms) =>
      new Promise<void>((resolve) => {
        if (signalled) {
          resolve();
          return;
        }
        wake = resolve;
        void deps.sleep(ms).then(resolve, resolve);
      }),
    release: () => {
      for (const signal of STOP_SIGNALS) deps.signals.off(signal, onStop);
      for (const signal of IGNORED_SIGNALS) deps.signals.off(signal, onIgnored);
    },
  };
};

interface WatchRequest {
  readonly repo: string;
  readonly number: number;
  /** The head to watch, from the head flag. Null: the head of the first good read. */
  readonly head: string | null;
  readonly retry: boolean;
  readonly requireFullChecks?: boolean;
}

/** How a watch ended. The head and review come from the first good read, and the counts come from the last good read. */
export interface WatchOutcome {
  readonly result: PrWatchResult;
  readonly head: string | null;
  readonly review: string | null;
  readonly counts: Counts | null;
  readonly reads: number;
  readonly retry: { readonly reruns: number; readonly rerunsNotConfirmed: number } | null;
  readonly reason?: string;
}

const readLimit = (retry: boolean): number => prWatchPoll.reads * (retry ? 1 + prWatchPoll.maxReruns : 1);

/**
 * Each set has at most `prWatchPoll.reads` reads, `intervalMs` apart. A write starts a new set.
 * The first good PR read pins the head and the review decision. A read
 * failure counts toward `failuresInRow`, and a good read resets that count. A stop ends the loop at the next check, which comes
 * before each read and ends a wait at once.
 *
 * With a head flag, GitHub can show the old head for some seconds after a push. Until the pinned head has shown once, a read of
 * another head is ignored for `headLagReads` reads: its checks, state and review decision count toward no verdict and set no
 * baseline. The next such read ends the watch with HEAD MOVED. Once the pinned head has shown, another head ends the watch at once.
 */
const loop = async (deps: Deps, request: WatchRequest, stop: StopWatch): Promise<WatchOutcome> => {
  let head = request.head;
  let review: string | null = null;
  let counts: Counts | null = null;
  let failures = 0;
  let emptyReads = 0;
  let pinnedHeadShown = false;
  let lagReads = 0;
  let reads = 0;
  let reruns = 0;
  let rerunsNotConfirmed = 0;
  const started = new Map<string, string>();
  const changedRuns = new Set<string>();
  const ended = (result: PrWatchResult, reason?: string): WatchOutcome => ({
    result, head, review, counts, reads, retry: request.retry ? { reruns, rerunsNotConfirmed } : null,
    ...(reason === undefined ? {} : { reason }),
  });
  const maxReads = readLimit(request.retry);

  for (let phaseReads = 0; reads < maxReads && phaseReads < prWatchPoll.reads;) {
    if (reads > 0) await stop.wait(prWatchPoll.intervalMs);
    if (stop.ended()) return ended('stopped');
    reads += 1;
    phaseReads += 1;
    failures += 1;
    const snapshot = await readSnapshot(deps, request.repo, request.number);
    if (request.requireFullChecks && stop.ended()) return ended('stopped');
    if (snapshot === 'too-long' && request.requireFullChecks) return ended('unreadable', checkListTooLong);
    if (snapshot === null || snapshot === 'too-long') {
      if (failures >= prWatchPoll.failuresInRow) return ended('unreadable');
      continue;
    }
    head ??= snapshot.headRefOid;
    if (snapshot.headRefOid === head) {
      pinnedHeadShown = true;
    } else if (!pinnedHeadShown && lagReads < prWatchPoll.headLagReads) {
      lagReads += 1;
      failures = 0;
      continue;
    }
    review ??= snapshot.reviewDecision;
    const checks = checksAfterRerun(request.repo, snapshot.statusCheckRollup ?? [], started);
    const nextCounts = countsOf(checks);
    if (reads <= prWatchPoll.zeroChecksReads && totalOf(nextCounts) === 0) emptyReads += 1;
    const noChecks = reads === prWatchPoll.zeroChecksReads && emptyReads === prWatchPoll.zeroChecksReads;
    let event = eventOf(snapshot, head, review, nextCounts, noChecks);
    if (request.requireFullChecks && (event === 'passed' || event === 'failed' || event === null) && isCutRollup(snapshot.statusCheckRollup)) {
      return ended('unreadable', checkRollupReason);
    }
    const rerunsLeft = prWatchPoll.maxReruns - reruns;
    if (event === 'failed' && request.retry && rerunsLeft > 0) {
      const proof = await proveRetry(deps, { repo: request.repo, head }, checks, rerunsLeft, stop.ended);
      if (stop.ended()) return ended('stopped');
      if (proof.kind === 'unreadable') {
        if (failures >= prWatchPoll.failuresInRow) return ended('unreadable');
        continue;
      }
      if (proof.kind === 'pending') event = null;
      if (proof.kind === 'proven') {
        reruns += 1;
        phaseReads = 0;
        changedRuns.add(proof.job.runId);
        // A write that gh reports as failed can still have started the job. The next read shows it.
        const write = await rerunJob(deps, proof);
        if (write.ok) started.set(proof.job.jobId, proof.job.runId);
        else rerunsNotConfirmed += 1;
        event = null;
      }
    }
    if (event === 'passed' && changedRuns.size > 0) {
      const state = await rerunState(deps, request.repo, changedRuns, stop.ended);
      if (stop.ended()) return ended('stopped');
      if (state === 'unreadable') {
        if (failures >= prWatchPoll.failuresInRow) return ended('unreadable');
        continue;
      }
      if (state === 'pending') event = null;
    }
    counts = nextCounts;
    failures = 0;
    if (event !== null) return ended(event);
  }
  return ended('no-change');
};

export const watchPr = async (deps: Deps, request: WatchRequest): Promise<WatchOutcome> => {
  const stop = startStopWatch(deps);
  try {
    return await loop(deps, request, stop);
  } finally {
    stop.release();
  }
};

const EXIT_PASSED = 0;
const EXIT_UNREADABLE = 1;
const EXIT_VERDICT = 3;

/** The exit code of each result: 0 for a pass, 1 for a watch that could not read, 3 for every other verdict. */
const EXIT_CODES: Readonly<Record<PrWatchResult, number>> = {
  passed: EXIT_PASSED,
  failed: EXIT_VERDICT,
  'head-moved': EXIT_VERDICT,
  closed: EXIT_VERDICT,
  merged: EXIT_VERDICT,
  'review-changed': EXIT_VERDICT,
  'no-checks': EXIT_VERDICT,
  'no-change': EXIT_VERDICT,
  unreadable: EXIT_UNREADABLE,
  stopped: EXIT_VERDICT,
};

const LEVELS: Readonly<Record<PrWatchResult, LineLevel>> = {
  passed: 'ok',
  failed: 'warn',
  'head-moved': 'warn',
  closed: 'warn',
  merged: 'warn',
  'review-changed': 'warn',
  'no-checks': 'warn',
  'no-change': 'warn',
  unreadable: 'fail',
  stopped: 'warn',
};

/** The command that the remedy lines name. */
const WATCH_LINE = `${prWatchCommand} PR`;

const unreadableRemedy = (again: string): string =>
  `Check that ${toolNames.gh} is installed and signed in to ${mergeCheck.host}, then run ${again} again.`;

/**
 * The output of a watch. Line 1 is the fixed word, the PR number and the pinned head. The next lines are the counts of the checks and
 * the reads. The remedy comes with UNREADABLE only. Every value is a fixed word, a count, the PR number or a 40 digit hex head: no text
 * of gh is printed.
 */
export const watchOutputOf = (outcome: WatchOutcome, number: number, again = `"${WATCH_LINE}"`): CommandOutput => {
  const labels = prWatchLabels;
  const { retry } = outcome;
  const notConfirmed = retry !== null && retry.rerunsNotConfirmed > 0 ? ` (${retry.rerunsNotConfirmed} ${labels.notConfirmed})` : '';
  const first = [prWatchWords[outcome.result], String(number), ...(outcome.head === null ? [] : [outcome.head])].join(' ');
  const lines: readonly OutLine[] = [
    { level: LEVELS[outcome.result], text: first },
    ...(outcome.counts === null
      ? []
      : [
          {
            level: 'text' as const,
            text: `${labels.checks}: ${labels.passed} ${outcome.counts.passed}, ${labels.failed} ${outcome.counts.failed}, ${labels.pending} ${outcome.counts.pending}`,
          },
        ]),
    { level: 'text', text: `${labels.reads}: ${outcome.reads} ${labels.of} ${readLimit(retry !== null)}` },
    ...(retry === null ? [] : [
      { level: 'text' as const, text: `${labels.reruns}: ${retry.reruns} ${labels.of} ${prWatchPoll.maxReruns}${notConfirmed}` },
    ]),
    ...(outcome.reason === undefined ? [] : [{ level: 'text' as const, text: `${outcome.reason}.` }]),
    ...(outcome.result === 'unreadable' ? [{ level: 'text' as const, text: unreadableRemedy(again) }] : []),
  ];
  const code = EXIT_CODES[outcome.result];
  return {
    lines,
    json: {
      schema: prWatchSchemaId,
      result: outcome.result,
      pr: number,
      head: outcome.head,
      counts: outcome.counts,
      reads: outcome.reads,
      ...(outcome.reason === undefined ? {} : { reasons: [outcome.reason] }),
      ...(retry ?? {}),
    },
    warnings: [],
    failed: code !== EXIT_PASSED,
    ...(code === EXIT_PASSED ? {} : { exitCode: code }),
  };
};

/** The words of a refusal for a project that is not on GitHub. */
const READER: PrReader = { name: prWatchCommand, command: commands.pr, usage: `${prCommands.watch} PR` };

/** The label of the PR number in the message of a bad number. */
const NUMBER_LABEL = 'PR number';

interface WatchArgs {
  readonly number: number;
  readonly head: string | null;
  readonly projectId: string | undefined;
  readonly home: string | undefined;
}

/** Check the PR number and head before any other step. A fault is a usage error (exit 2). */
const parseWatchArgs = (words: readonly string[], given: Given): CliResult<WatchArgs> => {
  const [text, ...extra] = words;
  if (text === undefined || extra.length > 0) {
    return usageError(`${commandText(commands.pr)} ${prCommands.watch} needs exactly one PR number`, `Run "${WATCH_LINE}" again.`);
  }
  const number = parsePrNumber(text, NUMBER_LABEL);
  if (!number.ok) return number;
  const head = given.string(prFlags.head) ?? null;
  if (head !== null && !mergeCheck.shaPattern.test(head)) {
    return usageError(`${flagText(prFlags.head)}: must be a full commit id of 40 lowercase hex digits`, `Run "${WATCH_LINE}" again.`);
  }
  return ok({ number: number.value, head, projectId: given.string(flags.project), home: given.string(flags.home) });
};

/**
 * `pr watch PR`: the order of the steps is fixed. The words of the command line (exit 2). The node through the host object (exit 1
 * for a path that is not a folder). The project through the host object (exit 2
 * for a project that is not named, not listed or missing, exit 1 for a config that cannot be read). The repo of the project: a project
 * with no GitHub URL is a usage error (exit 2). Then gh on PATH (UNREADABLE, exit 1), then the watch. No gh call comes before the last step.
 */
export const runWatch = async (host: RecipeHost, deps: Deps, words: readonly string[], given: Given): Promise<CliResult<CommandOutput>> => {
  const args = parseWatchArgs(words, given);
  if (!args.ok) return args;
  const { number, head } = args.value;
  const retry = given.bool(prFlags.retry);
  const home = await host.locateNode(deps, args.value.home, commands.pr);
  if (!home.ok) return home;
  const project = await host.loadProject(deps, home.value, args.value.projectId, commands.pr);
  if (!project.ok) return project;
  const repo = githubRepoOf(project.value.url ?? '', READER);
  if (!repo.ok) return usageError(repo.error.message, repo.error.hint);
  if (!(await onPath(deps, toolNames.gh))) {
    return ok(watchOutputOf({
      result: 'unreadable', head, review: null, counts: null, reads: 0, retry: retry ? { reruns: 0, rerunsNotConfirmed: 0 } : null,
    }, number));
  }
  return ok(watchOutputOf(await watchPr(deps, { repo: repo.value, number, head, retry }), number));
};
