import { exitCodeOf, failure, usageError, type CliResult } from '../../cli/errors.js';
import { displayLine, type CommandOutput } from '../../cli/output.js';
import type { Given } from '../../cli/table.js';
import type { Deps } from '../../core/deps.js';
import { ok } from '../../core/result.js';
import { commandLines, commands, commandText, eventFile, flags, flagText } from '../../names.js';
import type { EventFileInput } from '../../report/event-file.js';
import type { RecipeHost, RecipeProject, WorkHost } from '../entry.js';
import { checkOutcomeOf } from './check.js';
import { confirmMerged, runMerge, type MergeConfirmation, type MergeTarget } from './github-merge.js';
import { mergeCheck, parsePrNumber } from './github-pr.js';
import { mergeWorkFor, type MergeWork, type ReadinessStop } from './merge-ready.js';
import {
  checkReasons, checkRemedies, checkWords, mergeEventSchemaId, mergeMethods, prCommands, prFlags, prMergeCommand, prMergeLimits,
  prMergeSchemaId, prMergeWords, readinessKinds, softwareProjectKeys,
} from './words.js';

const COMMAND = commands.pr;
const USAGE_HINT = `Run "${commandText(commands.pr)} ${flagText(flags.help)}".`;

interface ConfirmedMerge extends MergeTarget {
  readonly mergeCommit: string | null;
}

type EventOutcome =
  | { readonly kind: 'done' | 'warning' }
  | { readonly kind: 'stop'; readonly line: string; readonly remedy: string };
type MergeOutcome =
  | { readonly kind: 'merged' | 'already-recorded'; readonly event: EventOutcome }
  | Exclude<MergeConfirmation, { kind: 'merged' }>
  | { readonly kind: 'merged-not-recorded'; readonly stop: boolean; readonly line: string; readonly remedy: string | null };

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

const eventOf = (target: ConfirmedMerge, item: string, at: string): EventFileInput => ({
  name: `${prCommands.merge}-${target.number}-${target.head}${eventFile.suffix}`,
  fields: {
    schema: mergeEventSchemaId, kind: prCommands.merge, item, pr: target.number, head: target.head, merge_commit: target.mergeCommit, at,
  },
});

const writeMergeEvent = async (deps: Deps, work: WorkHost, target: ConfirmedMerge, item: string): Promise<EventOutcome> => {
  const event = await work.writeEvent(eventOf(target, item, deps.now().toISOString()));
  if (event.ok && event.value !== 'skipped') return { kind: 'done' };
  if (!event.ok && event.error.kind === 'safety') {
    return { kind: 'stop', line: `${prMergeWords.eventStop} ${displayLine(event.error.message, prMergeLimits.maxErrorChars)}`, remedy: event.error.hint };
  }
  return { kind: 'warning' };
};

const recordMerge = async (deps: Deps, work: WorkHost, target: ConfirmedMerge, item: string, project: string): Promise<MergeOutcome> => {
  const recorded = await work.record({ item, ref: String(target.number), head: target.head, project });
  if (!recorded.ok) {
    const { kind, message, hint } = recorded.error;
    return {
      kind: 'merged-not-recorded', stop: kind === 'safety', line: `${prMergeWords.recordError} ${displayLine(message, prMergeLimits.maxErrorChars)}`,
      remedy: hint === undefined ? null : displayLine(hint, prMergeLimits.maxErrorChars),
    };
  }
  const event = await writeMergeEvent(deps, work, target, item);
  return { kind: recorded.value.recorded.changed ? 'merged' : 'already-recorded', event };
};

interface OutputTarget {
  readonly number: number;
  readonly head: string | null;
}

const mergeOutput = (
  { number, head }: OutputTarget, result: string, exitCode: number, lines: readonly string[], fields: Record<string, unknown>, warnings: readonly string[] = [],
): CommandOutput => ({
  lines: lines.map((text) => ({ level: 'text', text })),
  json: { schema: prMergeSchemaId, result, pr: number, head, ...fields },
  warnings,
  failed: exitCode !== 0,
  exitCode,
});

