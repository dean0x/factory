import { exitCodeOf, failure, usageError, type CliResult } from '../../cli/errors.js';
import { displayLine, type CommandOutput } from '../../cli/output.js';
import type { Given } from '../../cli/table.js';
import type { Deps } from '../../core/deps.js';
import { parseGithubRepo } from '../../core/git.js';
import { isMissingHome } from '../../core/home.js';
import { ok } from '../../core/result.js';
import { shellWord } from '../../core/shell-word.js';
import { commandLines, commands, commandText, flags, flagText, program } from '../../names.js';
import type { RecipeHost, RecipeProject, WorkHost } from '../entry.js';
import { checkOutcomeOf } from './check.js';
import { countsOf } from './check-runs.js';
import { confirmMerged, isGithubRepoName, runMerge, type MergeConfirmation, type MergeTarget } from './github-merge.js';
import { mergeCheck, parsePrNumber } from './github-pr.js';
import { checkReasonsOf, mergeWorkFor, type MergeDestination, type MergeItem, type MergeWork, type ReadinessStop } from './merge-ready.js';
import { watchOutputOf, watchPr, type WatchOutcome } from './pr-watch.js';
import {
  checkReasons, checkRemedies, checkRollupReason, checkWords, mergeMethod, mergeMethods, prFlags, prMergeCommand, prMergeLimits,
  prMergeSchemaId, prMergeWords, repoPlaceholder, softwareProjectKeys,
} from './words.js';

const COMMAND = commands.pr;
const USAGE_HINT = `Run "${commandText(commands.pr)} ${flagText(flags.help)}".`;
const NO_FACTORY = `no ${program} folder`;
const NO_PROJECT = `no project in this ${program} matches the repo`;
const AMBIGUOUS_PROJECT = `more than one project matches the repo; use ${flagText(flags.project)} to select one`;

type MergeOutcome =
  | { readonly kind: 'merged' | 'already-recorded' }
  | { readonly kind: 'merged-no-item'; readonly reason: string }
  | { readonly kind: 'merged-not-recorded'; readonly line: string; readonly remedy: string | null }
  | Exclude<MergeConfirmation, { kind: 'merged' }>;

interface MergeArgs {
  readonly number: number;
  /** The pin of the user, or undefined for the head that the read gives. */
  readonly head: string | undefined;
  readonly admin: boolean;
  /** True when the state line of a clean PR goes to stdout: not with `--json` or `--quiet`. */
  readonly showsState: boolean;
  readonly home: string | undefined;
  readonly project: string | undefined;
  readonly repo: string | undefined;
  readonly wait: boolean;
  readonly retry: boolean;
}

const parseMerge = (words: readonly string[], given: Given): CliResult<MergeArgs> => {
  const [text, extra] = words;
  if (text === undefined || extra !== undefined) return usageError(`${prMergeCommand} needs exactly one PR number`, USAGE_HINT);
  const number = parsePrNumber(text, 'PR number');
  if (!number.ok) return usageError(number.error.message, USAGE_HINT);
  const head = given.string(prFlags.head);
  if (head !== undefined && !mergeCheck.shaPattern.test(head)) {
    return usageError(`${flagText(prFlags.head)}: must be a full commit id of 40 lowercase hex digits`, USAGE_HINT);
  }
  const repo = given.string(prFlags.repo);
  if (repo !== undefined && !isGithubRepoName(repo)) {
    return usageError(`${flagText(prFlags.repo)}: give a GitHub repo as ${repoPlaceholder}.`, USAGE_HINT);
  }
  return ok({
    number: number.value, head, admin: given.bool(prFlags.admin), showsState: !given.bool(flags.json) && !given.bool(flags.quiet),
    home: given.string(flags.home), project: given.string(flags.project), repo, wait: given.bool(prFlags.wait), retry: given.bool(prFlags.retry),
  });
};

/** Record a merge that is done. The outcome tells a missing record from a merge that has no item to record. */
const recordMerge = async (destination: MergeDestination, target: MergeTarget, item: MergeItem): Promise<MergeOutcome> => {
  const { project } = destination;
  if (project === undefined) return { kind: 'merged-no-item', reason: destination.noItem };
  if (item.kind === 'none') return { kind: 'merged-no-item', reason: item.reason };
  const recorded = await project.work.record({ item: item.id, ref: String(target.number), head: target.head, project: project.id });
  if (recorded.ok) return { kind: recorded.value.recorded.changed ? 'merged' : 'already-recorded' };
  const { message, hint } = recorded.error;
  return {
    kind: 'merged-not-recorded', line: `${prMergeWords.recordError} ${displayLine(message, prMergeLimits.maxErrorChars)}`,
    remedy: hint === undefined ? null : displayLine(hint, prMergeLimits.maxErrorChars),
  };
};

interface OutputTarget {
  readonly number: number;
  readonly head: string | null;
}

