import { exitCodeOf, failure, usageError, type CliResult } from '../../cli/errors.js';
import { displayLine, type CommandOutput } from '../../cli/output.js';
import type { Given } from '../../cli/table.js';
import type { Deps } from '../../core/deps.js';
import { ok } from '../../core/result.js';
import { commandLines, commands, commandText, flags, flagText } from '../../names.js';
import type { RecipeHost, RecipeProject, WorkHost } from '../entry.js';
import { checkOutcomeOf } from './check.js';
import { confirmMerged, runMerge, type MergeConfirmation, type MergeTarget } from './github-merge.js';
import { mergeCheck, parsePrNumber } from './github-pr.js';
import { mergeWorkFor, type MergeItem, type MergeWork, type ReadinessStop } from './merge-ready.js';
import {
  checkReasons, checkRemedies, checkWords, mergeMethods, prFlags, prMergeCommand, prMergeLimits, prMergeSchemaId, prMergeWords,
  softwareProjectKeys,
} from './words.js';

const COMMAND = commands.pr;
const USAGE_HINT = `Run "${commandText(commands.pr)} ${flagText(flags.help)}".`;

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
  return ok({
    number: number.value, head, admin: given.bool(prFlags.admin), showsState: !given.bool(flags.json) && !given.bool(flags.quiet),
    home: given.string(flags.home), project: given.string(flags.project),
  });
};

/** Record a merge that is done. The outcome tells a missing record from a merge that has no item to record. */
const recordMerge = async (work: WorkHost, target: MergeTarget, item: MergeItem, project: string): Promise<MergeOutcome> => {
  if (item.kind === 'none') return { kind: 'merged-no-item', reason: item.reason };
  const recorded = await work.record({ item: item.id, ref: String(target.number), head: target.head, project });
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
  readonly project: string;
  /** The error of the merge call, or null for a call that ended well. */
  readonly callError: string | null;
}

const outputOf = ({ target, item, state, project, callError }: MergeReport, outcome: MergeOutcome): CommandOutput => {
  const verdict = prMergeWords[outcome.kind];
  // An item without a worker record needs an explicit project. A PR number alone can name another repo's PR.
  const projectWords = `${flagText(flags.project)} ${project}`;
  const again = `"${prMergeCommand} ${target.number} ${projectWords}"`;
  const recordLine = (when: string): readonly string[] => item.kind === 'none' ? [] : [
    `${when} run "${commandText(commandLines.itemRecord)} ${item.id} ${flagText(flags.ref)} ${target.number} ${projectWords}".`,
  ];
  const failedCall = callError === null ? [] : [callError];
  const fields = { item: item.kind === 'none' ? null : item.id, state, ...(callError === null ? {} : { error: callError }) };
  switch (outcome.kind) {
    case 'merged':
    case 'already-recorded':
      return mergeOutput(target, outcome.kind, 0, [verdict], fields);
    case 'merged-no-item':
      return mergeOutput(target, outcome.kind, 0, [verdict, `${prMergeWords.noItem} ${outcome.reason}.`], { ...fields, noItem: outcome.reason }, true);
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

const stopOutputOf = ({ number, head }: MergeArgs, stop: ReadinessStop): CommandOutput => {
  const { result, exitCode, reasons, remedy, head: currentHead } = checkOutcomeOf(stop);
  return mergeOutput({ number, head: head ?? null }, result, exitCode,
    [checkWords[result], ...reasons, ...(remedy === null ? [] : [remedy])], { reasons, remedy, currentHead: currentHead ?? null });
};

const mergeMethodOf = (project: RecipeProject) => mergeMethods.find((value) => value === project[softwareProjectKeys.mergeMethod]);

const finishMerge = async (
  deps: Deps, work: WorkHost, args: MergeArgs, project: RecipeProject, read: MergeWork,
): Promise<CliResult<CommandOutput>> => {
  const { pr, item, state } = read;
  const target = { repo: read.repo, number: args.number, head: pr.headRefOid };
  const report = { target, item, state, project: project.id, callError: null };
  if (read.merged) return ok(outputOf(report, await recordMerge(work, target, item, project.id)));
  const method = mergeMethodOf(project);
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
  return ok(outputOf(report, await recordMerge(work, target, item, project.id)));
};

/** Read the PR, show its state, merge the head that the read gave, and record the merge on the board when it has the item. */
export const runPrMerge = async (host: RecipeHost, deps: Deps, words: readonly string[], given: Given): Promise<CliResult<CommandOutput>> => {
  const parsed = parseMerge(words, given);
  if (!parsed.ok) return parsed;
  const args = parsed.value;
  const opened = await host.openWork(deps, args.home, COMMAND, 'record');
  if (!opened.ok) return opened;
  const work = opened.value;
  const project = work.project(args.project);
  if (!project.ok) return project;
  const read = await mergeWorkFor(deps, work, { pr: args.number, head: args.head, project: project.value });
  return read.kind === 'work' ? finishMerge(deps, work, args, project.value, read) : ok(stopOutputOf(args, read));
};