interface MergeReport {
  readonly target: MergeTarget;
  readonly item: string;
  readonly state: readonly string[];
  readonly project: string;
  /** The error of the merge call, or null for a call that ended well. */
  readonly callError: string | null;
}

/** Keep the post-write verdict first, even when the outbox stops the command. */
const outputOf = ({ target, item, state, project, callError }: MergeReport, outcome: MergeOutcome): CommandOutput => {
  const verdict = prMergeWords[outcome.kind];
  // An item without a worker record needs an explicit project. A PR number alone can name another repo's PR.
  const recordCommand = `"${commandText(commandLines.itemRecord)} ${item} ${flagText(flags.ref)} ${target.number} ${flagText(flags.project)} ${project}"`;
  const failedCall = callError === null ? [] : [callError];
  const fields = { item, state, ...(callError === null ? {} : { error: callError }) };
  switch (outcome.kind) {
    case 'merged':
    case 'already-recorded': {
      const { event } = outcome;
      const stop = event.kind === 'stop' ? { stop: event.line, remedy: event.remedy } : null;
      return mergeOutput(target, outcome.kind, stop === null ? 0 : exitCodeOf.safety,
        [verdict, ...(stop === null ? [] : [stop.stop, stop.remedy])], { ...fields, event: event.kind, ...stop },
        event.kind === 'warning' ? [prMergeWords.eventWarning] : []);
    }
    case 'merged-not-recorded': {
      const { stop, line, remedy } = outcome;
      return mergeOutput(target, outcome.kind, stop ? exitCodeOf.safety : exitCodeOf.failure,
        [verdict, line, ...(remedy === null ? [] : [remedy]), `If GitHub merged ${target.head}, run ${recordCommand}.`],
        { ...fields, recordError: line, ...(remedy === null ? {} : { remedy }) });
    }
    case 'head-moved':
      return mergeOutput(target, outcome.kind, exitCodeOf['not-ready'], [verdict, checkReasons.headMoved, ...failedCall, checkRemedies.head],
        { ...fields, currentHead: outcome.head });
    case 'not-merged':
      return mergeOutput(target, outcome.kind, exitCodeOf.failure,
        [verdict, ...(callError === null ? [`If GitHub merges the PR, run ${recordCommand}.`] : [callError, prMergeWords.checkState])], fields);
    case 'unknown':
      return mergeOutput(target, outcome.kind, exitCodeOf.failure, [verdict, ...failedCall, prMergeWords.checkState], fields);
    default: return outcome satisfies never;
  }
};

const stopOutputOf = ({ number, head }: MergeArgs, stop: ReadinessStop): CommandOutput => {
  const { result, exitCode, reasons, remedy, head: currentHead } = checkOutcomeOf(stop);
  const lookup = stop.kind === readinessKinds.lookup;
  return mergeOutput({ number, head: head ?? null }, lookup ? stop.kind : result, lookup ? exitCodeOf.failure : exitCode,
    [checkWords[result], ...reasons, ...(remedy === null ? [] : [remedy])], { reasons, remedy, currentHead: currentHead ?? null });
};

const mergeMethodOf = (project: RecipeProject) => mergeMethods.find((value) => value === project[softwareProjectKeys.mergeMethod]);

const finishMerge = async (deps: Deps, work: WorkHost, args: MergeArgs, read: MergeWork): Promise<CliResult<CommandOutput>> => {
  const { pr, project, state } = read;
  const item = read.item.id;
  const target = { repo: read.repo, number: args.number, head: pr.headRefOid };
  const report = { target, item, state, project: project.id, callError: null };
  if (read.merged) {
    const outcome = await recordMerge(deps, work, { ...target, mergeCommit: pr.mergeCommit?.oid ?? null }, item, project.id);
    return ok(outputOf(report, outcome));
  }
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
  const outcome = await recordMerge(deps, work, { ...target, mergeCommit: confirmed.mergeCommit }, item, project.id);
  return ok(outputOf(report, outcome));
};

/** Read the PR, show its state, merge the head that the read gave, and record the merge on the board. */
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
  return read.kind === 'work' ? finishMerge(deps, work, args, read) : ok(stopOutputOf(args, read));
};
