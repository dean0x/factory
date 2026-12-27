import { exitCodeOf, usageError, type CliError, type CliResult } from '../../cli/errors.js';
import { foundHomeOption } from '../../cli/home-option.js';
import type { CommandOutput } from '../../cli/output.js';
import type { Command, Given } from '../../cli/table.js';
import type { Deps } from '../../core/deps.js';
import { ok } from '../../core/result.js';
import { commands, commandText, flags, flagText } from '../../names.js';
import type { RecipeHost } from '../entry.js';
import { mergeCheck, parsePrNumber } from './github-pr.js';
import { readinessFor, type Readiness } from './merge-ready.js';
import { checkReasons, checkRemedies, checkSchemaId, checkWords, prMergeCommand, readinessKinds } from './words.js';

const CHECK_LINE = `${commandText(commands.check)} PR`;
const USAGE_HINT = `Run "${commandText(commands.check)} ${flagText(flags.help)}".`;
const MAX_LINES = 20;

interface CheckOutcome {
  readonly result: keyof typeof checkWords;
  readonly exitCode: number;
  readonly reasons: readonly string[];
  readonly remedy: string | null;
  readonly head?: string;
  /** The reason that a merge of a ready PR changes no item. */
  readonly noItem?: string;
}

const notReady = (reasons: readonly string[], remedy: string, head?: string): CheckOutcome => ({
  result: readinessKinds.notReady, exitCode: exitCodeOf['not-ready'], reasons, remedy,
  ...(head === undefined ? {} : { head }),
});

const unreadable = (reason: string, remedy: string, safety: boolean): CheckOutcome => ({
  result: readinessKinds.unreadable, exitCode: safety ? exitCodeOf.safety : exitCodeOf.failure, reasons: [reason], remedy,
});

/** The outcome of a read, with the remedy for its reasons. */
export const checkOutcomeOf = (read: Readiness): CheckOutcome => {
  switch (read.kind) {
    case readinessKinds.ready:
      return {
        result: read.kind, exitCode: 0, reasons: [], remedy: null, head: read.pr.headRefOid,
        ...(read.item.kind === 'none' ? { noItem: read.item.reason } : {}),
      };
    case readinessKinds.notReady: return notReady(read.reasons, checkRemedies.again);
    case readinessKinds.headMoved:
      return { ...notReady([checkReasons.headMoved], checkRemedies.head, read.head), result: read.kind };
    case readinessKinds.unreadable:
      return unreadable(read.cause, read.cause === checkReasons.unsupportedRepo ? checkRemedies.node : checkRemedies.github, false);
    default: return read satisfies never;
  }
};

const outputOf = ({ result, exitCode, reasons, remedy, head, noItem }: CheckOutcome, pr: number): CommandOutput => {
  const shown = reasons.slice(0, MAX_LINES - 1 - Number(remedy !== null));
  const item = noItem === undefined ? [] : [`${prMergeCommand} changes no item: ${noItem}.`];
  const lines = [checkWords[result], ...shown, ...item, ...(remedy === null ? [] : [remedy])];
  return {
    lines: lines.map((text) => ({ level: 'text', text })),
    json: { schema: checkSchemaId, result, pr, head: head ?? null, reasons: shown, remedy, noItem: noItem ?? null },
    warnings: [],
    failed: exitCode !== 0,
    exitCode,
  };
};

/** Check the argument form before any host read. The command writes nothing. */
const run = async (host: RecipeHost, given: Given, deps: Deps): Promise<CliResult<CommandOutput>> => {
  const [text, extra] = given.positionals();
  if (text === undefined || extra !== undefined) return usageError(`${commandText(commands.check)} needs exactly one PR number`, USAGE_HINT);
  const number = parsePrNumber(text, 'PR number');
  if (!number.ok) return usageError(number.error.message, USAGE_HINT);
  const head = given.string(flags.head);
  if (head !== undefined && !mergeCheck.shaPattern.test(head)) {
    return usageError(`${flagText(flags.head)}: must be a full commit id of 40 lowercase hex digits`, USAGE_HINT);
  }
  const nodeFault = (error: CliError) =>
    ok(outputOf(unreadable(checkReasons.nodeUnreadable, checkRemedies.node, error.kind === 'safety'), number.value));
  const work = await host.openWork(deps, given.string(flags.home), commands.check);
  if (!work.ok) return work.error.kind === 'usage' ? work : nodeFault(work.error);
  const project = work.value.project(given.string(flags.project));
  if (!project.ok) return project.error.kind === 'usage' ? project : nodeFault(project.error);
  const read = await readinessFor(deps, work.value, { pr: number.value, head, project: project.value });
  return ok(outputOf(checkOutcomeOf(read), number.value));
};

/** The top-level check row of the software recipe. */
export const checkCommandFor = (host: RecipeHost): Command => ({
  name: commands.check,
  summary: 'Check if a pull request is ready to merge.',
  usage: `${CHECK_LINE} [${flagText(flags.head)} SHA] [${flagText(flags.project)} ID] [${flagText(flags.home)} DIR] [${flagText(flags.json)}]`,
  positionals: true,
  options: {
    [flags.home]: foundHomeOption,
    [flags.head]: { type: 'string', placeholder: 'SHA', description: 'The head to check, as 40 lowercase hex digits.' },
    [flags.project]: { type: 'string', placeholder: 'ID', description: 'The project id. Give it if the config lists more than one project.' },
  },
  run: (given, deps) => run(host, given, deps),
});
