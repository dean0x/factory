import type { CliError, CliResult } from '../cli/errors.js';
import { displayLine, tableLines, type CommandOutput, type OutLine } from '../cli/output.js';
import { fileTransport } from '../comms/transport.js';
import type { Deps } from '../core/deps.js';
import { ok } from '../core/result.js';
import { commands, refreshWords, roles, schemaIds, statusWords } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { readNodeFacts, reportDocOf, type NodeFacts } from '../report/build.js';
import { writeReportFile } from '../report/outbox.js';
import { cleanRefreshText, readRefreshRun, refreshActingRemedy, refreshResultCommand } from '../workers/refresh-record.js';
import { boardRowOf, shownStateOf, workerPlaceOf, type WorkerStatus } from '../workers/status.js';
import { evidenceOf, type WorkItem, type WorkItemPort } from '../workers/work-items.js';
import { openBoard } from './board-open.js';

export interface StatusOptions {
  readonly home: string | undefined;
}

const text = (line: string): OutLine => ({ level: 'text', text: line });

const workItemText = (workItem: WorkItem): string =>
  workItem.state === 'unknown' ? statusWords.workItem.unknown : (workItem.item ?? statusWords.workItem.none);

const cellsOf = (entry: WorkerStatus): readonly string[] =>
  [
    entry.id,
    'folder' in entry ? '-' : entry.project,
    shownStateOf(entry),
    workItemText(entry.workItem),
    entry.idle ? statusWords.idle.yes : statusWords.idle.no,
  ].map((cell) => displayLine(cell));

/** A fault of the report file that does not stop `status`: one warning line, with the reason as one clean line. */
const notWritten = (error: CliError): CliResult<readonly string[]> =>
  ok([`the report file was not written: ${displayLine(error.message)}`]);

/**
 * Write the report file from the facts that this run read, so `status` and `report` give one picture. The writer makes no file and
 * no folder for a node with no factory folder, and that is no fault. A link at the file, at its folder or at the factory folder is a
 * security stop (exit 4), the only error here. Any other fault gives a warning line: a board that cannot be read (the report would
 * hold a wrong picture), a document over a cap and a write that fails. A warning never changes the exit code or the text of `status`.
 */
const refreshReport = async (deps: Deps, home: string, facts: NodeFacts): Promise<CliResult<readonly string[]>> => {
  const document = reportDocOf(facts);
  if (!document.ok) return notWritten(document.error);
  const written = await writeReportFile(deps, home, document.value);
  if (written.ok) return ok([]);
  return written.error.kind === 'safety' ? written : notWritten(written.error);
};

/** The run record adds at most one warning. It does not change the report or the status JSON. */
const refreshWarning = async (deps: Deps, home: string): Promise<string | null> => {
  const read = await readRefreshRun(deps, home);
  if (!read.ok) {
    const { message, hint } = read.error;
    return displayLine(`cannot show the refresh run record: ${message}${hint === undefined ? '' : `. ${hint}`}`);
  }
  const run = read.value;
  if (run === null) return null;
  const { acting, actingRole, fault, outcomes, runId, state, token } = run;
  const unfinished = state === 'scheduled' || state === 'waiting' || state === 'acting-coordinator';
  const hasFaults = fault !== null || outcomes.some((outcome) => 'warning' in outcome);
  const count = outcomes.reduce((total, outcome) => total + (outcome.notices?.length ?? 0), 0);
  if (!unfinished && state !== 'failed' && !hasFaults && count === 0 && acting === null) return null;
  const status = unfinished ? `unfinished (${state})` : state;
  const faults = hasFaults ? ' with faults' : '';
  const notices = count === 0 ? '' : ` (${count} ${count === 1 ? 'notice' : 'notices'})`;
  const action = acting === null ? '' : ` Last action: ${actingRole ?? refreshWords.session} ${acting}. ${refreshActingRemedy(run)}`;
  return cleanRefreshText(`refresh run ${runId}: ${status}${faults}${notices}.${action} Run "${refreshResultCommand}" to see the result.`, token);
};

/**
 * `status`: each worker with its state, its work item and its idle state. It reads the facts of the node with the one builder of the
 * report (`readNodeFacts`), which reads what `worker list` reads (the registry, one list of the panes and the last-seen line of each
 * worker) and asks the work item port for the work items. Its one change is the report file, which it writes from the same facts as
 * `report` does (`refreshReport`). With no tmux session of this factory, every worker is stopped. A worker is idle only when its pane
 * lives, its session waits at the prompt and its last event is older than `limits.idle_after`. The work item is shown but it does
 * not set the idle state. The port is a required parameter, so no caller can leave the work items out. Each worker of the JSON carries the
 * `boardRowOf` facts, the same as in `worker list`, and its `workItem` holds the evidence alone (`evidenceOf`). Each cell of the table is one
 * clean line.
 */
export const runStatus = async (
  deps: Deps,
  options: StatusOptions,
  registry: RecipeRegistry,
  workItems: WorkItemPort,
): Promise<CliResult<CommandOutput>> => {
  const opened = await openBoard(deps, options.home, registry, commands.status);
  if (!opened.ok) return opened;
  const { home, config, connector } = opened.value;
  const read = await readNodeFacts(deps, { home, config, board: connector, workItems, transport: fileTransport(deps, registry) });
  if (!read.ok) return read;
  const refreshed = await refreshReport(deps, home, read.value);
  if (!refreshed.ok) return refreshed;
  const refresh = await refreshWarning(deps, home);
  const { entries, invalid, running, warnings } = read.value.status;
  return ok({
    lines: entries.length === 0 ? [text(`No ${roles.worker}s yet.`)] : tableLines(Object.values(statusWords.columns), entries.map(cellsOf)),
    json: {
      schema: schemaIds.status,
      home,
      running,
      workers: entries.map((entry) => ({
        id: entry.id,
        ...workerPlaceOf(entry),
        pane: entry.pane,
        dead: entry.dead,
        state: shownStateOf(entry),
        contextPct: entry.contextPct,
        mark: entry.mark,
        workItem: evidenceOf(entry.workItem),
        idle: entry.idle,
        ...boardRowOf(entry),
      })),
      invalid,
    },
    warnings: [...warnings, ...refreshed.value, ...(refresh === null ? [] : [refresh])],
    failed: false,
  });
};