const mergeOutput = (
  { number, head }: OutputTarget, result: string, exitCode: number, lines: readonly string[], fields: Record<string, unknown>, alwaysPrint = false,
): CommandOutput => ({
  lines: lines.map((text) => ({ level: 'text', text, alwaysPrint })),
  json: { schema: prMergeSchemaId, result, pr: number, head, ...fields },
  warnings: [],
  failed: exitCode !== 0,
  exitCode,
});

interface MergeReport {
  readonly target: MergeTarget;
  readonly item: MergeItem;
  readonly state: readonly string[];
  readonly project: string | undefined;
  /** Show the default only if we asked GitHub to merge without a project. */
  readonly requestedMethod: MergeDestination['method'];
  /** The error of the merge call, or null for a call that ended well. */
  readonly callError: string | null;
}

const outputOf = ({ target, item, state, project, requestedMethod, callError }: MergeReport, outcome: MergeOutcome): CommandOutput => {
  const verdict = prMergeWords[outcome.kind];
  // An item without a worker record needs an explicit project. A PR number alone can name another repo's PR.
  const projectWords = `${flagText(flags.project)} ${project ?? ''}`;
  const again = `"${prMergeCommand} ${target.number} ${projectWords}"`;
  const recordLine = (when: string): readonly string[] => item.kind === 'none' || project === undefined ? [] : [
    `${when} run "${commandText(commandLines.itemRecord)} ${item.id} ${flagText(flags.ref)} ${target.number} ${projectWords}".`,
  ];
  const failedCall = callError === null ? [] : [callError];
  const fields = { item: item.kind === 'none' ? null : item.id, state, ...(callError === null ? {} : { error: callError }) };
  switch (outcome.kind) {
    case 'merged':
    case 'already-recorded':
      return mergeOutput(target, outcome.kind, 0, [verdict], fields);
    case 'merged-no-item': {
      const method = requestedMethod === undefined ? [] : [`Requested method: ${requestedMethod}.`];
      return mergeOutput(target, outcome.kind, 0, [verdict, ...method, `${prMergeWords.noItem} ${outcome.reason}.`],
        { ...fields, noItem: outcome.reason, ...(requestedMethod === undefined ? {} : { requestedMethod }) }, true);
    }
    case 'merged-not-recorded': {
      const { line, remedy } = outcome;
      return mergeOutput(target, outcome.kind, exitCodeOf.failure, [verdict, line, ...(remedy === null ? [] : [remedy]), ...recordLine(`To record the merge, run ${again} again, or`)],
        { ...fields, recordError: line, ...(remedy === null ? {} : { remedy }) }, true);
    }
    case 'head-moved':
      return mergeOutput(target, outcome.kind, exitCodeOf['not-ready'], [verdict, checkReasons.headMoved, ...failedCall, checkRemedies.head],
        { ...fields, currentHead: outcome.head });
    case 'not-merged':
      return mergeOutput(target, outcome.kind, exitCodeOf.failure,
        [verdict, ...(callError === null ? recordLine('If GitHub merges the PR,') : [callError, prMergeWords.checkState])], fields);
    case 'unknown':
      return mergeOutput(target, outcome.kind, exitCodeOf.failure, [verdict, ...failedCall, prMergeWords.checkState], fields);
    default: return outcome satisfies never;
  }
};

const stopOutputOf = (target: OutputTarget, stop: ReadinessStop): CommandOutput => {
  const { result, exitCode, reasons, remedy, head: currentHead } = checkOutcomeOf(stop);
  return mergeOutput(target, result, exitCode,
    [checkWords[result], ...reasons, ...(remedy === null ? [] : [remedy])], { reasons, remedy, currentHead: currentHead ?? null });
};

const standalone = (repo: string, noItem: string): MergeDestination => ({ repo, method: mergeMethod.squash, noItem });

const configured = (repo: string, project: RecipeProject, work: WorkHost): MergeDestination => ({
  repo,
  method: mergeMethods.find((value) => value === project[softwareProjectKeys.mergeMethod]),
  project: { id: project.id, work },
});

const destinationOf = async (host: RecipeHost, deps: Deps, args: MergeArgs): Promise<CliResult<MergeDestination | null>> => {
  const opened = await host.openWork(deps, args.home, COMMAND, 'record');
  if (!opened.ok) {
    return args.repo !== undefined && isMissingHome(opened.error) ? ok(standalone(args.repo, NO_FACTORY)) : opened;
  }
  const work = opened.value;
  if (args.repo !== undefined) {
    const repo = args.repo;
    const matchesRepo = (project: RecipeProject): boolean =>
      parseGithubRepo(project.url ?? '')?.toLowerCase() === repo.toLowerCase();
    if (args.project !== undefined) {
      const project = work.project(args.project);
      if (!project.ok) return project;
      return matchesRepo(project.value) ? ok(configured(repo, project.value, work)) : usageError(
        `${flagText(flags.project)} ${project.value.id} does not match ${flagText(prFlags.repo)} ${repo}.`, USAGE_HINT,
      );
    }
    const matches = work.projects().filter(matchesRepo);
    const [project, other] = matches;
    if (other !== undefined) return ok(standalone(repo, AMBIGUOUS_PROJECT));
    return ok(project === undefined ? standalone(repo, NO_PROJECT) : configured(repo, project, work));
  }
  const project = work.project(args.project);
  if (!project.ok) return project;
  const repo = parseGithubRepo(project.value.url ?? '');
  return ok(repo === null ? null : configured(repo, project.value, work));
};

const finishMerge = async (
  deps: Deps, destination: MergeDestination, args: MergeArgs, read: MergeWork,
): Promise<CliResult<CommandOutput>> => {
  const { pr, item, state } = read;
  const target = { repo: destination.repo, number: args.number, head: pr.headRefOid };
  const requestedMethod = read.merged || destination.project !== undefined ? undefined : destination.method;
  const report = { target, item, state, project: destination.project?.id, requestedMethod, callError: null };
  if (read.merged) return ok(outputOf(report, await recordMerge(destination, target, item)));
  const { method } = destination;
  if (method === undefined) return failure('The project merge method is invalid.', checkRemedies.node);
  // Show the head before the call, even if the call fails.
  if (!read.clean) {
    for (const line of state) deps.warn(line);
  } else if (args.showsState) {
    const shown = await deps.writeStdout(`${state.join('\n')}\n`);
    if (!shown.ok) return shown;
  }
  // A call that fails can still have merged the PR. Only a read at the pin decides.
  const called = await runMerge(deps, { ...target, method, admin: args.admin });
  if (!called.ok && called.error.kind === 'usage') return called;
  const confirmed = await confirmMerged(deps, target);
  if (confirmed.kind !== 'merged') return ok(outputOf({ ...report, callError: called.ok ? null : called.error.message }, confirmed));
  return ok(outputOf(report, await recordMerge(destination, target, item)));
};

/** The command with its flags, so that a repeat reads the same pull request. */
const waitLine = ({ number, head, home, project, repo, admin, retry }: MergeArgs): string => {
  const values = [[prFlags.head, head], [prFlags.repo, repo], [flags.project, project], [flags.home, home]] as const;
  return [
    prMergeCommand, String(number), flagText(prFlags.wait), ...(retry ? [flagText(prFlags.retry)] : []), ...(admin ? [flagText(prFlags.admin)] : []),
    ...values.flatMap(([flag, value]) => (value === undefined ? [] : [flagText(flag), shellWord(value)])),
  ].join(' ');
};

const watchStopOutput = (watch: WatchOutcome, args: MergeArgs): CommandOutput => {
  const output = watchOutputOf(watch, args.number, `"${waitLine(args)}"`);
  return { ...output, json: { ...output.json, schema: prMergeSchemaId } };
};

/** Recheck the watch conditions on the merge read. A merged verdict can only lead to a record. */
const watchStopAtMerge = (watch: WatchOutcome, read: MergeWork): WatchOutcome | null => {
  if (read.merged) return null;
  if (watch.result === 'merged') return { ...watch, result: 'unreadable', reason: 'GitHub did not confirm the merge' };
  const { pr } = read;
  if (pr.state === 'CLOSED') return { ...watch, result: 'closed' };
  if (pr.reviewDecision !== watch.review) return { ...watch, result: 'review-changed' };
  const [reason] = checkReasonsOf(pr.statusCheckRollup);
  if (reason === undefined) return null;
  const counts = countsOf(pr.statusCheckRollup ?? []);
  if (reason === checkRollupReason) return { ...watch, result: 'unreadable', reason };
  if (reason === checkReasons.noChecks) return { ...watch, result: 'no-checks', counts };
  if (reason === checkReasons.failedChecks) return { ...watch, result: 'failed', counts };
  return { ...watch, result: 'no-change', reason, counts };
};

/** Read the PR, merge at the pin, and record the merge when it has an item. */
export const runPrMerge = async (host: RecipeHost, deps: Deps, words: readonly string[], given: Given): Promise<CliResult<CommandOutput>> => {
  const parsed = parseMerge(words, given);
  if (!parsed.ok) return parsed;
  const args = parsed.value;
  const { number, retry } = args;
  const destination = await destinationOf(host, deps, args);
  if (!destination.ok) return destination;
  const target = destination.value;
  let head = args.head ?? null;
  if (target === null) return ok(stopOutputOf({ number, head }, { kind: 'unreadable', cause: checkReasons.unsupportedRepo }));
  const watch = args.wait ? await watchPr(deps, { repo: target.repo, number, head, retry, requireFullChecks: true }) : null;
  if (watch !== null) {
    if (watch.result !== 'passed' && watch.result !== 'merged') return ok(watchStopOutput(watch, args));
    head = watch.head;
    if (head === null) return ok(watchStopOutput({ ...watch, result: 'unreadable', reason: 'the watch did not give a head' }, args));
  }
  const read = await mergeWorkFor(deps, { ...target, pr: number, head: head ?? undefined }, args.wait);
  if (read.kind !== 'work') return ok(stopOutputOf({ number, head }, read));
  const stop = watch === null ? null : watchStopAtMerge(watch, read);
  return stop === null ? finishMerge(deps, target, args, read) : ok(watchStopOutput(stop, args));
};
